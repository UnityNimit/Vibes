import { untrack } from 'svelte';
import { invoke } from '@tauri-apps/api/core';
import { googleAuthStore } from './googleAuthStore.svelte';
import { navigationStore } from './navigationStore.svelte';
import { player } from './player.svelte';
import { jamStore } from './jamStore.svelte';
import { tasteProfile } from './recommendation/tasteProfile.svelte';
import { playlistStore } from './playlistStore.svelte';
import { artistStore } from './artistStore.svelte';
import type {
  FriendItem,
  FriendPresence,
  FriendProfileData,
  GoogleAuthProof,
  PendingFriendRequest,
  PendingJoinRequest,
  SocialUserProfile,
} from './types';

const GUEST_ID_KEY = 'vibes_guest_social_id_v1';
const SESSION_CACHE_KEY = 'vibes_social_session_v1';
const ENDPOINT_OVERRIDE_KEY = 'vibes_social_endpoint_v1';
const SHARE_LISTENING_LOCAL_KEY = 'vibes_share_listening_v1';
const SHARE_PROFILE_LOCAL_KEY = 'vibes_share_profile_v1';

export type SocialConnectionState = 'unconfigured' | 'connecting' | 'connected' | 'offline';

function hasTauri(): boolean {
  return typeof window !== 'undefined' && Boolean((window as any).__TAURI_INTERNALS__);
}

function getOrCreateGuestId(): string {
  if (typeof window === 'undefined') return 'guest_local_ssr';
  let id = localStorage.getItem(GUEST_ID_KEY);
  if (!id || id.length < 12) {
    id =
      typeof crypto !== 'undefined' && crypto.randomUUID
        ? crypto.randomUUID().replace(/-/g, '')
        : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 14)}`;
    localStorage.setItem(GUEST_ID_KEY, id);
  }
  return id;
}

function normalizeEndpoint(raw: string): string {
  const clean = raw.trim().replace(/\/+$/, '');
  if (!clean) return '';
  if (clean.startsWith('http://') || clean.startsWith('https://')) {
    return clean;
  }
  return `https://${clean}`;
}

class SocialStore {
  profile = $state<SocialUserProfile | null>(null);
  friends = $state<FriendItem[]>([]);
  incomingFriendRequests = $state<PendingFriendRequest[]>([]);
  incomingJoinRequests = $state<PendingJoinRequest[]>([]);
  outgoingJoinTargets = $state<Set<string>>(new Set());
  outgoingInviteTargets = $state<Set<string>>(new Set());
  connectionState = $state<SocialConnectionState>('unconfigured');
  endpointUrl = $state<string>('');
  isLoadingFriends = $state<boolean>(false);
  shareListeningLocal = $state<boolean>(true);
  shareProfileLocal = $state<boolean>(true);
  allowJoinRequestsLocal = $state<boolean>(true);
  private showcaseSyncTimer: ReturnType<typeof setTimeout> | null = null;
  private showcaseSyncPromise: Promise<boolean> | null = null;
  private lastShowcaseSyncedAt = 0;
  hasSession = $state<boolean>(false);
  realtimeMode = $state<'ws' | 'poll'>('ws');

  private pendingSnapshot = new Map<string, FriendPresence>();
  private authRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private pollInterval: ReturnType<typeof setInterval> | null = null;
  private heartbeatInterval: ReturnType<typeof setInterval> | null = null;
  private wsCooldownUntil = 0;
  private lastPresenceSentAt = 0;
  private lastFriendsFetchedAt = 0;

  isGoogleSignedIn = $derived(
    googleAuthStore.status.signed_in && Boolean(googleAuthStore.status.user)
  );
  displayName = $derived(
    this.isGoogleSignedIn
      ? googleAuthStore.status.user?.name || googleAuthStore.status.user?.email || 'Vibes User'
      : 'Guest User'
  );
  avatarUrl = $derived(
    this.isGoogleSignedIn ? googleAuthStore.status.user?.picture || '' : ''
  );
  isGuest = $derived(!this.isGoogleSignedIn);

  private initialized = false;
  private token: string = '';
  private currentIdentityKey: string = '';
  private ws: WebSocket | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private watchInterval: ReturnType<typeof setInterval> | null = null;
  private pingInterval: ReturnType<typeof setInterval> | null = null;
  private lastPongAt = 0;
  private networkReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private presenceTimer: ReturnType<typeof setTimeout> | null = null;
  private lastSentPresenceKey = '';
  private authPromise: Promise<boolean> | null = null;
  private authPromiseKey: string = '';
  private expiryInterval: ReturnType<typeof setInterval> | null = null;
  private processedJoinEventIds = new Set<string>();
  private notifiedJoinRequestIds = new Set<string>();
  private inboxLoopRunning = false;
  private inboxLoopAbort: AbortController | null = null;

