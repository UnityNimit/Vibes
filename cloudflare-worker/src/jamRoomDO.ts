import { DurableObject } from 'cloudflare:workers';
import type { Env } from './types';

interface RoomPeerMeta {
  sub: string;
  name: string;
  picture: string;
  isGuest: boolean;
  device: string;
  role: 'host' | 'guest';
}

export class JamRoomDO extends DurableObject<Env> {
  async fetch(request: Request): Promise<Response> {
    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
      return new Response('Expected WebSocket', { status: 426 });
    }

    const url = new URL(request.url);
    const meta: RoomPeerMeta = {
      sub: request.headers.get('x-vibes-sub') || crypto.randomUUID(),
      name: url.searchParams.get('name') || 'Vibes Listener',
      picture: url.searchParams.get('picture') || '',
      isGuest: url.searchParams.get('guest') === '1',
      device: url.searchParams.get('device') || 'other',
      role: url.searchParams.get('role') === 'host' ? 'host' : 'guest',
    };

    // Replace any stale socket belonging to the same user before accepting the new one
    for (const oldWs of this.ctx.getWebSockets()) {
      const oldMeta = oldWs.deserializeAttachment() as RoomPeerMeta | null;
      if (oldMeta?.sub === meta.sub) {
        try {
          oldWs.close(1000, 'Replaced by new connection');
        } catch {
          // ignore
        }
      }
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment(meta);

    this.broadcastPeers(undefined, server);
    return new Response(null, { status: 101, webSocket: client });
  }

  private getAllPeers(excludeWs?: WebSocket, includeWs?: WebSocket): RoomPeerMeta[] {
    const peers: RoomPeerMeta[] = [];
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === excludeWs) continue;
      if (ws !== includeWs && ws.readyState !== WebSocket.OPEN) continue;
      const m = ws.deserializeAttachment() as RoomPeerMeta | null;
      if (m) peers.push(m);
    }
    return peers;
  }

  private broadcastPeers(excludeWs?: WebSocket, includeWs?: WebSocket) {
    const payload = JSON.stringify({
      type: 'ROOM_PEERS',
      peers: this.getAllPeers(excludeWs, includeWs),
    });
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === excludeWs) continue;
      try {
        ws.send(payload);
      } catch {
        // ignore broken socket
      }
    }
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message !== 'string') return;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(message) as Record<string, unknown>;
    } catch {
      return;
    }

    if (parsed.type === 'PING') {
      ws.send(JSON.stringify({ type: 'PONG', t: parsed.t ?? Date.now() }));
      return;
    }

    const sender = ws.deserializeAttachment() as RoomPeerMeta | null;
    const targetSub = typeof parsed.toSub === 'string' ? parsed.toSub : null;
    const outbound = JSON.stringify({ ...parsed, fromSub: sender?.sub || '' });

    for (const peerWs of this.ctx.getWebSockets()) {
      if (peerWs === ws) continue;
      const peerMeta = peerWs.deserializeAttachment() as RoomPeerMeta | null;
      if (targetSub && peerMeta?.sub !== targetSub) continue;
      try {
        peerWs.send(outbound);
      } catch {
        // ignore closed peer
      }
    }
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    try {
      ws.close();
    } catch {
      // ignore
    }
    this.broadcastPeers(ws);
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    await this.webSocketClose(ws);
  }
}
