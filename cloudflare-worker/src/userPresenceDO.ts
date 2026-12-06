import { DurableObject } from 'cloudflare:workers';
import type {
  Env,
  FriendWithPresence,
  PendingJoinRequest,
  PresenceState,
  WsServerEvent,
} from './types';
import { clampText, sanitizeJamCode, sanitizeSongSnapshot } from './validation';

const DEFAULT_PRESENCE_TTL_MS = 240_000;
const WATCH_LEASE_MS = 300_000;
const WATCH_MIN_RENEW_GAP_MS = 240_000;
const WATCH_MSG_COOLDOWN_MS = 30_000;
const JOIN_REQUEST_TTL_MS = 75_000;
const JOIN_COOLDOWN_MS = 12_000;

interface StoredState {
  sub: string;
  presence: PresenceState;
  watchers: Record<string, number>;
  pendingJoins: PendingJoinRequest[];
  pendingJoinEvents?: Array<{
    event: Extract<WsServerEvent, { type: 'JOIN_ACCEPTED' | 'JOIN_DECLINED' }>;
    expiresAt: number;
  }>;
  joinCooldowns: Record<string, number>;
}

const EMPTY_PRESENCE: PresenceState = {
  online: false,
  song: null,
  isPlaying: false,
  jamCode: null,
  shareListening: true,
  updatedAt: 0,
  expiresAt: 0,
};

export class UserPresenceDO extends DurableObject<Env> {
  private stateCache: StoredState | null = null;
  private lastWatchSyncedAt: Map<string, number> = new Map();
  private cachedWatchSnapshot: Map<string, FriendWithPresence['presence']> = new Map();
  private lastWatchMsgAt = 0;
  private lastDownloadsPayload: string | null = null;

  private async ensureState(expectedSub = ''): Promise<StoredState> {
    if (this.stateCache) {
      if (expectedSub && !this.stateCache.sub) {
        this.stateCache.sub = expectedSub;
      }
      return this.stateCache;
    }

    const saved = await this.ctx.storage.get<StoredState>('state');
    const initial: StoredState = saved ?? {
      sub: expectedSub,
      presence: { ...EMPTY_PRESENCE },
      watchers: {},
      pendingJoins: [],
      pendingJoinEvents: [],
      joinCooldowns: {},
    };
    if (!Array.isArray(initial.pendingJoinEvents)) {
      initial.pendingJoinEvents = [];
    }
    if (expectedSub && !initial.sub) {
      initial.sub = expectedSub;
    }
    this.stateCache = initial;
    return initial;
  }

  private async saveState(state: StoredState): Promise<void> {
    await this.ctx.storage.put('state', state);
    this.stateCache = state;
  }

  private ttlMs(): number {
    const secs = Number(this.env.PRESENCE_TTL_SECONDS || '240');
    return Number.isFinite(secs) && secs >= 30 ? secs * 1000 : DEFAULT_PRESENCE_TTL_MS;
  }

  private hasOtherOpenSockets(excludeWs?: WebSocket): boolean {
    return this.ctx
      .getWebSockets()
      .some((s) => s !== excludeWs && s.readyState === WebSocket.OPEN);
  }

  private publicPresence(
    state: StoredState,
    now: number,
    closingWs?: WebSocket
  ): FriendWithPresence['presence'] {
    const hasSocket = this.hasOtherOpenSockets(closingWs);
    const isOnline = hasSocket || (state.presence.online && state.presence.expiresAt > now);
    const isGhost = isOnline && !state.presence.shareListening;
    const hasFreshActivity = state.presence.expiresAt > now && Boolean(state.presence.song || state.presence.jamCode);

    if (!state.presence.shareListening || !isOnline || !hasFreshActivity) {
      return {
        online: isOnline,
        ghostMode: isGhost,
        song: null,
        isPlaying: false,
        jamCode: null,
        updatedAt: state.presence.updatedAt,
      };
    }
    return {
      online: isOnline,
      ghostMode: false,
      song: state.presence.song,
      isPlaying: state.presence.isPlaying,
      jamCode: state.presence.jamCode,
      updatedAt: state.presence.updatedAt,
    };
  }