  private get shouldStayAlive(): boolean {
    if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
      return true;
    }
    if (
      this.incomingJoinRequests.length > 0 ||
      this.outgoingJoinTargets.size > 0 ||
      this.outgoingInviteTargets.size > 0
    ) {
      return true;
    }
    return player.isPlaying || jamStore.status === 'connected';
  }

  constructor() {
    if (typeof window !== 'undefined') {
      const savedShare = localStorage.getItem(SHARE_LISTENING_LOCAL_KEY);
      if (savedShare === '0') this.shareListeningLocal = false;
      const savedShareProfile = localStorage.getItem(SHARE_PROFILE_LOCAL_KEY);
      if (savedShareProfile === '0') this.shareProfileLocal = false;
    }
  }

  init() {
    if (this.initialized || typeof window === 'undefined') return;
    this.initialized = true;

    navigationStore.friendProfileResolver = (sub) => this.fetchFriendProfile(sub);

    jamStore.localIdentityResolver = () => ({
      name: this.displayName,
      picture: this.avatarUrl,
      isGuest: this.isGuest,
    });

    jamStore.iceServersResolver = async () => {
      if (!this.endpointUrl || !this.token) return [];
      const res = await this.authedFetch('/v1/jam/ice');
      if (!res.ok) return [];
      const data = (await res.json()) as { iceServers?: RTCIceServer[] };
      return Array.isArray(data.iceServers) ? data.iceServers : [];
    };

    jamStore.signalConfigResolver = async () => {
      if (!this.endpointUrl) {
        await this.resolveEndpoint();
      }
      if (!this.endpointUrl) return null;
      if (!this.token) {
        const ok = await this.ensureConnected();
        if (!ok || !this.token) return null;
      }
      return {
        endpointUrl: this.endpointUrl,
        token: this.token,
        sub: this.profile?.sub || this.currentIdentityKey,
      };
    };

    void this.resolveEndpoint();

    (window as any).__onAndroidJamAction = (action: string, requestId: string) => {
      void this.handleAndroidJamAction(action, requestId);
    };
    (window as any).__onAndroidWidgetReaction = (emoji: string, friendSub: string, friendName: string) => {
      this.handleWidgetReaction(emoji, friendSub, friendName);
    };
    const nativeBridge = (window as any).AndroidMediaNotification;
    if (nativeBridge?.consumePendingJamAction) {
      try {
        const raw = nativeBridge.consumePendingJamAction();
        if (raw) {
          const parsed = JSON.parse(raw) as { action?: string; requestId?: string };
          if (parsed.action && parsed.requestId) {
            setTimeout(() => {
              void this.handleAndroidJamAction(parsed.action!, parsed.requestId!);
            }, 300);
          }
        }
      } catch {
        // ignore malformed pending action
      }
    }
    if (nativeBridge?.consumePendingWidgetReaction) {
      try {
        const raw = nativeBridge.consumePendingWidgetReaction();
        if (raw) {
          const parsed = JSON.parse(raw) as { emoji?: string; friendSub?: string; friendName?: string };
          if (parsed.emoji) {
            setTimeout(() => {
              this.handleWidgetReaction(parsed.emoji!, parsed.friendSub || '', parsed.friendName || '');
            }, 400);
          }
        }
      } catch {
        // ignore
      }
    }

    const handleOnline = () => {
      if (!this.endpointUrl) return;
      if (this.networkReconnectTimer) clearTimeout(this.networkReconnectTimer);
      this.networkReconnectTimer = setTimeout(() => {
        this.networkReconnectTimer = null;
        if (!this.endpointUrl) return;
        this.wsCooldownUntil = 0;
        this.reconnectAttempt = 0;
        if (this.ws) {
          this.disconnectWs();
        }
        void this.ensureConnected().then((ok) => {
          if (ok) this.pushPresenceImmediate();
        });
      }, 300);
    };
    window.addEventListener('vibes:network-online', handleOnline);
    window.addEventListener('online', handleOnline);
    window.addEventListener('vibes:history-sync-needed', () => {
      if (this.endpointUrl && this.hasSession) {
        void this.syncHistoryNow();
      }
    });
    window.addEventListener('vibes:library-changed', () => {
      if (!this.endpointUrl || !this.hasSession) return;
      if (this.showcaseSyncTimer) clearTimeout(this.showcaseSyncTimer);
      this.showcaseSyncTimer = setTimeout(() => {
        this.showcaseSyncTimer = null;
        void this.syncShowcaseNow(true);
      }, 1200);
    });

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && this.endpointUrl) {
        if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
          void this.ensureConnected();
        } else {
          this.pushPresenceImmediate(true);
          if (navigationStore.currentTab === 'jam') {
            void this.refreshFriends();
            this.sendWatchRefresh();
          }
          if (navigationStore.currentTab === 'history') {
            void this.syncHistoryNow();
          }
        }
        if (this.hasSession && this.ws?.readyState !== WebSocket.OPEN) {
          this.startInboxWaitLoop();
        }
      }
    });

    // Periodically clear expired incoming join requests cleanly
    this.expiryInterval = setInterval(() => {
      if (this.incomingJoinRequests.length > 0) {
        const now = Date.now();
        const expired = this.incomingJoinRequests.filter((r) => r.expiresAt <= now);
        if (expired.length > 0) {
          this.incomingJoinRequests = this.incomingJoinRequests.filter((r) => r.expiresAt > now);
          for (const item of expired) {
            this.dismissNativeJoinNotification(item.requestId);
          }
        }
      }
    }, 3000);

    // Reactive watchers for identity changes, playback updates, and Jam tab visibility
    $effect.root(() => {
      $effect(() => {
        if (!googleAuthStore.isStatusResolved) {
          return;
        }
        const key = this.computeIdentityKey();
        const url = this.endpointUrl;
        const hasSess = this.hasSession;
        if (!url) {
          this.connectionState = 'unconfigured';
          return;
        }
        if (key !== this.currentIdentityKey || !hasSess) {
          untrack(() => {
            void this.switchIdentityAndConnect(key);
          });
        }
      });

      $effect(() => {
        const song = player.currentSong;
        const playing = player.isPlaying;
        const jamActive = jamStore.status === 'connected' ? jamStore.roomCode : null;
        const share = this.profile?.shareListening ?? this.shareListeningLocal;
        const connected = this.connectionState === 'connected';
        const hasSess = this.hasSession;
        if (!connected && !hasSess) return;
        untrack(() => {
          this.schedulePresencePush(song, playing, jamActive, share);
        });
      });

      $effect(() => {
        const onJamTab = navigationStore.currentTab === 'jam';
        const url = this.endpointUrl;
        const hasSess = this.hasSession;
        if (onJamTab && url && hasSess) {
          untrack(() => {
            void this.refreshFriends();
            this.sendWatchRefresh();
          });
        }
      });

      $effect(() => {
        const onHistoryTab = navigationStore.currentTab === 'history';
        const url = this.endpointUrl;
        const hasSess = this.hasSession;
        if (onHistoryTab && url) {
          untrack(() => {
            if (hasSess) {
              void this.syncHistoryNow();
            } else {
              void this.ensureConnected();
            }
          });
        }
      });
    });

    // Keep watch leases fresh only while user is viewing JamView (O(active viewers) edge scaling)
    this.watchInterval = setInterval(() => {
      if (
        document.visibilityState === 'visible' &&
        navigationStore.currentTab === 'jam' &&
        this.ws?.readyState === WebSocket.OPEN &&
        this.friends.length > 0
      ) {
        this.sendWatchRefresh();
      }
    }, 130_000);

    // Light heartbeat to keep NAT mappings alive and detect silent drops (also active while playing in background!)
    this.pingInterval = setInterval(() => {
      if (!this.shouldStayAlive || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
        return;
      }
      if (this.lastPongAt > 0 && Date.now() - this.lastPongAt > 90_000) {
        this.disconnectWs();
        this.scheduleWsReconnect();
        return;
      }
      try {
        this.ws.send(JSON.stringify({ type: 'PING', t: Date.now() }));
      } catch {
        this.disconnectWs();
        this.scheduleWsReconnect();
      }
    }, 35_000);

    // REST fallback poll & WS upgrade retry while Jam tab is open, playing in background, or join activity is active
    this.pollInterval = setInterval(() => {
      if (!this.shouldStayAlive || !this.endpointUrl || !this.token) {
        return;
      }
      const wsOpen = this.ws?.readyState === WebSocket.OPEN;
      if (!wsOpen && Date.now() >= this.wsCooldownUntil) {
        this.openWebSocket();
      }
      if (!wsOpen) {
        this.startInboxWaitLoop();
      }
      const needPoll =
        !wsOpen ||
        this.realtimeMode === 'poll' ||
        this.incomingJoinRequests.length > 0 ||
        this.outgoingJoinTargets.size > 0;
      if (
        needPoll &&
        (navigationStore.currentTab === 'jam' ||
          player.isPlaying ||
          this.incomingJoinRequests.length > 0 ||
          this.outgoingJoinTargets.size > 0) &&
        Date.now() - this.lastFriendsFetchedAt >= 8_000
      ) {
        void this.refreshFriends();
      }
    }, 10_000);

    // Periodic presence keepalive (>4min tracks) + HTTP heartbeat when in REST fallback mode
    this.heartbeatInterval = setInterval(() => {
      if (!this.shouldStayAlive || !this.endpointUrl || !this.token) {
        return;
      }
      if (this.lastPresenceSentAt > 0 && Date.now() - this.lastPresenceSentAt >= 120_000) {
        this.pushPresenceImmediate(true);
        return;
      }
      if (this.ws?.readyState !== WebSocket.OPEN) {
        void this.sendHttpHeartbeat();
      }
    }, 45_000);
  }

  private computeIdentityKey(): string {
    if (googleAuthStore.status.signed_in && googleAuthStore.status.user?.sub) {
      return `g:${googleAuthStore.status.user.sub}`;
    }
    return `guest:${getOrCreateGuestId()}`;
  }

  private async resolveEndpoint() {
    const override =
      typeof window !== 'undefined' ? localStorage.getItem(ENDPOINT_OVERRIDE_KEY) || '' : '';
    let url = normalizeEndpoint(override);
    if (!url && hasTauri()) {
      try {
        const baked = await invoke<string>('get_social_api_url');
        url = normalizeEndpoint(baked || '');
      } catch {
        url = '';
      }
    }
    this.endpointUrl = url;
    if (!url) {
      this.connectionState = 'unconfigured';
    }
  }

  async setEndpointUrl(rawUrl: string): Promise<boolean> {
    const normalized = normalizeEndpoint(rawUrl);
    if (typeof window !== 'undefined') {
      if (normalized) {
        localStorage.setItem(ENDPOINT_OVERRIDE_KEY, normalized);
      } else {
        localStorage.removeItem(ENDPOINT_OVERRIDE_KEY);
      }
    }
    this.disconnectWs();
    this.token = '';
    this.currentIdentityKey = '';
    this.profile = null;
    this.friends = [];
    this.incomingFriendRequests = [];
    this.endpointUrl = normalized;

    if (!normalized) {
      this.connectionState = 'unconfigured';
      return true;
    }

    const ok = await this.ensureConnected();
    if (ok) {
      navigationStore.showToastNotification('Connected to Vibes Social', 1500, 'accent');
    } else {
      navigationStore.showToastNotification('Could not reach server', 1700, 'error');
    }
    return ok;
  }

  private loadCachedSession(identityKey: string): boolean {
    if (typeof window === 'undefined') return false;
    try {
      const raw = localStorage.getItem(SESSION_CACHE_KEY);
      if (!raw) return false;
      const parsed = JSON.parse(raw) as {
        identityKey: string;
        endpointUrl: string;
        token: string;
        user: SocialUserProfile;
      };
      if (
        parsed.identityKey === identityKey &&
        parsed.endpointUrl === this.endpointUrl &&
        parsed.token &&
        parsed.user
      ) {
        this.token = parsed.token;
        this.hasSession = true;
        this.profile = parsed.user;
        this.shareListeningLocal = parsed.user.shareListening;
        if (typeof parsed.user.shareProfile === 'boolean') {
          this.shareProfileLocal = parsed.user.shareProfile;
        }
        this.allowJoinRequestsLocal = parsed.user.allowJoinRequests;
        if (this.friends.length === 0) {
          this.loadCachedFriends(identityKey);
        }
        return true;
      }
    } catch {
      // ignore corrupted cache
    }
    return false;
  }

  private saveCachedSession(identityKey: string, token: string, user: SocialUserProfile) {
    if (typeof window === 'undefined') return;
    try {
      localStorage.setItem(
        SESSION_CACHE_KEY,
        JSON.stringify({ identityKey, endpointUrl: this.endpointUrl, token, user })
      );
    } catch {
      // ignore quota error
    }
  }

  private clearCachedSession() {
    this.token = '';
    this.hasSession = false;
    if (typeof window !== 'undefined') {
      try {
        localStorage.removeItem(SESSION_CACHE_KEY);
      } catch {
        // ignore
      }
    }
  }

  private loadCachedFriends(identityKey: string) {
    if (typeof window === 'undefined' || !identityKey) return;
    try {
      const raw = localStorage.getItem(`vibes_social_friends_v1:${identityKey}`);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        this.friends = parsed.map((f: FriendItem) => ({
          ...f,
          presence: {
            online: false,
            song: null,
            isPlaying: false,
            jamCode: null,
            updatedAt: f?.presence?.updatedAt ?? 0,
          },
        }));
      }
    } catch {
      // ignore corrupted friends cache
    }
  }

  private saveCachedFriends(identityKey: string, list: FriendItem[]) {
    if (typeof window === 'undefined' || !identityKey) return;
    try {
      localStorage.setItem(`vibes_social_friends_v1:${identityKey}`, JSON.stringify(list));
    } catch {
      // ignore quota error
    }
  }

  private scheduleAuthRetry(delayMs = 10_000) {
    if (this.authRetryTimer || !this.endpointUrl || this.hasSession) return;
    this.authRetryTimer = setTimeout(() => {
      this.authRetryTimer = null;
      if (this.endpointUrl && !this.hasSession && (typeof navigator === 'undefined' || navigator.onLine)) {
        void this.ensureConnected();
      }
    }, delayMs);
  }

  private clearAuthRetry() {
    if (this.authRetryTimer) {
      clearTimeout(this.authRetryTimer);
      this.authRetryTimer = null;
    }
  }

  private async switchIdentityAndConnect(targetKey: string) {
    if (this.authPromise && this.authPromiseKey !== targetKey) {
      try {
        await this.authPromise;
      } catch {
        // ignore in-flight failure from superseded identity
      }
    }
    this.clearAuthRetry();
    this.disconnectWs();
    this.token = '';
    this.hasSession = false;
    this.profile = null;
    this.friends = [];
    this.incomingFriendRequests = [];
    this.pendingSnapshot.clear();
    this.lastSentPresenceKey = '';
    this.lastPresenceSentAt = 0;
    this.lastFriendsFetchedAt = 0;
    this.wsCooldownUntil = 0;
    this.currentIdentityKey = targetKey;
    await this.ensureConnected();
  }

  async ensureConnected(): Promise<boolean> {
    if (!this.endpointUrl) {
      this.connectionState = 'unconfigured';
      return false;
    }
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      this.connectionState = 'offline';
      return false;
    }

    const key = this.computeIdentityKey();
    if (this.authPromise) {
      if (this.authPromiseKey === key) return this.authPromise;
      try {
        await this.authPromise;
      } catch {
        // ignore superseded auth promise
      }
    }

    this.clearAuthRetry();
    const activeKey = this.computeIdentityKey();
    this.authPromiseKey = activeKey;
    this.authPromise = (async () => {
      this.currentIdentityKey = activeKey;

      if (!this.token && !this.loadCachedSession(activeKey)) {
        const authed = await this.authenticateWithBackend(activeKey);
        if (!authed) {
          this.connectionState = 'offline';
          this.scheduleAuthRetry();
          return false;
        }
      }

      if (this.computeIdentityKey() !== activeKey) {
        return false;
      }

      const friendsOk = await this.refreshFriends();
      if (this.computeIdentityKey() !== activeKey) {
        return false;
      }
      if (!this.hasSession) {
        this.connectionState = 'offline';
        this.scheduleAuthRetry();
        return false;
      }

      if (friendsOk) {
        this.connectionState = 'connected';
      }
      this.openWebSocket();
      this.pushPresenceImmediate();
      void this.syncHistoryNow();
      void this.syncShowcaseNow();
      return friendsOk || this.ws?.readyState === WebSocket.OPEN;
    })().finally(() => {
      this.authPromise = null;
      this.authPromiseKey = '';
    });

    const ok = await this.authPromise;
    const latestKey = this.computeIdentityKey();
    if (latestKey !== activeKey) {
      await this.switchIdentityAndConnect(latestKey);
      return Boolean(this.token);
    }
    return ok;
  }

  private async authenticateWithBackend(identityKey: string): Promise<boolean> {
    if (!this.endpointUrl) return false;
    try {
      let resp: Response;
      if (identityKey.startsWith('g:') && hasTauri()) {
        const proof = await googleAuthStore.getFreshAuthProof();
        resp = await fetch(`${this.endpointUrl}/v1/auth/google`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            idToken: proof.id_token || undefined,
            accessToken: proof.access_token,
          }),
        });
      } else {
        const guestId = getOrCreateGuestId();
        resp = await fetch(`${this.endpointUrl}/v1/auth/guest`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ guestId }),
        });
      }

      if (!resp.ok) return false;
      const data = (await resp.json()) as { token: string; user: SocialUserProfile };
      this.token = data.token;
      this.hasSession = true;
      this.profile = data.user;
      this.shareListeningLocal = data.user.shareListening;
      if (typeof data.user.shareProfile === 'boolean') {
        this.shareProfileLocal = data.user.shareProfile;
      }
      this.allowJoinRequestsLocal = data.user.allowJoinRequests;
      this.saveCachedSession(identityKey, data.token, data.user);
      return true;
    } catch (e) {
      console.warn('[SocialStore] Auth error:', e);
      return false;
    }
  }

  private async authedFetch(path: string, init: RequestInit = {}): Promise<Response> {
    const doFetch = () => {
      const headers = new Headers(init.headers);
      if (this.token) headers.set('Authorization', `Bearer ${this.token}`);
      if (init.body && !headers.has('Content-Type')) {
        headers.set('Content-Type', 'application/json');
      }
      return fetch(`${this.endpointUrl}${path}`, { ...init, headers });
    };

    let res = await doFetch();
    if (res.status === 401) {
      const refreshed = await this.authenticateWithBackend(this.computeIdentityKey());
      if (refreshed) {
        res = await doFetch();
      } else {
        this.clearCachedSession();
      }
    }
    return res;
  }

  private openWebSocket() {
    if (!this.endpointUrl || !this.token) return;
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }
    if (Date.now() < this.wsCooldownUntil) {
      this.realtimeMode = 'poll';
      if (this.lastFriendsFetchedAt > 0) {
        this.connectionState = 'connected';
      }
      this.startInboxWaitLoop();
      return;
    }

    if (this.connectionState !== 'connected') {
      this.connectionState = 'connecting';
    }
    const wsUrl =
      this.endpointUrl.replace(/^http:/i, 'ws:').replace(/^https:/i, 'wss:') +
      `/v1/ws?token=${encodeURIComponent(this.token)}`;

    let opened = false;
    try {
      const socket = new WebSocket(wsUrl);
      this.ws = socket;

      socket.onopen = () => {
        if (this.ws !== socket) return;
        opened = true;
        this.wsCooldownUntil = 0;
        this.realtimeMode = 'ws';
        this.connectionState = 'connected';
        this.reconnectAttempt = 0;
        this.lastPongAt = Date.now();
        this.stopInboxWaitLoop();
        this.pushPresenceImmediate();
        if (navigationStore.currentTab === 'jam') {
          this.sendWatchRefresh();
        }
      };

      socket.onmessage = (ev) => {
        if (typeof ev.data !== 'string') return;
        this.lastPongAt = Date.now();
        try {
          this.handleWsEvent(JSON.parse(ev.data));
        } catch {
          // ignore invalid frame
        }
      };

      socket.onclose = () => {
        if (this.ws === socket) {
          this.ws = null;
          if (!opened) {
            // Do not keep UI offline when REST HTTP is working; back off doomed DO WS upgrades for 3m
            // and immediately run fast /v1/inbox/wait long-polling for sub-400ms invite delivery
            this.wsCooldownUntil = Date.now() + 180_000;
            this.realtimeMode = 'poll';
            if (typeof navigator !== 'undefined' && !navigator.onLine) {
              this.connectionState = 'offline';
            } else if (this.lastFriendsFetchedAt > 0) {
              this.connectionState = 'connected';
            } else {
              void this.refreshFriends().then((ok) => {
                if (!ok) this.connectionState = 'offline';
              });
            }
          } else {
            this.realtimeMode = 'poll';
            if (typeof navigator !== 'undefined' && !navigator.onLine) {
              this.connectionState = 'offline';
            } else if (this.lastFriendsFetchedAt > 0) {
              this.connectionState = 'connected';
            } else {
              this.connectionState = 'offline';
            }
          }
          this.startInboxWaitLoop();
          this.scheduleWsReconnect();
        }
      };

      socket.onerror = () => {
        // onclose handles reconnect cleanly
      };
    } catch {
      this.realtimeMode = 'poll';
      if (this.lastFriendsFetchedAt === 0) {
        this.connectionState = 'offline';
      }
      this.startInboxWaitLoop();
      this.scheduleWsReconnect();
    }
  }

  private isWsOpen(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  private stopInboxWaitLoop() {
    this.inboxLoopRunning = false;
    if (this.inboxLoopAbort) {
      this.inboxLoopAbort.abort();
      this.inboxLoopAbort = null;
    }
  }

  private startInboxWaitLoop() {
    if (
      this.inboxLoopRunning ||
      !this.endpointUrl ||
      !this.token ||
      !this.shouldStayAlive ||
      this.ws?.readyState === WebSocket.OPEN ||
      (typeof navigator !== 'undefined' && !navigator.onLine)
    ) {
      return;
    }

    this.inboxLoopRunning = true;
    void (async () => {
      let errCount = 0;
      try {
        while (
          this.inboxLoopRunning &&
          this.endpointUrl &&
          this.token &&
          this.shouldStayAlive &&
          !this.isWsOpen()
        ) {
          if (typeof navigator !== 'undefined' && !navigator.onLine) {
            break;
          }
          if (this.inboxLoopAbort) {
            this.inboxLoopAbort.abort();
          }
          const controller = new AbortController();
          this.inboxLoopAbort = controller;

          try {
            const knownIds = this.incomingJoinRequests.map((r) => r.requestId).join(',');
            const res = await this.authedFetch(
              `/v1/inbox/wait?known=${encodeURIComponent(knownIds)}`,
              { signal: controller.signal }
            );
            if (!this.inboxLoopRunning || this.isWsOpen()) break;

            if (!res.ok) {
              errCount += 1;
              await new Promise((r) => setTimeout(r, Math.min(5000, 700 * errCount)));
              continue;
            }

            errCount = 0;
            const data = (await res.json()) as {
              pendingJoinRequests?: PendingJoinRequest[] | null;
              joinEvents?: Array<Record<string, any>>;
            };

            if (Array.isArray(data.pendingJoinRequests)) {
              const now = Date.now();
              const prevIds = new Set(this.incomingJoinRequests.map((r) => r.requestId));
              const fresh = data.pendingJoinRequests.filter((r) => r.expiresAt > now);
              const freshIds = new Set(fresh.map((r) => r.requestId));

              for (const old of this.incomingJoinRequests) {
                if (!freshIds.has(old.requestId)) {
                  this.dismissNativeJoinNotification(old.requestId);
                }
              }

              this.incomingJoinRequests = fresh;
              for (const item of fresh) {
                if (!prevIds.has(item.requestId)) {
                  this.notifyIncomingJoinRequest(item);
                }
              }
            }

            if (Array.isArray(data.joinEvents) && data.joinEvents.length > 0) {
              for (const ev of data.joinEvents) {
                this.handleWsEvent(ev);
              }
            }

            await new Promise((r) => setTimeout(r, 80));
          } catch (err: any) {
            if (err?.name === 'AbortError' || !this.inboxLoopRunning) break;
            errCount += 1;
            await new Promise((r) => setTimeout(r, Math.min(5000, 800 * errCount)));
          }
        }
      } finally {
        this.inboxLoopRunning = false;
        this.inboxLoopAbort = null;
      }
    })();
  }

  private scheduleWsReconnect() {
    if (this.reconnectTimer || !this.endpointUrl || !this.token) return;
    const baseDelay = Math.min(30_000, 1500 * Math.pow(2, this.reconnectAttempt));
    const cooldownDelay = Math.max(0, this.wsCooldownUntil - Date.now());
    const delay = Math.max(baseDelay, cooldownDelay);
    this.reconnectAttempt = Math.min(5, this.reconnectAttempt + 1);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.endpointUrl && this.token && (typeof navigator === 'undefined' || navigator.onLine)) {
        this.openWebSocket();
      }
    }, delay);
  }

  private disconnectWs() {
    this.stopInboxWaitLoop();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      const old = this.ws;
      this.ws = null;
      try {
        old.close();
      } catch {
        // ignore
      }
    }
  }

  private sendWatchRefresh() {
    if (this.ws?.readyState !== WebSocket.OPEN) return;
    this.ws.send(
      JSON.stringify({
        type: 'WATCH_REFRESH',
        friendSubs: this.friends.map((f) => f.sub),
      })
    );
  }

  private handleWsEvent(ev: any) {
    if (!ev || typeof ev !== 'object') return;

    if (ev.type === 'FRIENDS_SNAPSHOT' && Array.isArray(ev.friends)) {
      const map = new Map<string, FriendPresence>();
      for (const item of ev.friends) {
        if (item?.sub && item?.presence) {
          map.set(item.sub, item.presence);
          this.pendingSnapshot.set(item.sub, item.presence);
        }
      }
      if (this.friends.length > 0) {
        this.friends = this.friends.map((f) => {
          const fresh = map.get(f.sub);
          return fresh ? { ...f, presence: fresh } : f;
        });
      }
      this.pushWidgetSnapshot();
    } else if (ev.type === 'FRIEND_PRESENCE' && ev.sub && ev.presence) {
      this.friends = this.friends.map((f) =>
        f.sub === ev.sub ? { ...f, presence: ev.presence } : f
      );
      this.pushWidgetSnapshot();
    } else if (ev.type === 'FRIEND_REQUEST' && ev.request) {
      const exists = this.incomingFriendRequests.some((r) => r.id === ev.request.id);
      if (!exists) {
        this.incomingFriendRequests = [ev.request, ...this.incomingFriendRequests];
        navigationStore.showToastNotification(
          `${ev.request.displayName} sent a friend request`,
          2200,
          'accent'
        );
      }
    } else if (ev.type === 'FRIEND_ACCEPTED' && ev.friend) {
      void this.refreshFriends().then(() => this.sendWatchRefresh());
      navigationStore.showToastNotification(
        `Friends with ${ev.friend.displayName}`,
        1800,
        'accent'
      );
    } else if (ev.type === 'FRIEND_REMOVED' && ev.sub) {
      this.friends = this.friends.filter((f) => f.sub !== ev.sub);
      this.pushWidgetSnapshot();
    } else if (ev.type === 'JOIN_REQUEST' && ev.request) {
      const req = ev.request as PendingJoinRequest;
      this.incomingJoinRequests = [
        req,
        ...this.incomingJoinRequests.filter((r) => r.fromSub !== req.fromSub),
      ];
      this.notifyIncomingJoinRequest(req);
    } else if (ev.type === 'JOIN_ACCEPTED' && ev.roomCode) {
      if (ev.requestId && this.processedJoinEventIds.has(ev.requestId)) return;
      if (ev.requestId) {
        if (this.processedJoinEventIds.size >= 100) this.processedJoinEventIds.clear();
        this.processedJoinEventIds.add(ev.requestId);
      }
      const next = new Set(this.outgoingJoinTargets);
      next.delete(ev.fromSub);
      this.outgoingJoinTargets = next;
      void this.autoJoinAcceptedRoom(ev.roomCode, ev.fromName || 'friend');
    } else if (ev.type === 'JOIN_DECLINED') {
      if (ev.requestId && this.processedJoinEventIds.has(ev.requestId)) return;
      if (ev.requestId) {
        if (this.processedJoinEventIds.size >= 100) this.processedJoinEventIds.clear();
        this.processedJoinEventIds.add(ev.requestId);
      }
      const next = new Set(this.outgoingJoinTargets);
      next.delete(ev.fromSub);
      this.outgoingJoinTargets = next;
      navigationStore.showToastNotification('Join request declined', 1600, 'neutral');
    }
  }

  private async autoJoinAcceptedRoom(roomCode: string, hostName: string) {
    if (
      jamStore.roomCode === roomCode &&
      (jamStore.status === 'connected' || jamStore.status === 'connecting')
    ) {
      return;
    }
    const ok = await jamStore.joinJam(roomCode);
    if (ok) {
      navigationStore.showToastNotification(`Joined ${hostName}'s Jam`, 1800, 'accent');
    } else {
      navigationStore.showToastNotification(
        jamStore.errorMessage || 'Could not connect to Jam',
        1800,
        'error'
      );
    }
  }

  private schedulePresencePush(
    song: typeof player.currentSong,
    isPlaying: boolean,
    jamCode: string | null,
    shareListening: boolean
  ) {
    if (!this.endpointUrl || !this.token) return;
    if (this.presenceTimer) clearTimeout(this.presenceTimer);
    this.presenceTimer = setTimeout(() => {
      this.presenceTimer = null;
      this.pushPresencePayload(song, isPlaying, jamCode, shareListening);
    }, 300);
  }

  private pushPresenceImmediate(force = true) {
    if (force) {
      this.lastSentPresenceKey = '';
    }
    this.pushPresencePayload(
      player.currentSong,
      player.isPlaying,
      jamStore.status === 'connected' ? jamStore.roomCode : null,
      this.profile?.shareListening ?? this.shareListeningLocal,
      force
    );
  }

  private pushPresencePayload(
    song: typeof player.currentSong,
    isPlaying: boolean,
    jamCode: string | null,
    shareListening: boolean,
    force = false
  ) {
    this.pushWidgetSnapshot();
    if (!this.endpointUrl || !this.token) return;
    const payload = {
      shareListening,
      isPlaying: shareListening ? isPlaying : false,
      jamCode: shareListening ? jamCode : null,
      song:
        shareListening && song
          ? {
              id: song.id,
              title: song.title,
              artist: song.artist,
              album: song.album,
              duration: song.duration,
              thumb: song.thumb,
            }
          : null,
    };
    const fp = JSON.stringify(payload);
    if (!force && fp === this.lastSentPresenceKey) return;
    this.lastSentPresenceKey = fp;
    this.lastPresenceSentAt = Date.now();

    if (this.ws?.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(JSON.stringify({ type: 'PRESENCE', ...payload }));
        return;
      } catch {
        // Fall through to HTTP PUT /v1/presence
      }
    }
    void this.authedFetch('/v1/presence', {
      method: 'PUT',
      body: fp,
    })
      .then((res) => {
        if (res.ok && this.connectionState !== 'connected') {
          this.connectionState = 'connected';
        }
      })
      .catch(() => {
        this.lastSentPresenceKey = '';
      });
  }

  private async sendHttpHeartbeat() {
    if (!this.endpointUrl || !this.token) return;
    try {
      const res = await this.authedFetch('/v1/heartbeat', { method: 'POST' });
      if (res.ok) {
        if (this.connectionState !== 'connected') {
          this.connectionState = 'connected';
        }
      }
    } catch {
      // ignore transient heartbeat failure
    }
  }

  async refreshFriends(): Promise<boolean> {
    if (!this.endpointUrl || !this.token) return false;
    this.isLoadingFriends = true;
    try {
      const res = await this.authedFetch('/v1/friends');
      if (!res.ok) {
        if (res.status === 401 && !this.hasSession) {
          this.connectionState = 'offline';
        }
        return false;
      }
      const data = (await res.json()) as {
        friends?: FriendItem[];
        incomingRequests?: PendingFriendRequest[];
        pendingJoinRequests?: PendingJoinRequest[];
        joinEvents?: Array<Record<string, any>>;
      };
      this.lastFriendsFetchedAt = Date.now();
      if (this.connectionState !== 'connected') {
        this.connectionState = 'connected';
      }
      if (Array.isArray(data.friends)) {
        const merged = data.friends.map((f) => {
          const snap = this.pendingSnapshot.get(f.sub);
          if (snap && (snap.updatedAt ?? 0) >= (f.presence?.updatedAt ?? 0)) {
            return { ...f, presence: snap };
          }
          return f;
        });
        this.pendingSnapshot.clear();
        this.friends = merged;
        this.saveCachedFriends(this.currentIdentityKey, merged);
        this.pushWidgetSnapshot();
      }
      if (Array.isArray(data.incomingRequests)) {
        this.incomingFriendRequests = data.incomingRequests;
      }
      if (Array.isArray(data.pendingJoinRequests)) {
        const now = Date.now();
        const prevIds = new Set(this.incomingJoinRequests.map((r) => r.requestId));
        const freshServer = data.pendingJoinRequests.filter((r) => r.expiresAt > now);
        const existingIds = new Set(freshServer.map((r) => r.requestId));
        const mergedJoins = [
          ...freshServer,
          ...this.incomingJoinRequests.filter((r) => r.expiresAt > now && !existingIds.has(r.requestId)),
        ];
        this.incomingJoinRequests = mergedJoins;
        for (const reqItem of freshServer) {
          if (!prevIds.has(reqItem.requestId)) {
            this.notifyIncomingJoinRequest(reqItem);
          }
        }
      }
      if (Array.isArray(data.joinEvents)) {
        for (const ev of data.joinEvents) {
          this.handleWsEvent(ev);
        }
      }
      return true;
    } catch (e) {
      console.warn('[SocialStore] refreshFriends failed:', e);
      return false;
    } finally {
      this.isLoadingFriends = false;
    }
  }

  async sendFriendRequest(target: string): Promise<{ ok: boolean; message: string }> {
    const clean = target.trim();
    if (!clean) return { ok: false, message: 'Enter a friend code or email' };
    if (!this.endpointUrl) return { ok: false, message: 'Connect a server first' };

    const ready = await this.ensureConnected();
    if (!ready) return { ok: false, message: 'Offline' };

    try {
      const res = await this.authedFetch('/v1/friends/request', {
        method: 'POST',
        body: JSON.stringify({ target: clean }),
      });
      const data = (await res.json()) as {
        status?: string;
        targetName?: string;
        error?: string;
      };
      if (!res.ok) {
        return { ok: false, message: data.error || 'Could not send request' };
      }
      if (data.status === 'accepted') {
        await this.refreshFriends();
        this.sendWatchRefresh();
        return { ok: true, message: 'Friend added' };
      }
      return {
        ok: true,
        message: data.targetName ? `Requested ${data.targetName}` : 'Friend request sent',
      };
    } catch {
      return { ok: false, message: 'Network error' };
    }
  }

  async respondFriendRequest(requestId: string, accept: boolean) {
    if (!this.endpointUrl || !this.token) return;
    const prev = this.incomingFriendRequests;
    this.incomingFriendRequests = prev.filter((r) => r.id !== requestId);
    try {
      const res = await this.authedFetch('/v1/friends/respond', {
        method: 'POST',
        body: JSON.stringify({ requestId, accept }),
      });
      if (!res.ok) {
        this.incomingFriendRequests = prev;
        return;
      }
      if (accept) {
        await this.refreshFriends();
        this.sendWatchRefresh();
        navigationStore.showToastNotification('Friend added', 1400, 'accent');
      }
    } catch {
      this.incomingFriendRequests = prev;
    }
  }

  async removeFriend(sub: string) {
    if (!this.endpointUrl || !this.token) return;
    const prev = this.friends;
    this.friends = prev.filter((f) => f.sub !== sub);
    try {
      const res = await this.authedFetch(`/v1/friends/${encodeURIComponent(sub)}`, {
        method: 'DELETE',
      });
      if (!res.ok) {
        this.friends = prev;
      } else {
        this.sendWatchRefresh();
        navigationStore.showToastNotification('Removed friend', 1300, 'neutral');
      }
    } catch {
      this.friends = prev;
    }
  }

  async requestJoinFriend(friend: FriendItem) {
    // If friend already has a public jamCode shared and no request gate blocked it, we still ask permission cleanly
    if (!this.endpointUrl || !this.token) return;
    if (this.outgoingJoinTargets.has(friend.sub)) return;

    const next = new Set(this.outgoingJoinTargets);
    next.add(friend.sub);
    this.outgoingJoinTargets = next;

    try {
      const res = await this.authedFetch('/v1/jam/request', {
        method: 'POST',
        body: JSON.stringify({ targetSub: friend.sub }),
      });
      const data = (await res.json()) as { ok?: boolean; error?: string };
      if (!res.ok) {
        const rolled = new Set(this.outgoingJoinTargets);
        rolled.delete(friend.sub);
        this.outgoingJoinTargets = rolled;
        navigationStore.showToastNotification(data.error || 'Request failed', 1700, 'error');
        return;
      }
      if (!this.isWsOpen()) {
        this.startInboxWaitLoop();
      }
      navigationStore.showToastNotification(
        `Asked ${friend.displayName} to join`,
        1600,
        'accent'
      );
      setTimeout(() => {
        if (this.outgoingJoinTargets.has(friend.sub)) {
          const expired = new Set(this.outgoingJoinTargets);
          expired.delete(friend.sub);
          this.outgoingJoinTargets = expired;
        }
      }, 65_000);
    } catch {
      const rolled = new Set(this.outgoingJoinTargets);
      rolled.delete(friend.sub);
      this.outgoingJoinTargets = rolled;
      navigationStore.showToastNotification('Network error', 1500, 'error');
    }
  }

  async inviteFriendToJam(friend: FriendItem) {
    if (!this.endpointUrl || !this.token) {
      navigationStore.showToastNotification('Connect to friends first', 1500, 'error');
      return;
    }
    if (this.outgoingInviteTargets.has(friend.sub)) return;

    const next = new Set(this.outgoingInviteTargets);
    next.add(friend.sub);
    this.outgoingInviteTargets = next;

    try {
      let roomCode: string | null = null;
      if (jamStore.status === 'connected' && jamStore.roomCode) {
        roomCode = jamStore.roomCode;
      } else {
        roomCode = await jamStore.hostJam();
      }

      if (!roomCode) {
        const rolled = new Set(this.outgoingInviteTargets);
        rolled.delete(friend.sub);
        this.outgoingInviteTargets = rolled;
        navigationStore.showToastNotification('Could not start Jam room', 1700, 'error');
        return;
      }

      const res = await this.authedFetch('/v1/jam/invite', {
        method: 'POST',
        body: JSON.stringify({
          targetSub: friend.sub,
          roomCode,
          songTitle: player.currentSong?.title || null,
        }),
      });
      const data = (await res.json()) as { ok?: boolean; error?: string };
      if (!res.ok) {
        const rolled = new Set(this.outgoingInviteTargets);
        rolled.delete(friend.sub);
        this.outgoingInviteTargets = rolled;
        navigationStore.showToastNotification(data.error || 'Invite failed', 1700, 'error');
        return;
      }

      navigationStore.showToastNotification(`Invited ${friend.displayName}`, 1600, 'accent');
      void import('./rewardsStore.svelte').then((m) => m.rewardsStore.recordInviteShared());
      setTimeout(() => {
        if (this.outgoingInviteTargets.has(friend.sub)) {
          const expired = new Set(this.outgoingInviteTargets);
          expired.delete(friend.sub);
          this.outgoingInviteTargets = expired;
        }
      }, 65_000);
    } catch {
      const rolled = new Set(this.outgoingInviteTargets);
      rolled.delete(friend.sub);
      this.outgoingInviteTargets = rolled;
      navigationStore.showToastNotification('Network error', 1500, 'error');
    }
  }

  private playForegroundJoinChime() {
    if (typeof window === 'undefined') return;
    try {
      const AudioCtx = (window as any).AudioContext || (window as any).webkitAudioContext;
      if (!AudioCtx) return;
      const ctx = new AudioCtx();
      const now = ctx.currentTime;
      const playNote = (freq: number, startOffset: number, dur: number) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(freq, now + startOffset);
        gain.gain.setValueAtTime(0.0001, now + startOffset);
        gain.gain.exponentialRampToValueAtTime(0.045, now + startOffset + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + startOffset + dur);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(now + startOffset);
        osc.stop(now + startOffset + dur + 0.02);
      };
      playNote(587.33, 0, 0.16);
      playNote(880, 0.09, 0.24);
      setTimeout(() => {
        try {
          void ctx.close();
        } catch {
          // ignore
        }
      }, 600);
    } catch {
      // ignore if audio context blocked
    }
  }

  private notifyIncomingJoinRequest(req: PendingJoinRequest) {
    if (!req?.requestId || this.notifiedJoinRequestIds.has(req.requestId)) return;
    if (this.notifiedJoinRequestIds.size >= 100) this.notifiedJoinRequestIds.clear();
    this.notifiedJoinRequestIds.add(req.requestId);

    const bridge =
      typeof window !== 'undefined' ? (window as any).AndroidMediaNotification : null;
    const isAppFg = bridge?.isAppInForeground
      ? Boolean(bridge.isAppInForeground())
      : typeof document !== 'undefined' && document.visibilityState === 'visible';

    const isInvite = req.kind === 'jam_invite';
    const notifSong = (req.songTitle || player.currentSong?.title || '').trim();
    if (!isAppFg) {
      if (isInvite && bridge?.showJamInviteNotification) {
        try {
          bridge.showJamInviteNotification(
            req.requestId,
            req.fromName || 'Friend',
            req.fromPicture || '',
            notifSong
          );
        } catch {
          // ignore bridge error
        }
      } else if (bridge?.showJamRequestNotification) {
        try {
          bridge.showJamRequestNotification(
            req.requestId,
            req.fromName || 'Friend',
            req.fromPicture || '',
            notifSong
          );
        } catch {
          // ignore bridge error
        }
      }
    } else if (isAppFg) {
      this.playForegroundJoinChime();
    }
  }

  private dismissNativeJoinNotification(requestId: string) {
    if (typeof window === 'undefined') return;
    try {
      (window as any).AndroidMediaNotification?.dismissJamRequestNotification?.(requestId || '');
    } catch {
      // ignore
    }
  }

  private async handleAndroidJamAction(action: string, requestId: string) {
    this.dismissNativeJoinNotification(requestId);
    if (action === 'open') {
      navigationStore.recordTab('jam');
      return;
    }
    if (action !== 'accept' && action !== 'decline') return;

    await this.ensureConnected();
    let req = this.incomingJoinRequests.find((r) => r.requestId === requestId);
    if (!req) {
      await this.refreshFriends();
      req = this.incomingJoinRequests.find((r) => r.requestId === requestId);
    }
    if (!req) {
      if (action === 'accept') {
        navigationStore.recordTab('jam');
        navigationStore.showToastNotification('Join request expired', 1600, 'neutral');
      }
      return;
    }

    if (action === 'accept') {
      navigationStore.recordTab('jam');
    }
    await this.respondJoinRequest(req, action === 'accept');
  }

  async respondJoinRequest(req: PendingJoinRequest, accept: boolean) {
    this.incomingJoinRequests = this.incomingJoinRequests.filter(
      (r) => r.requestId !== req.requestId
    );
    this.dismissNativeJoinNotification(req.requestId);
    if (!this.endpointUrl || !this.token) return;

    if (req.kind === 'jam_invite') {
      // Clear pending invite server-side without bouncing an acceptance notification back to the host
      void this.authedFetch('/v1/jam/respond', {
        method: 'POST',
        body: JSON.stringify({
          requestId: req.requestId,
          fromSub: req.fromSub,
          accept,
          roomCode: req.roomCode || null,
          skipNotify: true,
        }),
      }).catch(() => {});

      if (accept && req.roomCode) {
        navigationStore.recordTab('jam');
        const ok = await jamStore.joinJam(req.roomCode);
        if (ok) {
          navigationStore.showToastNotification(`Joined ${req.fromName}'s Jam`, 1600, 'accent');
        } else {
          navigationStore.showToastNotification(
            jamStore.errorMessage || 'Could not join Jam',
            1800,
            'error'
          );
        }
      }
      return;
    }

    try {
      let roomCode: string | null = null;
      if (accept) {
        if (jamStore.status === 'connected' && jamStore.role === 'host' && jamStore.roomCode) {
          roomCode = jamStore.roomCode;
        } else {
          roomCode = await jamStore.hostJam();
        }
        if (!roomCode) {
          navigationStore.showToastNotification('Could not start Jam room', 1700, 'error');
          return;
        }
      }

      const resp = await this.authedFetch('/v1/jam/respond', {
        method: 'POST',
        body: JSON.stringify({
          requestId: req.requestId,
          fromSub: req.fromSub,
          accept,
          roomCode,
        }),
      });

      if (!resp.ok) {
        navigationStore.showToastNotification('Could not notify friend', 1600, 'error');
        return;
      }

      if (accept && roomCode) {
        navigationStore.showToastNotification(`Jamming with ${req.fromName}`, 1600, 'accent');
      }
    } catch (e) {
      console.error('[SocialStore] respondJoinRequest failed:', e);
    }
  }

  async setShareListening(val: boolean) {
    this.shareListeningLocal = val;
    if (typeof window !== 'undefined') {
      localStorage.setItem(SHARE_LISTENING_LOCAL_KEY, val ? '1' : '0');
    }
    if (this.profile) {
      this.profile = { ...this.profile, shareListening: val };
    }
    if (this.endpointUrl && this.token) {
      try {
        await this.authedFetch('/v1/me/privacy', {
          method: 'PATCH',
          body: JSON.stringify({ shareListening: val }),
        });
      } catch {
        // local state already updated; WS presence push reflects immediately
      }
    }
    this.pushPresenceImmediate();
  }

  async setShareProfile(val: boolean) {
    this.shareProfileLocal = val;
    if (typeof window !== 'undefined') {
      localStorage.setItem(SHARE_PROFILE_LOCAL_KEY, val ? '1' : '0');
    }
    if (this.profile) {
      this.profile = { ...this.profile, shareProfile: val };
    }
    if (this.endpointUrl && this.token) {
      try {
        await this.authedFetch('/v1/me/privacy', {
          method: 'PATCH',
          body: JSON.stringify({ shareProfile: val }),
        });
      } catch {
        // local toggle retained; showcase sync carries state too
      }
    }
  }

  async syncShowcaseNow(force = false): Promise<boolean> {
    if (!this.endpointUrl) return false;
    if (!this.token) {
      if (!force) return false;
      const connected = await this.ensureConnected();
      if (!connected || !this.token) return false;
    }
    if (this.showcaseSyncPromise) return this.showcaseSyncPromise;
    if (!force && Date.now() - this.lastShowcaseSyncedAt < 15_000) {
      return true;
    }

    this.showcaseSyncPromise = (async () => {
      try {
        const pinnedArtists = artistStore.pinnedArtists.slice(0, 24).map((a) => ({
          browseId: a.browse_id,
          name: a.name,
          thumb: a.thumb || '',
          subscribers: a.subscribers || '',
        }));
        const playlists = playlistStore.userPlaylists.slice(0, 15).map((p) => ({
          id: p.id,
          name: p.name,
          browseId: p.browse_id || undefined,
          coverThumb: p.cover_thumb || p.songs[0]?.thumb || '',
          songCount: p.songs.length,
          tracks: p.songs.slice(0, 40),
        }));
        const savedAlbums = playlistStore.savedAlbums.slice(0, 24).map((a) => ({
          browseId: a.browse_id || a.id,
          title: a.name,
          artist: a.artist || 'Unknown Artist',
          year: a.year || '',
          thumb: a.cover_thumb || a.songs[0]?.thumb || '',
          trackCount: a.songs.length,
        }));

        const resp = await this.authedFetch('/v1/me/showcase', {
          method: 'PUT',
          body: JSON.stringify({
            pinnedArtists,
            playlists,
            savedAlbums,
            shareProfile: this.shareProfileLocal,
          }),
        });
        if (!resp.ok) return false;
        this.lastShowcaseSyncedAt = Date.now();
        return true;
      } catch (e) {
        console.warn('[SocialStore] syncShowcaseNow error:', e);
        return false;
      } finally {
        this.showcaseSyncPromise = null;
      }
    })();

    return this.showcaseSyncPromise;
  }

  async fetchFriendProfile(sub: string): Promise<FriendProfileData> {
    if (!this.endpointUrl) {
      await this.resolveEndpoint();
    }
    if (!this.endpointUrl) {
      throw new Error('Social server unavailable');
    }
    if (!this.token) {
      const ok = await this.ensureConnected();
      if (!ok || !this.token) {
        throw new Error('Not signed into Vibes Social');
      }
    }
    const resp = await this.authedFetch(`/v1/friends/${encodeURIComponent(sub)}/profile`);
    const payload = (await resp.json().catch(() => ({}))) as FriendProfileData & { error?: string };
    if (!resp.ok) {
      throw new Error(payload?.error || 'Could not load friend profile');
    }
    return payload;
  }

  private lastWidgetJson = '';

  private pushWidgetSnapshot() {
    if (typeof window === 'undefined') return;
    const bridge = (window as any).AndroidMediaNotification;
    if (!bridge || typeof bridge.updateWidgetState !== 'function') return;

    const liveFriend = this.friends.find(
      (f) => !f.presence.ghostMode && f.presence.song && f.presence.isPlaying
    ) ?? this.friends.find((f) => !f.presence.ghostMode && f.presence.song);

    let payload: Record<string, unknown>;
    if (liveFriend && liveFriend.presence.song) {
      payload = {
        label: liveFriend.presence.jamCode ? `${liveFriend.displayName} · JAM` : `${liveFriend.displayName}`,
        title: liveFriend.presence.song.title,
        subtitle: liveFriend.presence.song.artist || 'Listening live on Vibes',
        artUrl: liveFriend.presence.song.thumb || '',
        friendSub: liveFriend.sub,
        friendName: liveFriend.displayName,
        isLive: Boolean(liveFriend.presence.isPlaying || liveFriend.presence.online),
      };
    } else if (player.currentSong) {
      payload = {
        label: jamStore.status === 'connected' ? `JAM · ${jamStore.roomCode}` : 'NOW PLAYING',
        title: player.currentSong.title,
        subtitle: player.currentSong.artist || 'Vibes',
        artUrl: player.currentSong.thumb || '',
        friendSub: '',
        friendName: '',
        isLive: Boolean(player.isPlaying),
      };
    } else {
      payload = {
        label: 'VIBES',
        title: 'Open Vibes',
        subtitle: this.friends.length > 0 ? 'Tap to listen with friends' : 'Invite a friend to see live tracks',
        artUrl: '',
        friendSub: '',
        friendName: '',
        isLive: false,
      };
    }

    const json = JSON.stringify(payload);
    if (json === this.lastWidgetJson) return;
    this.lastWidgetJson = json;
    try {
      bridge.updateWidgetState(json);
    } catch {
      // ignore
    }
  }

  private handleWidgetReaction(emoji: string, friendSub: string, friendName: string) {
    const label = friendName ? `Reacted ${emoji} to ${friendName}` : `Vibing ${emoji}`;
    navigationStore.showToastNotification(label, 1800, 'accent');
    if (friendSub) {
      const target = this.friends.find((f) => f.sub === friendSub);
      if (target) {
        navigationStore.openFriend(target);
      }
    }
  }

  private historySyncPromise: Promise<boolean> | null = null;
  private lastHistorySyncedAt = 0;

  async syncHistoryNow(force = false): Promise<boolean> {
    if (!this.endpointUrl) return false;
    if (!this.token) {
      if (!force) return false;
      const connected = await this.ensureConnected();
      if (!connected || !this.token) return false;
    }
    if (this.historySyncPromise) {
      return this.historySyncPromise;
    }
    if (!force && Date.now() - this.lastHistorySyncedAt < 5_000) {
      return true;
    }

    this.historySyncPromise = (async () => {
      try {
        const snap = tasteProfile.exportSnapshot();
        const resp = await this.authedFetch('/v1/history/sync', {
          method: 'POST',
          body: JSON.stringify({
            history: snap.history,
            dailyUsageDevices: snap.dailyUsageDevices || {},
            playCounts: snap.playCounts,
          }),
        });
        if (!resp.ok) return false;
        const merged = (await resp.json()) as {
          history?: any[];
          dailyUsageDevices?: Record<string, Record<string, number>>;
          playCounts?: Record<string, number>;
        };
        tasteProfile.mergeRemoteHistorySnapshot(merged);
        this.lastHistorySyncedAt = Date.now();
        return true;
      } catch (e) {
        console.warn('[SocialStore] syncHistoryNow error:', e);
        return false;
      } finally {
        this.historySyncPromise = null;
      }
    })();

    return this.historySyncPromise;
  }
}

export const socialStore = new SocialStore();