  private broadcastWs(event: WsServerEvent) {
    const payload = JSON.stringify(event);
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(payload);
      } catch {
        try {
          ws.close(1011, 'Send failed');
        } catch {
          // ignore closed socket
        }
      }
    }
  }

  private async notifyActiveWatchers(state: StoredState, now: number, closingWs?: WebSocket) {
    const activeWatchers: string[] = [];
    for (const [watcherSub, exp] of Object.entries(state.watchers)) {
      if (exp > now) {
        activeWatchers.push(watcherSub);
      } else {
        delete state.watchers[watcherSub];
      }
    }
    if (activeWatchers.length === 0 || !state.sub) return;

    const event: WsServerEvent = {
      type: 'FRIEND_PRESENCE',
      sub: state.sub,
      presence: this.publicPresence(state, now, closingWs),
    };
    const body = JSON.stringify(event);

    await Promise.allSettled(
      activeWatchers.map((targetSub) => {
        const stub = this.env.USER_PRESENCE.getByName(targetSub);
        return stub.fetch('https://do.internal/internal/event', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-vibes-sub': targetSub,
          },
          body,
        });
      })
    );
  }

  private async registerWatches(mySub: string, friendSubs: string[], force = false) {
    if (!mySub || friendSubs.length === 0) return [];
    const now = Date.now();
    const toRefresh: string[] = [];
    const cachedSnapshot: Array<{ sub: string; presence: FriendWithPresence['presence'] }> = [];

    for (const friendSub of friendSubs.slice(0, 200)) {
      const last = this.lastWatchSyncedAt.get(friendSub) || 0;
      const cached = this.cachedWatchSnapshot.get(friendSub);
      if (!force && cached && now - last < WATCH_MIN_RENEW_GAP_MS) {
        cachedSnapshot.push({ sub: friendSub, presence: cached });
      } else {
        toRefresh.push(friendSub);
      }
    }

    const results = await Promise.allSettled(
      toRefresh.map(async (friendSub) => {
        const stub = this.env.USER_PRESENCE.getByName(friendSub);
        const resp = await stub.fetch('https://do.internal/internal/watch', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-vibes-sub': friendSub,
          },
          body: JSON.stringify({ watcherSub: mySub }),
        });
        if (!resp.ok) return null;
        const presence = (await resp.json()) as FriendWithPresence['presence'];
        this.lastWatchSyncedAt.set(friendSub, Date.now());
        this.cachedWatchSnapshot.set(friendSub, presence);
        return { sub: friendSub, presence };
      })
    );

    const friends = [...cachedSnapshot];
    for (const res of results) {
      if (res.status === 'fulfilled' && res.value) {
        friends.push(res.value);
      }
    }
    return friends;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const now = Date.now();

    if (url.pathname === '/internal/downloads/broadcast' && request.method === 'POST') {
      const body = (await request.json().catch(() => ({}))) as {
        total?: number;
        githubTotal?: number;
        pendingHits?: number;
        updatedAt?: number;
      };
      const payloadObj = {
        type: 'DOWNLOADS_UPDATE',
        total: Math.max(0, Math.floor(Number(body.total) || 0)),
        githubTotal: Math.max(0, Math.floor(Number(body.githubTotal) || 0)),
        pendingHits: Math.max(0, Math.floor(Number(body.pendingHits) || 0)),
        updatedAt: Math.floor(Number(body.updatedAt) || now),
      };
      this.lastDownloadsPayload = JSON.stringify(payloadObj);
      for (const ws of this.ctx.getWebSockets()) {
        const att = (ws.deserializeAttachment() as { kind?: string } | null) ?? {};
        if (att.kind !== 'downloads') continue;
        try {
          ws.send(this.lastDownloadsPayload);
        } catch {
          try {
            ws.close(1011, 'Send failed');
          } catch {}
        }
      }
      return Response.json({ ok: true });
    }

    if (
      url.pathname === '/internal/downloads/ws' &&
      request.headers.get('Upgrade')?.toLowerCase() === 'websocket'
    ) {
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      this.ctx.acceptWebSocket(server);
      server.serializeAttachment({ kind: 'downloads' });
      const initialTotal = Number(url.searchParams.get('total'));
      if (Number.isFinite(initialTotal) && initialTotal >= 0) {
        const initialPayload = JSON.stringify({
          type: 'DOWNLOADS_UPDATE',
          total: Math.floor(initialTotal),
          updatedAt: Number(url.searchParams.get('updatedAt')) || now,
        });
        this.lastDownloadsPayload = initialPayload;
        try {
          server.send(initialPayload);
        } catch {}
      } else if (this.lastDownloadsPayload) {
        try {
          server.send(this.lastDownloadsPayload);
        } catch {}
      }
      return new Response(null, { status: 101, webSocket: client });
    }

    const ownerSub = request.headers.get('x-vibes-sub') || '';
    const state = await this.ensureState(ownerSub);

    if (request.headers.get('Upgrade')?.toLowerCase() === 'websocket') {
      const friendSubsRaw = request.headers.get('x-vibes-friends') || '[]';
      let friendSubs: string[] = [];
      try {
        const parsed = JSON.parse(friendSubsRaw);
        if (Array.isArray(parsed)) {
          friendSubs = parsed.filter((x): x is string => typeof x === 'string').slice(0, 200);
        }
      } catch {
        friendSubs = [];
      }

      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      this.ctx.acceptWebSocket(server);
      server.serializeAttachment({ sub: ownerSub, friendSubs });

      state.presence.online = true;
      state.presence.updatedAt = now;
      state.presence.expiresAt = Math.max(state.presence.expiresAt, now + this.ttlMs());
      state.pendingJoins = state.pendingJoins.filter((j) => j.expiresAt > now);
      const activeJoinEvents = (state.pendingJoinEvents || []).filter((e) => e.expiresAt > now);
      state.pendingJoinEvents = [];
      await this.saveState(state);
      this.ctx.waitUntil(this.notifyActiveWatchers(state, now));

      if (friendSubs.length > 0) {
        this.ctx.waitUntil(
          this.registerWatches(ownerSub, friendSubs, false).then((snapshot) => {
            if (snapshot.length > 0) {
              try {
                server.send(JSON.stringify({ type: 'FRIENDS_SNAPSHOT', friends: snapshot }));
              } catch {
                // client disconnected immediately
              }
            }
          })
        );
      }

      for (const req of state.pendingJoins) {
        try {
          server.send(JSON.stringify({ type: 'JOIN_REQUEST', request: req }));
        } catch {
          break;
        }
      }

      for (const item of activeJoinEvents) {
        try {
          server.send(JSON.stringify(item.event));
        } catch {
          break;
        }
      }

      return new Response(null, { status: 101, webSocket: client });
    }

    if (url.pathname === '/internal/presence' && request.method === 'GET') {
      return Response.json(this.publicPresence(state, now));
    }

    if (url.pathname === '/internal/presence' && request.method === 'POST') {
      const body = (await request.json()) as {
        song?: unknown;
        isPlaying?: unknown;
        jamCode?: unknown;
        shareListening?: unknown;
      };
      if (typeof body.shareListening === 'boolean') {
        state.presence.shareListening = body.shareListening;
      }
      if ('song' in body) {
        state.presence.song = sanitizeSongSnapshot(body.song);
      }
      if (typeof body.isPlaying === 'boolean') {
        state.presence.isPlaying = body.isPlaying;
      }
      if ('jamCode' in body) {
        state.presence.jamCode = sanitizeJamCode(body.jamCode);
      }
      state.presence.online = true;
      state.presence.updatedAt = now;
      state.presence.expiresAt = now + this.ttlMs();
      await this.saveState(state);
      this.ctx.waitUntil(this.notifyActiveWatchers(state, now));
      return Response.json({ ok: true, presence: this.publicPresence(state, now) });
    }

    if (url.pathname === '/internal/watch' && request.method === 'POST') {
      const body = (await request.json()) as { watcherSub?: string };
      if (body.watcherSub) {
        state.watchers[body.watcherSub] = now + WATCH_LEASE_MS;
        await this.saveState(state);
      }
      return Response.json(this.publicPresence(state, now));
    }

    if (url.pathname === '/internal/event' && request.method === 'POST') {
      const event = (await request.json()) as WsServerEvent;
      if (event.type === 'JOIN_ACCEPTED' || event.type === 'JOIN_DECLINED') {
        const list = (state.pendingJoinEvents || []).filter(
          (item) => item.expiresAt > now && item.event.requestId !== event.requestId
        );
        list.unshift({ event, expiresAt: now + JOIN_REQUEST_TTL_MS });
        state.pendingJoinEvents = list.slice(0, 20);
        await this.saveState(state);
      }
      this.broadcastWs(event);
      return Response.json({ ok: true });
    }

    if (url.pathname === '/internal/join-inbox' && request.method === 'POST') {
      const activeJoins = state.pendingJoins.filter((j) => j.expiresAt > now);
      const activeEvents = (state.pendingJoinEvents || []).filter((e) => e.expiresAt > now);
      const changed =
        activeJoins.length !== state.pendingJoins.length ||
        (state.pendingJoinEvents?.length || 0) > 0;
      if (changed) {
        state.pendingJoins = activeJoins;
        state.pendingJoinEvents = [];
        await this.saveState(state);
      }
      return Response.json({
        pendingJoins: activeJoins,
        joinEvents: activeEvents.map((e) => e.event),
      });
    }

    if (url.pathname === '/internal/join-request' && request.method === 'POST') {
      const body = (await request.json()) as {
        fromSub: string;
        fromName: string;
        fromPicture: string;
        fromFriendCode: string;
        fromIsGuest: boolean;
        kind?: 'join_request' | 'jam_invite';
        roomCode?: string | null;
        songTitle?: string | null;
      };
      const kind = body.kind === 'jam_invite' ? 'jam_invite' : 'join_request';
      const inviteCode = kind === 'jam_invite' ? sanitizeJamCode(body.roomCode) : null;
      const lastFrom = state.joinCooldowns[body.fromSub] || 0;
      if (now - lastFrom < JOIN_COOLDOWN_MS) {
        return Response.json(
          { error: kind === 'jam_invite' ? 'Please wait a moment before inviting again.' : 'Please wait a moment before sending another join request.' },
          { status: 429 }
        );
      }

      state.joinCooldowns[body.fromSub] = now;
      state.pendingJoins = state.pendingJoins.filter(
        (j) => j.expiresAt > now && j.fromSub !== body.fromSub
      );

      const reqItem: PendingJoinRequest = {
        requestId: crypto.randomUUID(),
        fromSub: body.fromSub,
        fromName: clampText(body.fromName, 80) || 'Vibes Listener',
        fromPicture: clampText(body.fromPicture, 512),
        fromFriendCode: clampText(body.fromFriendCode, 12),
        fromIsGuest: Boolean(body.fromIsGuest),
        kind,
        roomCode: inviteCode,
        songTitle: clampText(body.songTitle, 120),
        createdAt: now,
        expiresAt: now + JOIN_REQUEST_TTL_MS,
      };
      state.pendingJoins.unshift(reqItem);
      state.pendingJoins = state.pendingJoins.slice(0, 20);
      await this.saveState(state);

      this.broadcastWs({ type: 'JOIN_REQUEST', request: reqItem });
      return Response.json({ ok: true, requestId: reqItem.requestId });
    }

    if (url.pathname === '/internal/join-respond' && request.method === 'POST') {
      const body = (await request.json()) as {
        requestId: string;
        fromSub: string;
        hostSub: string;
        hostName: string;
        hostPicture: string;
        accept: boolean;
        roomCode?: string | null;
        skipNotify?: boolean;
      };
      state.pendingJoins = state.pendingJoins.filter(
        (j) => j.requestId !== body.requestId && j.fromSub !== body.fromSub && j.expiresAt > now
      );
      await this.saveState(state);

      if (body.skipNotify) {
        return Response.json({ ok: true });
      }

      const roomCode = body.accept ? sanitizeJamCode(body.roomCode) : null;
      const requesterStub = this.env.USER_PRESENCE.getByName(body.fromSub);
      const event: WsServerEvent =
        body.accept && roomCode
          ? {
              type: 'JOIN_ACCEPTED',
              fromSub: body.hostSub,
              fromName: body.hostName,
              fromPicture: body.hostPicture,
              roomCode,
              requestId: body.requestId,
            }
          : {
              type: 'JOIN_DECLINED',
              fromSub: body.hostSub,
              requestId: body.requestId,
            };

      await requesterStub.fetch('https://do.internal/internal/event', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-vibes-sub': body.fromSub },
        body: JSON.stringify(event),
      });
      return Response.json({ ok: true });
    }

    return new Response('Not found', { status: 404 });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message !== 'string') return;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(message) as Record<string, unknown>;
    } catch {
      return;
    }

    const attachment =
      (ws.deserializeAttachment() as { kind?: string; sub?: string; friendSubs?: string[] } | null) ?? {};
    if (attachment.kind === 'downloads') {
      if (parsed.type === 'PING') {
        ws.send(JSON.stringify({ type: 'PONG', t: parsed.t ?? Date.now() }));
      }
      return;
    }
    const ownerSub = attachment.sub || '';
    const state = await this.ensureState(ownerSub);
    const now = Date.now();

    if (parsed.type === 'PING') {
      state.presence.online = true;
      if (state.presence.expiresAt - now < this.ttlMs() / 2) {
        state.presence.expiresAt = now + this.ttlMs();
        await this.saveState(state);
      }
      ws.send(JSON.stringify({ type: 'PONG', t: parsed.t ?? now }));
      return;
    }

    if (parsed.type === 'WATCH_REFRESH') {
      const incoming = Array.isArray(parsed.friendSubs)
        ? parsed.friendSubs.filter((x): x is string => typeof x === 'string').slice(0, 200)
        : attachment.friendSubs || [];
      ws.serializeAttachment({ sub: ownerSub, friendSubs: incoming });
      const canForce = Boolean(parsed.force) && now - this.lastWatchMsgAt >= WATCH_MSG_COOLDOWN_MS;
      this.lastWatchMsgAt = now;
      const snapshot = await this.registerWatches(ownerSub, incoming, canForce);
      ws.send(JSON.stringify({ type: 'FRIENDS_SNAPSHOT', friends: snapshot }));
      return;
    }

    if (parsed.type === 'PRESENCE') {
      if (typeof parsed.shareListening === 'boolean') {
        state.presence.shareListening = parsed.shareListening;
      }
      if ('song' in parsed) {
        state.presence.song = sanitizeSongSnapshot(parsed.song);
      }
      if (typeof parsed.isPlaying === 'boolean') {
        state.presence.isPlaying = parsed.isPlaying;
      }
      if ('jamCode' in parsed) {
        state.presence.jamCode = sanitizeJamCode(parsed.jamCode);
      }
      state.presence.online = true;
      state.presence.updatedAt = now;
      state.presence.expiresAt = now + this.ttlMs();
      await this.saveState(state);
      this.ctx.waitUntil(this.notifyActiveWatchers(state, now));
    }
  }

  private async handleDisconnect(ws: WebSocket) {
    try {
      ws.close();
    } catch {
      // ignore already closed socket
    }
    const attachment = (ws.deserializeAttachment() as { sub?: string } | null) ?? {};
    const ownerSub = attachment.sub || '';
    if (!ownerSub) return;
    const state = await this.ensureState(ownerSub);
    if (!this.hasOtherOpenSockets(ws)) {
      const now = Date.now();
      state.presence.online = false;
      state.presence.isPlaying = false;
      state.presence.song = null;
      state.presence.jamCode = null;
      state.presence.updatedAt = now;
      state.presence.expiresAt = 0;
      await this.saveState(state);
      await this.notifyActiveWatchers(state, now, ws);
    }
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    await this.handleDisconnect(ws);
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    await this.handleDisconnect(ws);
  }
}
