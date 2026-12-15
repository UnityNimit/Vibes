import PeerPkg, { type DataConnection } from 'peerjs';
// Handle both ESM named export and CommonJS default wrapper cleanly across webview/desktop
const PeerClass = (PeerPkg as any)?.Peer || (PeerPkg as any)?.default || PeerPkg;
type PeerInstance = InstanceType<typeof PeerClass>;
import { player } from './player.svelte';
import { navigationStore } from './navigationStore.svelte';
import type { Song, PlaybackContext } from './types';

const PEER_PREFIX = 'vibes-jam-';

const ICE_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun2.l.google.com:19302' },
  { urls: 'stun:stun3.l.google.com:19302' },
  { urls: 'stun:stun4.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' },
  { urls: 'stun:stun.services.mozilla.com' },
];

export type JamRole = 'host' | 'guest' | null;
export type JamStatus = 'idle' | 'connecting' | 'connected' | 'error';
export type DevicePlatform = 'android' | 'windows' | 'ios' | 'macos' | 'linux' | 'other';

export interface JamMember {
  peerId: string;
  name: string;
  picture?: string;
  isGuest?: boolean;
  device: DevicePlatform;
  isHost: boolean;
}

interface SyncPlayMsg {
  type: 'PLAY';
  song: Song;
  context?: PlaybackContext;
  position: number;
}

interface SyncPauseMsg {
  type: 'PAUSE';
  position: number;
}

interface SyncSeekMsg {
  type: 'SEEK';
  position: number;
}

interface SyncHeartbeatMsg {
  type: 'HEARTBEAT';
  songId: string;
  isPlaying: boolean;
  position: number;
  queueIndex: number;
}

interface StateRequestMsg {
  type: 'STATE_REQUEST';
}

interface StateResponseMsg {
  type: 'STATE_RESPONSE';
  song: Song | null;
  isPlaying: boolean;
  position: number;
  context: PlaybackContext;
  queue: Song[];
  queueIndex: number;
  allowGuestControls: boolean;
}

interface QueueSyncMsg {
  type: 'QUEUE_SYNC';
  queue: Song[];
  queueIndex: number;
}

interface GuestActionMsg {
  type: 'GUEST_ACTION';
  action: 'play_now' | 'add_queue' | 'toggle' | 'next' | 'prev' | 'seek';
  song?: Song;
  context?: PlaybackContext;
  position?: number;
}

interface PeerInfoMsg {
  type: 'PEER_INFO';
  peerId: string;
  name: string;
  picture?: string;
  isGuest?: boolean;
  device: DevicePlatform;
}

interface MemberListMsg {
  type: 'MEMBER_LIST';
  members: JamMember[];
}

interface PingMsg {
  type: 'PING';
  t: number;
}

interface PongMsg {
  type: 'PONG';
  t: number;
}

export interface JamSignalConfig {
  endpointUrl: string;
  token: string;
  sub: string;
}

interface EdgeRoomPeerMeta {
  sub: string;
  name: string;
  picture: string;
  isGuest: boolean;
  device: DevicePlatform;
  role: 'host' | 'guest';
}

type JamMessage =
  | SyncPlayMsg
  | SyncPauseMsg
  | SyncSeekMsg
  | SyncHeartbeatMsg
  | StateRequestMsg
  | StateResponseMsg
  | QueueSyncMsg
  | GuestActionMsg
  | PeerInfoMsg
  | MemberListMsg
  | PingMsg
  | PongMsg;

function detectDevice(): { device: DevicePlatform; name: string } {
  if (typeof navigator === 'undefined') {
    return { device: 'other', name: 'Guest User' };
  }
  const ua = navigator.userAgent;
  if (/Android/i.test(ua)) {
    return { device: 'android', name: 'Guest User' };
  }
  if (/iPad|iPhone|iPod/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)) {
    return { device: 'ios', name: 'Guest User' };
  }
  if (/Windows/i.test(ua)) {
    return { device: 'windows', name: 'Guest User' };
  }
  if (/Macintosh|Mac OS X/i.test(ua)) {
    return { device: 'macos', name: 'Guest User' };
  }
  if (/Linux/i.test(ua)) {
    return { device: 'linux', name: 'Guest User' };
  }
  return { device: 'other', name: 'Guest User' };
}

class JamStore {
  status = $state<JamStatus>('idle');
  role = $state<JamRole>(null);
  roomCode = $state<string>('');
  peerCount = $state<number>(0);
  errorMessage = $state<string>('');
  isModalOpen = $state<boolean>(false);
  joinCodeDraft = $state<string>('');
  isHostingAction = $state<boolean>(false);
  isJoiningAction = $state<boolean>(false);

  // Collaborative settings
  allowGuestControls = $state<boolean>(true);
  members = $state<JamMember[]>([]);
  localDevice = detectDevice();

  // Metrics
  rttMs = $state<number>(0);
  driftMs = $state<number>(0);

  localIdentityResolver: (() => { name: string; picture: string; isGuest: boolean }) | null = null;
  iceServersResolver: (() => Promise<RTCIceServer[]>) | null = null;
  signalConfigResolver: (() => Promise<JamSignalConfig | null>) | null = null;

  private peer: PeerInstance | null = null;
  private connections: Map<string, DataConnection> = new Map();
  private hostConnection: DataConnection | null = null;
  private guestMeta: Map<string, { name: string; picture?: string; isGuest?: boolean; device: DevicePlatform }> = new Map();
  private signalWs: WebSocket | null = null;
  private signalKeepaliveInterval: ReturnType<typeof setInterval> | null = null;
  private signalSub: string = '';
  private signalHostSub: string = '';
  private signalHadHost: boolean = false;
  private signalPeers: Map<string, EdgeRoomPeerMeta> = new Map();
  private rtcPeers: Map<string, RTCPeerConnection> = new Map();
  private rtcChannels: Map<string, RTCDataChannel> = new Map();
  private rtcIceServers: RTCIceServer[] = ICE_SERVERS;
  private pendingIceCandidates: Map<string, RTCIceCandidateInit[]> = new Map();
  private joinEpoch = 0;
  private signalHostReconnectCount = 0;
  private signalGuestReconnectCount = 0;
  private activeSignalCfg: JamSignalConfig | null = null;
  private networkReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private doCooldownUntil = 0;
  private edgeRelayActive = false;
  private edgeLastEventId = 0;
  private edgeStateUpdatedAt = 0;
  private edgeMembersVersion = 0;
  private edgeLastHeartbeatSentAt = 0;
  private edgePollAbort: AbortController | null = null;
  private lastStateSyncSongId: string | null = null;
  private lastStateSyncAt = 0;
  private heartbeatInterval: ReturnType<typeof setInterval> | null = null;
  private pingInterval: ReturnType<typeof setInterval> | null = null;
  private lastCatchUpSeek = 0;

  private get hasConnectedGuests(): boolean {
    if (this.edgeRelayActive) {
      return this.members.length > 1;
    }
    return this.signalPeers.size > 0 || this.connections.size > 0;
  }

  private get isGuestConnected(): boolean {
    if (this.edgeRelayActive && this.status === 'connected' && this.role === 'guest') {
      return true;
    }
    if (this.hostConnection?.open) return true;
    if (this.signalHostSub && this.rtcChannels.get(this.signalHostSub)?.readyState === 'open') {
      return true;
    }
    return this.signalWs?.readyState === WebSocket.OPEN && Boolean(this.signalHostSub);
  }

  constructor() {
    if (typeof window !== 'undefined') {
      // Hook delegate on player for guest interception and queue synchronization
      player.jamDelegate = {
        isGuest: () => this.role === 'guest' && this.status === 'connected',
        onUserPlay: (song, context) => {
          if (this.allowGuestControls) {
            this.sendGuestAction({ action: 'play_now', song, context });
            return true;
          }
          return false;
        },
        onUserToggle: () => {
          if (this.allowGuestControls) {
            this.sendGuestAction({ action: 'toggle' });
            return true;
          }
          return false;
        },
        onUserNext: () => {
          if (this.allowGuestControls) {
            this.sendGuestAction({ action: 'next' });
            return true;
          }
          return false;
        },
        onUserPrev: () => {
          if (this.allowGuestControls) {
            this.sendGuestAction({ action: 'prev' });
            return true;
          }
          return false;
        },
        onUserSeek: (pos) => {
          if (this.allowGuestControls) {
            this.sendGuestAction({ action: 'seek', position: pos });
            return true;
          }
          return false;
        },
        onUserAddQueue: (song) => {
          this.sendGuestAction({ action: 'add_queue', song });
          return true;
        },
        onHostQueueChanged: () => {
          if (this.role === 'host' && this.hasConnectedGuests) {
            this.broadcastQueue();
          }
        },
      };

      player.onPlaybackChange = (type, payload) => {
        if (this.role === 'host' && this.hasConnectedGuests) {
          if (type === 'play') {
            this.broadcastPlay(payload.song, payload.context, payload.position);
          } else if (type === 'pause') {
            this.broadcastPause(payload.position);
          } else if (type === 'seek') {
            this.broadcastSeek(payload.position);
          }
        }
      };

      player.discordJamInfoProvider = () => {
        if (this.status === 'connected' && this.roomCode) {
          return {
            code: this.roomCode,
            peerCount: this.peerCount || this.members.length || 1,
            jamUrl: this.getShareUrl(this.roomCode),
          };
        }
        return { code: null, peerCount: 0, jamUrl: null };
      };

      const onNetOnline = () => {
        this.scheduleSignalNetworkReconnect();
      };
      window.addEventListener('vibes:network-online', onNetOnline);
      window.addEventListener('online', onNetOnline);

      window.addEventListener('beforeunload', () => {
        this.leaveJam();
      });
    }
  }

  private scheduleSignalNetworkReconnect() {
    if (this.status !== 'connected' || !this.roomCode || !this.activeSignalCfg) return;
    if (this.networkReconnectTimer) clearTimeout(this.networkReconnectTimer);
    const myEpoch = this.joinEpoch;
    this.networkReconnectTimer = setTimeout(async () => {
      this.networkReconnectTimer = null;
      if (myEpoch !== this.joinEpoch || this.status !== 'connected' || !this.roomCode) return;

      const freshCfg = this.signalConfigResolver
        ? await this.signalConfigResolver().catch(() => this.activeSignalCfg)
        : this.activeSignalCfg;
      if (myEpoch !== this.joinEpoch || this.status !== 'connected' || !freshCfg?.endpointUrl || !freshCfg?.token) {
        return;
      }
      this.activeSignalCfg = freshCfg;

      // Refresh TURN/ICE servers too in case cellular/Wi-Fi topology changed
      void this.resolveIceServers().then((servers) => {
        if (myEpoch === this.joinEpoch) {
          this.rtcIceServers = servers;
        }
      });

      if (this.edgeRelayActive) {
        if (this.edgePollAbort) {
          this.edgePollAbort.abort();
          this.edgePollAbort = null;
        }
        void this.runEdgeRoomWaitLoop(freshCfg, this.roomCode, myEpoch, this.role === 'host' ? 'host' : 'guest');
        return;
      }

      // Replace potentially half-open socket bound to the previous interface IP
      if (this.signalWs) {
        const old = this.signalWs;
        this.signalWs = null;
        old.onclose = null;
        old.onerror = null;
        try {
          old.close(1000, 'Network switch');
        } catch {
          // ignore
        }
      }

      if (this.role === 'host') {
        this.signalHostReconnectCount = 0;
        await this.openHostSignalRoom(freshCfg, this.roomCode, myEpoch);
      } else if (this.role === 'guest') {
        this.signalGuestReconnectCount = 0;
        await this.openGuestSignalRoom(freshCfg, this.roomCode, myEpoch, true);
      }
    }, 450);
  }

  open() {
    this.isModalOpen = true;
  }

  close() {
    this.isModalOpen = false;
  }

  toggleModal() {
    this.isModalOpen = !this.isModalOpen;
  }

  toggleGuestControls() {
    this.allowGuestControls = !this.allowGuestControls;
    if (this.role === 'host') {
      this.broadcastState();
      navigationStore.showToastNotification(
        this.allowGuestControls ? 'Guest control on' : 'Host-only control',
        1400,
        this.allowGuestControls ? 'accent' : 'neutral'
      );
    }
  }

  generateRoomCode(): string {
    const chars = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
    let code = '';
    for (let i = 0; i < 5; i++) {
      code += chars.charAt(Math.floor(Math.random() * chars.length));
    }
    return code;
  }

  private getLocalIdentity(): { name: string; picture: string; isGuest: boolean } {
    if (this.localIdentityResolver) {
      return this.localIdentityResolver();
    }
    return { name: 'Guest User', picture: '', isGuest: true };
  }

  private async resolveIceServers(): Promise<RTCIceServer[]> {
    if (this.iceServersResolver) {
      try {
        const extra = await this.iceServersResolver();
        if (Array.isArray(extra) && extra.length > 0) {
          return extra;
        }
      } catch {
        // fallback cleanly to default STUN servers
      }
    }
    return ICE_SERVERS;
  }

  // --- HOST A JAM ---
  async hostJam(attempt = 0): Promise<string> {
    this.leaveJam();
    const myEpoch = this.joinEpoch;
    this.status = 'connecting';
    this.role = 'host';
    this.errorMessage = '';

    const code = this.generateRoomCode();
    this.roomCode = code;

    try {
      // Never block room creation behind ICE/STUN lookup
      void this.resolveIceServers().then((servers) => {
        if (myEpoch === this.joinEpoch) {
          this.rtcIceServers = servers;
        }
      });

      const signalCfg = this.signalConfigResolver
        ? await this.signalConfigResolver().catch(() => null)
        : null;
      if (myEpoch !== this.joinEpoch) return '';

      if (signalCfg?.endpointUrl && signalCfg?.token) {
        if (Date.now() >= this.doCooldownUntil) {
          this.signalHostReconnectCount = 0;
          const wsOk = await this.openHostSignalRoom(signalCfg, code, myEpoch);
          if (myEpoch !== this.joinEpoch) return '';
          if (wsOk) return code;
          this.doCooldownUntil = Date.now() + 180_000;
        }

        const edgeOk = await this.openHostEdgeRoom(signalCfg, code, myEpoch);
        if (myEpoch !== this.joinEpoch) return '';
        if (edgeOk) return code;

        this.status = 'error';
        this.errorMessage = this.errorMessage || 'Could not start Jam';
        return '';
      }

      return await this.hostJamViaPeerJs(code, this.rtcIceServers, attempt, myEpoch);
    } catch (err: any) {
      if (myEpoch === this.joinEpoch) {
        this.status = 'error';
        this.errorMessage = err?.message || 'Failed to start Jam session';
      }
      return '';
    }
  }

  private buildSignalWsUrl(cfg: JamSignalConfig, code: string, role: 'host' | 'guest'): string {
    const me = this.getLocalIdentity();
    const wsBase = cfg.endpointUrl.replace(/^http:/i, 'ws:').replace(/^https:/i, 'wss:');
    const params = new URLSearchParams({
      token: cfg.token,
      name: me.name,
      picture: me.picture,
      guest: me.isGuest ? '1' : '0',
      device: this.localDevice.device,
      role,
    });
    return `${wsBase}/v1/jam/signal/${encodeURIComponent(code)}?${params.toString()}`;
  }

  private buildStateResponseMsg(): StateResponseMsg {
    return {
      type: 'STATE_RESPONSE',
      song: player.currentSong,
      isPlaying: player.isPlaying,
      position: player.currentTime,
      context: player.currentContext,
      queue: player.queue,
      queueIndex: player.queueIndex,
      allowGuestControls: this.allowGuestControls,
    };
  }

  private startSignalKeepalive() {
    if (this.signalKeepaliveInterval) clearInterval(this.signalKeepaliveInterval);
    this.signalKeepaliveInterval = setInterval(() => {
      if (this.signalWs?.readyState === WebSocket.OPEN) {
        try {
          this.signalWs.send(JSON.stringify({ type: 'PING', t: performance.now() }));
        } catch {
          // ignore
        }
      }
    }, 20_000);
  }

  private cleanupRtcPeer(peerSub: string) {
    const dc = this.rtcChannels.get(peerSub);
    if (dc) {
      this.rtcChannels.delete(peerSub);
      try {
        dc.close();
      } catch {
        // ignore
      }
    }
    const pc = this.rtcPeers.get(peerSub);
    if (pc) {
      this.rtcPeers.delete(peerSub);
      try {
        pc.close();
      } catch {
        // ignore
      }
    }
    this.pendingIceCandidates.delete(peerSub);
  }

  private attachDataChannelHandlers(peerSub: string, dc: RTCDataChannel) {
    this.rtcChannels.set(peerSub, dc);
    dc.onmessage = (ev) => {
      if (typeof ev.data !== 'string') return;
      try {
        const msg = JSON.parse(ev.data) as JamMessage;
        if (this.role === 'host') {
          this.handleHostReceivedData(msg, peerSub);
        } else if (this.role === 'guest') {
          this.handleGuestReceivedData(msg);
        }
      } catch {
        // ignore malformed P2P frame
      }
    };
    dc.onclose = () => {
      if (this.rtcChannels.get(peerSub) === dc) {
        this.rtcChannels.delete(peerSub);
      }
    };
    dc.onerror = () => {
      if (this.rtcChannels.get(peerSub) === dc) {
        this.rtcChannels.delete(peerSub);
      }
    };
  }

  private createPeerConnectionFor(peerSub: string, myEpoch: number): RTCPeerConnection | null {
    if (typeof RTCPeerConnection === 'undefined') return null;
    this.cleanupRtcPeer(peerSub);
    try {
      const pc = new RTCPeerConnection({ iceServers: this.rtcIceServers });
      this.rtcPeers.set(peerSub, pc);

      pc.onicecandidate = (ev) => {
        if (myEpoch !== this.joinEpoch || !ev.candidate || this.signalWs?.readyState !== WebSocket.OPEN) {
          return;
        }
        try {
          this.signalWs.send(
            JSON.stringify({
              type: 'SIGNAL_ICE',
              toSub: peerSub,
              candidate: ev.candidate.toJSON ? ev.candidate.toJSON() : ev.candidate,
            })
          );
        } catch {
          // ignore
        }
      };

      pc.onconnectionstatechange = () => {
        if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
          // Keep JamRoomDO WebSocket relay active even when NAT blocks direct P2P
          if (this.rtcPeers.get(peerSub) === pc) {
            this.cleanupRtcPeer(peerSub);
          }
        }
      };

      return pc;
    } catch {
      return null;
    }
  }

  private async flushPendingIce(peerSub: string, pc: RTCPeerConnection) {
    const queued = this.pendingIceCandidates.get(peerSub);
    if (!queued || queued.length === 0) return;
    this.pendingIceCandidates.delete(peerSub);
    for (const candidate of queued) {
      try {
        await pc.addIceCandidate(candidate);
      } catch {
        // ignore stale ICE candidate
      }
    }
  }

  private async initiateRtcOffer(guestSub: string, myEpoch: number) {
    const pc = this.createPeerConnectionFor(guestSub, myEpoch);
    if (!pc) return;
    try {
      const dc = pc.createDataChannel('vibes-jam', { ordered: true });
      this.attachDataChannelHandlers(guestSub, dc);
      const offer = await pc.createOffer();
      if (myEpoch !== this.joinEpoch) return;
      await pc.setLocalDescription(offer);
      if (this.signalWs?.readyState === WebSocket.OPEN && pc.localDescription) {
        this.signalWs.send(
          JSON.stringify({
            type: 'SIGNAL_OFFER',
            toSub: guestSub,
            sdp: pc.localDescription,
          })
        );
      }
    } catch {
      this.cleanupRtcPeer(guestSub);
    }
  }

  private async handleRtcSignalMessage(parsed: Record<string, unknown>, myEpoch: number) {
    const fromSub = typeof parsed.fromSub === 'string' ? parsed.fromSub : '';
    if (!fromSub) return;

    if (parsed.type === 'SIGNAL_OFFER' && parsed.sdp && this.role === 'guest') {
      const pc = this.createPeerConnectionFor(fromSub, myEpoch);
      if (!pc) return;
      pc.ondatachannel = (ev) => {
        this.attachDataChannelHandlers(fromSub, ev.channel);
      };
      try {
        await pc.setRemoteDescription(parsed.sdp as RTCSessionDescriptionInit);
        await this.flushPendingIce(fromSub, pc);
        const answer = await pc.createAnswer();
        if (myEpoch !== this.joinEpoch) return;
        await pc.setLocalDescription(answer);
        if (this.signalWs?.readyState === WebSocket.OPEN && pc.localDescription) {
          this.signalWs.send(
            JSON.stringify({
              type: 'SIGNAL_ANSWER',
              toSub: fromSub,
              sdp: pc.localDescription,
            })
          );
        }
      } catch {
        this.cleanupRtcPeer(fromSub);
      }
    } else if (parsed.type === 'SIGNAL_ANSWER' && parsed.sdp && this.role === 'host') {
      const pc = this.rtcPeers.get(fromSub);
      if (!pc) return;
      try {
        await pc.setRemoteDescription(parsed.sdp as RTCSessionDescriptionInit);
        await this.flushPendingIce(fromSub, pc);
      } catch {
        this.cleanupRtcPeer(fromSub);
      }
    } else if (parsed.type === 'SIGNAL_ICE' && parsed.candidate) {
      const candidate = parsed.candidate as RTCIceCandidateInit;
      const pc = this.rtcPeers.get(fromSub);
      if (pc && pc.remoteDescription) {
        try {
          await pc.addIceCandidate(candidate);
        } catch {
          // ignore invalid ICE
        }
      } else {
        const list = this.pendingIceCandidates.get(fromSub) || [];
        if (list.length < 30) {
          list.push(candidate);
          this.pendingIceCandidates.set(fromSub, list);
        }
      }
    }
  }

  private openHostSignalRoom(cfg: JamSignalConfig, code: string, myEpoch: number): Promise<boolean> {
    this.activeSignalCfg = cfg;
    this.signalSub = cfg.sub;

    return new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        resolve(ok);
      };
      const timeout = setTimeout(() => {
        if (this.signalWs) {
          try {
            this.signalWs.close();
          } catch {
            // ignore
          }
          this.signalWs = null;
        }
        finish(false);
      }, 2400);

      let ws: WebSocket;
      try {
        ws = new WebSocket(this.buildSignalWsUrl(cfg, code, 'host'));
      } catch {
        finish(false);
        return;
      }

      this.signalWs = ws;

      ws.onopen = () => {
        if (myEpoch !== this.joinEpoch || this.signalWs !== ws) {
          ws.close();
          finish(false);
          return;
        }
        this.status = 'connected';
        this.signalHostReconnectCount = 0;
        this.updateHostMemberList();
        this.startHostHeartbeat();
        this.startSignalKeepalive();
        player.scheduleDiscordPresenceSync();
        finish(true);
      };

      ws.onmessage = (ev) => {
        if (typeof ev.data !== 'string' || myEpoch !== this.joinEpoch) return;
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(ev.data) as Record<string, unknown>;
        } catch {
          return;
        }

        if (parsed.type === 'PONG') return;

        if (parsed.type === 'ROOM_PEERS' && Array.isArray(parsed.peers)) {
          this.handleHostRoomPeers(parsed.peers as EdgeRoomPeerMeta[], myEpoch);
          return;
        }

        if (
          parsed.type === 'SIGNAL_OFFER' ||
          parsed.type === 'SIGNAL_ANSWER' ||
          parsed.type === 'SIGNAL_ICE'
        ) {
          void this.handleRtcSignalMessage(parsed, myEpoch);
          return;
        }

        const fromSub = typeof parsed.fromSub === 'string' ? parsed.fromSub : '';
        this.handleHostReceivedData(parsed as unknown as JamMessage, fromSub);
      };

      ws.onclose = () => {
        if (this.signalWs === ws) {
          this.signalWs = null;
        }
        if (myEpoch !== this.joinEpoch) {
          finish(false);
          return;
        }
        if (!settled) {
          finish(false);
          return;
        }
        if (this.status === 'connected' && this.signalHostReconnectCount < 3) {
          this.signalHostReconnectCount += 1;
          setTimeout(() => {
            if (myEpoch === this.joinEpoch && this.status === 'connected' && this.role === 'host') {
              void this.openHostSignalRoom(this.activeSignalCfg || cfg, code, myEpoch);
            }
          }, 1500 * this.signalHostReconnectCount);
        } else if (this.status === 'connected') {
          this.leaveJam();
          navigationStore.showToastNotification('Jam connection lost', 1600, 'neutral');
        }
      };

      ws.onerror = () => {
        if (!settled) {
          finish(false);
        }
      };
    });
  }

  private handleHostRoomPeers(peers: EdgeRoomPeerMeta[], myEpoch: number) {
    const incomingGuests = new Map<string, EdgeRoomPeerMeta>();
    for (const p of peers) {
      if (!p?.sub || p.sub === this.signalSub || p.role !== 'guest') continue;
      incomingGuests.set(p.sub, p);
    }

    for (const prevSub of Array.from(this.signalPeers.keys())) {
      if (!incomingGuests.has(prevSub)) {
        this.signalPeers.delete(prevSub);
        this.guestMeta.delete(prevSub);
        this.cleanupRtcPeer(prevSub);
      }
    }

    const newlyJoined: EdgeRoomPeerMeta[] = [];
    for (const [guestSub, meta] of incomingGuests) {
      if (!this.signalPeers.has(guestSub)) {
        newlyJoined.push(meta);
      }
      this.signalPeers.set(guestSub, meta);
      this.guestMeta.set(guestSub, {
        name: meta.name || 'Guest User',
        picture: meta.picture || '',
        isGuest: meta.isGuest ?? true,
        device: meta.device || 'other',
      });
    }

    this.updateHostMemberList();

    for (const guest of newlyJoined) {
      this.sendToPeer(guest.sub, this.buildStateResponseMsg());
      void this.initiateRtcOffer(guest.sub, myEpoch);
    }
  }

  private async hostJamViaPeerJs(
    code: string,
    iceServers: RTCIceServer[],
    attempt: number,
    myEpoch: number
  ): Promise<string> {
    const fullId = `${PEER_PREFIX}${code.toLowerCase()}`;
    return await new Promise<string>((resolve) => {
      let settled = false;
      const finish = (val: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        resolve(val);
      };
      const timeout = setTimeout(() => {
        if (myEpoch === this.joinEpoch) {
          this.status = 'error';
          this.errorMessage = 'Connection timed out';
        }
        finish('');
      }, 12_000);

      this.peer = new PeerClass(fullId, {
        config: { iceServers },
      });

      this.peer.on('open', () => {
        if (myEpoch !== this.joinEpoch) {
          finish('');
          return;
        }
        this.status = 'connected';
        this.peerCount = 1;
        this.updateHostMemberList();
        this.startHostHeartbeat();
        player.scheduleDiscordPresenceSync();
        finish(code);
      });

      this.peer.on('connection', (conn: any) => {
        this.handleNewGuestConnection(conn);
      });

      this.peer.on('disconnected', () => {
        if (this.peer && !this.peer.destroyed) {
          this.peer.reconnect();
        }
      });

      this.peer.on('error', (err: any) => {
        console.error('[Jam Host Error]', err);
        if (err.type === 'unavailable-id' && attempt < 3 && myEpoch === this.joinEpoch) {
          clearTimeout(timeout);
          if (!settled) {
            settled = true;
            void this.hostJam(attempt + 1).then(resolve);
          }
          return;
        }
        if (myEpoch === this.joinEpoch) {
          this.status = 'error';
          this.errorMessage = err?.message || 'Connection error';
        }
        finish('');
      });
    });
  }

  private handleNewGuestConnection(conn: DataConnection) {
    conn.on('open', () => {
      this.connections.set(conn.peer, conn);
      this.peerCount = this.connections.size + this.signalPeers.size + 1;

      // Send initial full state immediately to newly joined guest
      conn.send(this.buildStateResponseMsg());

      this.updateHostMemberList();
    });

    conn.on('data', (data) => {
      this.handleHostReceivedData(data as JamMessage, conn.peer, conn);
    });

    conn.on('close', () => {
      this.connections.delete(conn.peer);
      this.guestMeta.delete(conn.peer);
      this.peerCount = this.connections.size + this.signalPeers.size + 1;
      this.updateHostMemberList();
    });

    conn.on('error', () => {
      this.connections.delete(conn.peer);
      this.guestMeta.delete(conn.peer);
      this.peerCount = this.connections.size + this.signalPeers.size + 1;
      this.updateHostMemberList();
    });
  }

  private handleHostReceivedData(msg: JamMessage, peerId: string, conn?: DataConnection) {
    if (msg.type === 'PING') {
      this.sendToPeer(peerId, { type: 'PONG', t: msg.t }, conn);
    } else if (msg.type === 'PEER_INFO' && peerId) {
      this.guestMeta.set(peerId, {
        name: msg.name || 'Guest User',
        picture: msg.picture || '',
        isGuest: msg.isGuest ?? true,
        device: msg.device,
      });
      this.updateHostMemberList();
    } else if (msg.type === 'STATE_REQUEST' && peerId) {
      this.sendToPeer(peerId, this.buildStateResponseMsg(), conn);
    } else if (msg.type === 'GUEST_ACTION') {
      this.handleHostGuestAction(msg);
    }
  }

  private handleHostGuestAction(msg: GuestActionMsg) {
    if (!this.allowGuestControls && msg.action !== 'add_queue') return;

    if (msg.action === 'play_now' && msg.song) {
      player.play(msg.song, msg.context);
    } else if (msg.action === 'add_queue' && msg.song) {
      player.addToQueue(msg.song);
      this.broadcastQueue();
    } else if (msg.action === 'toggle') {
      player.togglePlay();
    } else if (msg.action === 'next') {
      player.next();
    } else if (msg.action === 'prev') {
      player.prev();
    } else if (msg.action === 'seek' && msg.position !== undefined) {
      player.seek(msg.position);
    }
  }

  private updateHostMemberList() {
    const me = this.getLocalIdentity();
    const list: JamMember[] = [
      {
        peerId: this.signalSub || this.peer?.id || 'host',
        name: me.name,
        picture: me.picture,
        isGuest: me.isGuest,
        device: this.localDevice.device,
        isHost: true,
      },
    ];

    const seen = new Set<string>([list[0].peerId]);

    for (const [peerSub, edgeMeta] of this.signalPeers) {
      seen.add(peerSub);
      const meta = this.guestMeta.get(peerSub);
      list.push({
        peerId: peerSub,
        name: meta?.name || edgeMeta.name || 'Guest User',
        picture: meta?.picture || edgeMeta.picture || '',
        isGuest: meta?.isGuest ?? edgeMeta.isGuest ?? true,
        device: meta?.device || edgeMeta.device || 'other',
        isHost: false,
      });
    }

    for (const [peerId] of this.connections) {
      if (seen.has(peerId)) continue;
      const meta = this.guestMeta.get(peerId);
      list.push({
        peerId,
        name: meta ? meta.name : 'Guest User',
        picture: meta?.picture || '',
        isGuest: meta?.isGuest ?? true,
        device: meta ? meta.device : 'other',
        isHost: false,
      });
    }

    this.members = list;
    this.peerCount = list.length;
    player.scheduleDiscordPresenceSync();
    this.broadcast({
      type: 'MEMBER_LIST',
      members: list,
    });
  }

  // --- JOIN A JAM ---
  async joinJam(code: string): Promise<boolean> {
    const cleanCode = code.trim().toUpperCase();
    if (!cleanCode) return false;

    this.leaveJam();
    const myEpoch = this.joinEpoch;
    this.status = 'connecting';
    this.role = 'guest';
    this.roomCode = cleanCode;
    this.errorMessage = '';

    try {
      void this.resolveIceServers().then((servers) => {
        if (myEpoch === this.joinEpoch) {
          this.rtcIceServers = servers;
        }
      });

      const signalCfg = this.signalConfigResolver
        ? await this.signalConfigResolver().catch(() => null)
        : null;
      if (myEpoch !== this.joinEpoch) return false;

      if (signalCfg?.endpointUrl && signalCfg?.token) {
        if (Date.now() >= this.doCooldownUntil) {
          this.signalGuestReconnectCount = 0;
          const outcome = await this.openGuestSignalRoom(signalCfg, cleanCode, myEpoch);
          if (myEpoch !== this.joinEpoch) return false;
          if (outcome === 'connected') return true;
          if (outcome === 'transport_unavailable') {
            this.doCooldownUntil = Date.now() + 180_000;
          }
        }

        // Fast NAT-proof Edge D1 Relay fallback (<150ms, works even when DO quota exhausted)
        const edgeOutcome = await this.openGuestEdgeRoom(signalCfg, cleanCode, myEpoch);
        if (myEpoch !== this.joinEpoch) return false;
        return edgeOutcome;
      }

      return await this.joinJamViaPeerJs(cleanCode, this.rtcIceServers, myEpoch);
    } catch (err: any) {
      if (myEpoch === this.joinEpoch) {
        this.status = 'error';
        this.errorMessage = err?.message || 'Failed to join Jam';
      }
      return false;
    }
  }

  private async openHostEdgeRoom(cfg: JamSignalConfig, code: string, myEpoch: number): Promise<boolean> {
    this.activeSignalCfg = cfg;
    this.signalSub = cfg.sub;
    const me = this.getLocalIdentity();

    try {
      const resp = await fetch(`${cfg.endpointUrl}/v1/jam/rooms`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${cfg.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          roomCode: code,
          state: this.buildStateResponseMsg(),
          member: {
            name: me.name,
            picture: me.picture,
            isGuest: me.isGuest,
            device: this.localDevice.device,
          },
        }),
      });
      if (myEpoch !== this.joinEpoch) return false;
      if (!resp.ok) return false;

      const data = (await resp.json()) as {
        ok?: boolean;
        hostSub?: string;
        members?: JamMember[];
        membersVersion?: number;
        lastEventId?: number;
        stateUpdatedAt?: number;
      };
      if (!data.ok || myEpoch !== this.joinEpoch) return false;

      this.edgeRelayActive = true;
      this.status = 'connected';
      this.edgeLastEventId = data.lastEventId ?? 0;
      this.edgeStateUpdatedAt = data.stateUpdatedAt ?? Date.now();
      this.edgeMembersVersion = data.membersVersion ?? 1;
      this.edgeLastHeartbeatSentAt = Date.now();
      if (Array.isArray(data.members) && data.members.length > 0) {
        this.members = data.members;
        this.peerCount = data.members.length;
      } else {
        this.updateHostMemberList();
      }

      this.startHostHeartbeat();
      void this.runEdgeRoomWaitLoop(cfg, code, myEpoch, 'host');
      player.scheduleDiscordPresenceSync();
      return true;
    } catch {
      return false;
    }
  }

  private async openGuestEdgeRoom(cfg: JamSignalConfig, cleanCode: string, myEpoch: number): Promise<boolean> {
    this.activeSignalCfg = cfg;
    this.signalSub = cfg.sub;
    const me = this.getLocalIdentity();

    try {
      const tReq = performance.now();
      const resp = await fetch(`${cfg.endpointUrl}/v1/jam/rooms/${encodeURIComponent(cleanCode)}/join`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${cfg.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          member: {
            name: me.name,
            picture: me.picture,
            isGuest: me.isGuest,
            device: this.localDevice.device,
          },
        }),
      });
      if (myEpoch !== this.joinEpoch) return false;

      if (resp.status === 404) {
        this.status = 'error';
        this.errorMessage = 'Room not found';
        return false;
      }
      if (!resp.ok) {
        this.status = 'error';
        this.errorMessage = 'Could not connect to Jam room';
        return false;
      }

      const data = (await resp.json()) as {
        ok?: boolean;
        hostSub?: string;
        state?: StateResponseMsg | null;
        stateUpdatedAt?: number;
        members?: JamMember[];
        membersVersion?: number;
        lastEventId?: number;
      };
      if (!data.ok || myEpoch !== this.joinEpoch) return false;

      this.rttMs = Math.max(1, Math.round(performance.now() - tReq));
      this.edgeRelayActive = true;
      this.status = 'connected';
      this.signalHostSub = data.hostSub || '';
      this.edgeLastEventId = data.lastEventId ?? 0;
      this.edgeStateUpdatedAt = data.stateUpdatedAt ?? 0;
      this.edgeMembersVersion = data.membersVersion ?? 1;
      if (Array.isArray(data.members) && data.members.length > 0) {
        this.members = data.members;
        this.peerCount = data.members.length;
      }
      player.scheduleDiscordPresenceSync();

      if (data.state && data.state.song) {
        const ageSec =
          data.state.isPlaying && data.stateUpdatedAt
            ? Math.max(0, Math.min(8, (Date.now() - data.stateUpdatedAt) / 1000))
            : 0;
        this.executeStateResponse({
          ...data.state,
          position: (data.state.position || 0) + ageSec,
        });
      }

      this.startPingInterval();
      void this.runEdgeRoomWaitLoop(cfg, cleanCode, myEpoch, 'guest');
      return true;
    } catch {
      if (myEpoch === this.joinEpoch) {
        this.status = 'error';
        this.errorMessage = 'Connection timed out';
      }
      return false;
    }
  }

  private async runEdgeRoomWaitLoop(
    cfg: JamSignalConfig,
    code: string,
    myEpoch: number,
    role: 'host' | 'guest'
  ) {
    let errorStreak = 0;
    while (
      this.edgeRelayActive &&
      myEpoch === this.joinEpoch &&
      this.status === 'connected' &&
      this.roomCode === code
    ) {
      if (this.edgePollAbort) {
        this.edgePollAbort.abort();
      }
      const controller = new AbortController();
      this.edgePollAbort = controller;

      try {
        const tReq = performance.now();
        const url =
          `${cfg.endpointUrl}/v1/jam/rooms/${encodeURIComponent(code)}/wait` +
          `?after=${this.edgeLastEventId}&stateTs=${this.edgeStateUpdatedAt}&mv=${this.edgeMembersVersion}&role=${role}`;
        const resp = await fetch(url, {
          headers: { Authorization: `Bearer ${cfg.token}` },
          signal: controller.signal,
        });

        if (myEpoch !== this.joinEpoch || !this.edgeRelayActive || this.status !== 'connected') {
          return;
        }

        if (resp.status === 401 || resp.status === 404) {
          this.leaveJam();
          navigationStore.showToastNotification(
            role === 'guest' ? 'Host ended the Jam' : 'Jam room expired',
            1600,
            'neutral'
          );
          return;
        }
        if (!resp.ok) {
          errorStreak += 1;
          await new Promise((r) => setTimeout(r, Math.min(4000, 500 * errorStreak)));
          continue;
        }

        errorStreak = 0;
        this.rttMs = Math.max(1, Math.round(performance.now() - tReq));
        const data = (await resp.json()) as {
          ended?: boolean;
          events?: Array<Record<string, unknown>>;
          lastEventId?: number;
          state?: StateResponseMsg | null;
          stateUpdatedAt?: number;
          membersVersion?: number;
          members?: JamMember[];
        };

        if (myEpoch !== this.joinEpoch || !this.edgeRelayActive || this.status !== 'connected') {
          return;
        }

        if (data.ended) {
          this.leaveJam();
          navigationStore.showToastNotification(
            role === 'guest' ? 'Host ended the Jam' : 'Jam session ended',
            1600,
            'neutral'
          );
          return;
        }

        if (typeof data.lastEventId === 'number' && data.lastEventId > this.edgeLastEventId) {
          this.edgeLastEventId = data.lastEventId;
        }
        if (typeof data.membersVersion === 'number') {
          this.edgeMembersVersion = data.membersVersion;
        }
        if (Array.isArray(data.members) && data.members.length > 0) {
          this.members = data.members;
          this.peerCount = data.members.length;
          player.scheduleDiscordPresenceSync();
        }

        let appliedPlaybackEvent = false;
        if (Array.isArray(data.events) && data.events.length > 0) {
          for (const ev of data.events) {
            const fromSub = typeof ev.fromSub === 'string' ? ev.fromSub : '';
            if (role === 'host') {
              this.handleHostReceivedData(ev as unknown as JamMessage, fromSub);
            } else {
              if (ev.type === 'PLAY' || ev.type === 'PAUSE' || ev.type === 'SEEK' || ev.type === 'STATE_RESPONSE') {
                appliedPlaybackEvent = true;
              }
              this.handleGuestReceivedData(ev as unknown as JamMessage);
            }
          }
        }

        if (typeof data.stateUpdatedAt === 'number' && data.stateUpdatedAt > this.edgeStateUpdatedAt) {
          this.edgeStateUpdatedAt = data.stateUpdatedAt;
          if (role === 'guest' && data.state && !appliedPlaybackEvent && data.state.song) {
            const ageSec =
              data.state.isPlaying && data.stateUpdatedAt
                ? Math.max(0, Math.min(8, (Date.now() - data.stateUpdatedAt) / 1000))
                : 0;
            this.executeHeartbeatSync({
              type: 'HEARTBEAT',
              songId: data.state.song.id,
              position: (data.state.position || 0) + ageSec,
              isPlaying: data.state.isPlaying,
              queueIndex: data.state.queueIndex,
            });
          }
        }
      } catch (err: any) {
        if (err?.name === 'AbortError' || myEpoch !== this.joinEpoch || !this.edgeRelayActive) {
          return;
        }
        errorStreak += 1;
        await new Promise((r) => setTimeout(r, Math.min(4000, 600 * errorStreak)));
      }
    }
  }

  private async postEdgeRoomPayload(payload: {
    msg?: JamMessage;
    state?: StateResponseMsg;
    toSub?: string;
    keepalive?: boolean;
  }) {
    const cfg = this.activeSignalCfg;
    const code = this.roomCode;
    if (!this.edgeRelayActive || !cfg?.endpointUrl || !cfg?.token || !code) return;
    try {
      const resp = await fetch(`${cfg.endpointUrl}/v1/jam/rooms/${encodeURIComponent(code)}/msg`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${cfg.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
      });
      if (resp.ok) {
        const data = (await resp.json().catch(() => ({}))) as { stateUpdatedAt?: number };
        if (typeof data.stateUpdatedAt === 'number' && data.stateUpdatedAt > this.edgeStateUpdatedAt) {
          this.edgeStateUpdatedAt = data.stateUpdatedAt;
        }
      }
    } catch {
      // keep playing seamlessly; next sync recovers cleanly
    }
  }

  private openGuestSignalRoom(
    cfg: JamSignalConfig,
    cleanCode: string,
    myEpoch: number,
    isReconnect = false
  ): Promise<'connected' | 'not_found' | 'transport_unavailable'> {
    this.activeSignalCfg = cfg;
    this.signalSub = cfg.sub;
    this.signalHostSub = '';
    this.signalHadHost = false;

    return new Promise((resolve) => {
      let settled = false;
      let opened = false;
      let hostWaitTimer: ReturnType<typeof setTimeout> | null = null;

      const finish = (outcome: 'connected' | 'not_found' | 'transport_unavailable') => {
        if (settled) return;
        settled = true;
        clearTimeout(connectTimeout);
        if (hostWaitTimer) {
          clearTimeout(hostWaitTimer);
          hostWaitTimer = null;
        }
        resolve(outcome);
      };

      const connectTimeout = setTimeout(() => {
        if (this.signalWs) {
          try {
            this.signalWs.close();
          } catch {
            // ignore
          }
          this.signalWs = null;
        }
        if (myEpoch === this.joinEpoch && !isReconnect) {
          this.status = 'error';
          this.errorMessage = opened ? 'Room not found' : 'Connection timed out';
        }
        finish(opened ? 'not_found' : 'transport_unavailable');
      }, 2400);

      let ws: WebSocket;
      try {
        ws = new WebSocket(this.buildSignalWsUrl(cfg, cleanCode, 'guest'));
      } catch {
        finish('transport_unavailable');
        return;
      }
      this.signalWs = ws;

      ws.onopen = () => {
        if (myEpoch !== this.joinEpoch || this.signalWs !== ws) {
          ws.close();
          finish('transport_unavailable');
          return;
        }
        opened = true;
        this.signalGuestReconnectCount = 0;
        this.startSignalKeepalive();
        // Wait cleanly for Host peer in ROOM_PEERS before reporting room not found
        hostWaitTimer = setTimeout(() => {
          if (!settled && myEpoch === this.joinEpoch) {
            if (this.signalWs === ws) {
              this.signalWs = null;
            }
            try {
              ws.close();
            } catch {
              // ignore
            }
            if (!isReconnect) {
              this.status = 'error';
              this.errorMessage = 'Room not found';
            } else if (this.status === 'connected') {
              this.leaveJam();
              navigationStore.showToastNotification('Host ended the Jam', 1600, 'neutral');
            }
            finish('not_found');
          }
        }, 1800);
      };

      ws.onmessage = (ev) => {
        if (typeof ev.data !== 'string' || myEpoch !== this.joinEpoch) return;
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(ev.data) as Record<string, unknown>;
        } catch {
          return;
        }

        if (parsed.type === 'PONG') {
          if (typeof parsed.t === 'number') {
            this.rttMs = Math.max(1, Math.round(performance.now() - parsed.t));
          }
          return;
        }

        if (parsed.type === 'ROOM_PEERS' && Array.isArray(parsed.peers)) {
          const peers = parsed.peers as EdgeRoomPeerMeta[];
          const hostPeer = peers.find((p) => p?.role === 'host');

          if (hostPeer) {
            this.signalHostSub = hostPeer.sub;
            this.signalHadHost = true;

            if (!settled) {
              this.status = 'connected';
              this.peerCount = Math.max(2, peers.length);
              if (this.members.length === 0) {
                this.members = peers.map((p) => ({
                  peerId: p.sub,
                  name: p.name || 'Vibes Listener',
                  picture: p.picture || '',
                  isGuest: p.isGuest,
                  device: p.device || 'other',
                  isHost: p.role === 'host',
                }));
              }
              this.startPingInterval();
              player.scheduleDiscordPresenceSync();
              // Ask host in case proactive push was missed, while deduping response cleanly
              setTimeout(() => {
                if (myEpoch === this.joinEpoch && this.status === 'connected' && (isReconnect || !this.lastStateSyncSongId)) {
                  this.requestHostState();
                }
              }, 350);
              finish('connected');
            }
          } else if (settled && this.signalHadHost && this.status === 'connected') {
            this.leaveJam();
            navigationStore.showToastNotification('Host ended the Jam', 1600, 'neutral');
          }
          return;
        }

        if (
          parsed.type === 'SIGNAL_OFFER' ||
          parsed.type === 'SIGNAL_ANSWER' ||
          parsed.type === 'SIGNAL_ICE'
        ) {
          void this.handleRtcSignalMessage(parsed, myEpoch);
          return;
        }

        this.handleGuestReceivedData(parsed as unknown as JamMessage);
      };

      ws.onclose = () => {
        if (this.signalWs === ws) {
          this.signalWs = null;
        }
        if (myEpoch !== this.joinEpoch) {
          finish('transport_unavailable');
          return;
        }
        if (!settled) {
          if (opened) {
            if (!isReconnect) {
              this.status = 'error';
              this.errorMessage = 'Could not connect to Jam room';
            }
            finish('not_found');
          } else {
            finish('transport_unavailable');
          }
          if (isReconnect && this.status === 'connected') {
            if (this.signalGuestReconnectCount < 3) {
              this.signalGuestReconnectCount += 1;
              setTimeout(() => {
                if (myEpoch === this.joinEpoch && this.status === 'connected' && this.role === 'guest') {
                  void this.openGuestSignalRoom(this.activeSignalCfg || cfg, cleanCode, myEpoch, true);
                }
              }, 1500 * this.signalGuestReconnectCount);
            } else {
              this.leaveJam();
              navigationStore.showToastNotification('Disconnected from Jam', 1600, 'neutral');
            }
          }
          return;
        }
        if (this.status === 'connected') {
          if (this.signalGuestReconnectCount < 3) {
            this.signalGuestReconnectCount += 1;
            setTimeout(() => {
              if (myEpoch === this.joinEpoch && this.status === 'connected' && this.role === 'guest') {
                void this.openGuestSignalRoom(this.activeSignalCfg || cfg, cleanCode, myEpoch, true);
              }
            }, 1500 * this.signalGuestReconnectCount);
          } else {
            this.leaveJam();
            navigationStore.showToastNotification('Disconnected from Jam', 1600, 'neutral');
          }
        }
      };

      ws.onerror = () => {
        if (!settled && !opened) {
          finish('transport_unavailable');
        }
      };
    });
  }

  private async joinJamViaPeerJs(
    cleanCode: string,
    iceServers: RTCIceServer[],
    myEpoch: number
  ): Promise<boolean> {
    const hostFullId = `${PEER_PREFIX}${cleanCode.toLowerCase()}`;
    this.peer = new PeerClass({
      config: { iceServers },
    });

    return new Promise<boolean>((resolve) => {
      if (!this.peer) return resolve(false);
      let settled = false;
      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        resolve(ok);
      };
      const timeout = setTimeout(() => {
        if (myEpoch === this.joinEpoch) {
          this.status = 'error';
          this.errorMessage = 'Connection timed out';
        }
        finish(false);
      }, 14_000);

      this.peer.on('open', () => {
        if (!this.peer || myEpoch !== this.joinEpoch) return finish(false);

        const conn = this.peer.connect(hostFullId, { reliable: true });
        this.hostConnection = conn;

        conn.on('open', () => {
          if (myEpoch !== this.joinEpoch) return finish(false);
          this.status = 'connected';
          this.peerCount = 2;
          player.scheduleDiscordPresenceSync();

          // Send Google / Guest identity info to Host
          const me = this.getLocalIdentity();
          conn.send({
            type: 'PEER_INFO',
            peerId: this.peer?.id || '',
            name: me.name,
            picture: me.picture,
            isGuest: me.isGuest,
            device: this.localDevice.device,
          });

          // Request immediate state from Host
          conn.send({
            type: 'STATE_REQUEST',
          });

          this.startPingInterval();
          finish(true);
        });

        conn.on('data', (data: any) => {
          this.handleGuestReceivedData(data as JamMessage);
        });

        conn.on('close', () => {
          if (myEpoch !== this.joinEpoch) return;
          if (!settled) {
            this.status = 'error';
            this.errorMessage = 'Room not found';
            finish(false);
          } else {
            this.leaveJam();
          }
        });

        conn.on('error', (err: any) => {
          console.error('[Guest Connection Error]', err);
          if (myEpoch === this.joinEpoch) {
            this.status = 'error';
            this.errorMessage = 'Failed to connect to host room';
          }
          finish(false);
        });
      });

      this.peer.on('disconnected', () => {
        if (this.peer && !this.peer.destroyed) {
          this.peer.reconnect();
        }
      });

      this.peer.on('error', (err: any) => {
        console.error('[Peer Error]', err);
        if (myEpoch === this.joinEpoch) {
          this.status = 'error';
          this.errorMessage = 'Room not found or network unavailable';
        }
        finish(false);
      });
    });
  }

  private startPingInterval() {
    if (this.pingInterval) clearInterval(this.pingInterval);
    this.pingInterval = setInterval(() => {
      if (this.role !== 'guest') return;
      if (this.edgeRelayActive) {
        // Refresh guest member lease every ~16s so host always sees us active
        if (Date.now() - this.edgeLastHeartbeatSentAt >= 15_000) {
          this.edgeLastHeartbeatSentAt = Date.now();
          void this.postEdgeRoomPayload({ keepalive: true });
        }
        return;
      }
      if (this.hostConnection?.open) {
        this.hostConnection.send({
          type: 'PING',
          t: performance.now(),
        });
        return;
      }
      const dc = this.signalHostSub ? this.rtcChannels.get(this.signalHostSub) : undefined;
      if (dc?.readyState === 'open') {
        try {
          dc.send(JSON.stringify({ type: 'PING', t: performance.now() }));
          return;
        } catch {
          // fallback to signalWs
        }
      }
      if (this.signalWs?.readyState === WebSocket.OPEN) {
        try {
          this.signalWs.send(JSON.stringify({ type: 'PING', t: performance.now() }));
        } catch {
          // ignore
        }
      }
    }, 8000);
  }

  // --- GUEST MESSAGE DISPATCHER ---
  private handleGuestReceivedData(msg: JamMessage) {
    if (msg.type === 'PONG') {
      this.rttMs = Math.max(1, Math.round(performance.now() - msg.t));
      return;
    }

    if (msg.type === 'PLAY') {
      this.executePlay(msg);
    } else if (msg.type === 'PAUSE') {
      this.executePause(msg);
    } else if (msg.type === 'SEEK') {
      this.executeSeek(msg);
    } else if (msg.type === 'HEARTBEAT') {
      this.executeHeartbeatSync(msg);
    } else if (msg.type === 'STATE_RESPONSE') {
      this.executeStateResponse(msg);
    } else if (msg.type === 'QUEUE_SYNC') {
      player.setQueueFromSync(msg.queue, msg.queueIndex);
    } else if (msg.type === 'MEMBER_LIST') {
      this.members = msg.members;
      this.peerCount = msg.members.length;
      player.scheduleDiscordPresenceSync();
    }
  }

  private executeStateResponse(msg: StateResponseMsg) {
    this.allowGuestControls = msg.allowGuestControls;
    if (msg.queue && msg.queue.length > 0) {
      player.setQueueFromSync(msg.queue, msg.queueIndex);
    }
    if (msg.song) {
      const now = Date.now();
      this.lastStateSyncSongId = msg.song.id;
      const recentlyStartedSame =
        player.currentSong?.id === msg.song.id &&
        (player.isLoading || (now - this.lastStateSyncAt < 2500 && Math.abs(player.currentTime - msg.position) < 4));
      this.lastStateSyncAt = now;
      if (recentlyStartedSame) {
        if (msg.isPlaying && !player.isPlaying) {
          player.resume(true);
        } else if (!msg.isPlaying && player.isPlaying) {
          player.pause(true);
        }
        return;
      }
      player.play(
        msg.song,
        msg.context,
        msg.queueIndex,
        true,
        msg.position,
        msg.isPlaying
      );
    }
  }

  private executePlay(msg: SyncPlayMsg) {
    // If we're already on this exact song, ensure play state without re-fetching stream
    if (player.currentSong?.id === msg.song.id && player.audio?.src) {
      if (Math.abs(player.currentTime - msg.position) > 4) {
        player.audio.currentTime = msg.position;
        player.currentTime = msg.position;
      }
      player.resume(true);
      return;
    }

    // New song - start playback cleanly from host position
    player.play(msg.song, msg.context, undefined, true, msg.position, true);
  }

  private executePause(msg: SyncPauseMsg) {
    player.pause(true);
    if (Math.abs(player.currentTime - msg.position) > 4 && player.audio) {
      player.audio.currentTime = msg.position;
      player.currentTime = msg.position;
    }
  }

  private executeSeek(msg: SyncSeekMsg) {
    player.seek(msg.position, true);
  }

  private executeHeartbeatSync(msg: SyncHeartbeatMsg) {
    // 1. Song identity verification
    if (msg.songId && player.currentSong?.id !== msg.songId) {
      const matchingSong = player.queue.find((s) => s.id === msg.songId);
      if (matchingSong) {
        const idx = player.queue.indexOf(matchingSong);
        player.play(matchingSong, undefined, idx, true, msg.position, msg.isPlaying);
      } else {
        this.requestHostState();
      }
      return;
    }

    if (!player.audio || player.isLoading) return;

    // 2. Strict Play/Pause matching (Host and Guest must always match!)
    if (msg.isPlaying && !player.isPlaying) {
      player.resume(true);
    } else if (!msg.isPlaying && player.isPlaying) {
      player.pause(true);
      return;
    }

    if (!player.isPlaying) return;

    // 3. Strictly maintain 1.0x playback rate (no audio resampling glitches or pitch wobbles)
    if (player.audio.playbackRate !== 1.0) {
      player.audio.playbackRate = 1.0;
    }

    // 4. Remote smooth playback - zero stuttering!
    // Never seek or disrupt the audio buffer for minor timing differences.
    const diff = player.currentTime - msg.position;
    this.driftMs = Math.round(diff * 1000);

    // Only catch up if there was a severe gap (> 5 seconds) from e.g. network stall or call,
    // with a minimum 10-second cooldown so it never stutters in a loop.
    const now = Date.now();
    if (Math.abs(diff) >= 5 && now - this.lastCatchUpSeek > 10000) {
      this.lastCatchUpSeek = now;
      player.audio.currentTime = msg.position;
      player.currentTime = msg.position;
    }
  }

  requestHostState() {
    if (this.role !== 'guest' || !this.isGuestConnected) return;
    this.sendToHost({ type: 'STATE_REQUEST' });
  }

  sendGuestAction(action: Omit<GuestActionMsg, 'type'>) {
    if (this.role !== 'guest' || !this.isGuestConnected) return;
    this.sendToHost({ type: 'GUEST_ACTION', ...action });
  }

  // --- HOST BROADCASTING ---
  private startHostHeartbeat() {
    if (this.heartbeatInterval) clearInterval(this.heartbeatInterval);
    this.heartbeatInterval = setInterval(() => {
      if (this.role !== 'host') return;
      if (this.edgeRelayActive) {
        const now = Date.now();
        const intervalMs = this.hasConnectedGuests && player.currentSong && player.isPlaying ? 6000 : 14000;
        if (now - this.edgeLastHeartbeatSentAt >= intervalMs) {
          this.edgeLastHeartbeatSentAt = now;
          void this.postEdgeRoomPayload({
            state: this.buildStateResponseMsg(),
            keepalive: true,
          });
        }
        return;
      }
      if (!this.hasConnectedGuests || !player.currentSong) return;

      const msg: SyncHeartbeatMsg = {
        type: 'HEARTBEAT',
        songId: player.currentSong.id,
        position: player.currentTime,
        isPlaying: player.isPlaying,
        queueIndex: player.queueIndex,
      };
      this.broadcast(msg);
    }, 2500);
  }

  broadcastPlay(song: Song, context?: PlaybackContext, position = 0) {
    if (this.role !== 'host' || !this.hasConnectedGuests) return;
    const msg: SyncPlayMsg = {
      type: 'PLAY',
      song,
      context,
      position,
    };
    this.broadcast(msg);
  }

  broadcastPause(position: number) {
    if (this.role !== 'host' || !this.hasConnectedGuests) return;
    const msg: SyncPauseMsg = {
      type: 'PAUSE',
      position,
    };
    this.broadcast(msg);
  }

  broadcastSeek(position: number) {
    if (this.role !== 'host' || !this.hasConnectedGuests) return;
    const msg: SyncSeekMsg = {
      type: 'SEEK',
      position,
    };
    this.broadcast(msg);
  }

  broadcastQueue() {
    if (this.role !== 'host' || !this.hasConnectedGuests) return;
    const msg: QueueSyncMsg = {
      type: 'QUEUE_SYNC',
      queue: player.queue,
      queueIndex: player.queueIndex,
    };
    this.broadcast(msg);
  }

  private broadcastState() {
    if (this.role !== 'host' || !this.hasConnectedGuests) return;
    this.broadcast(this.buildStateResponseMsg());
  }

  private sendToHost(msg: JamMessage) {
    if (this.edgeRelayActive) {
      void this.postEdgeRoomPayload({ msg, toSub: this.signalHostSub || undefined });
      return;
    }
    if (this.hostConnection?.open) {
      this.hostConnection.send(msg);
      return;
    }
    const dc = this.signalHostSub ? this.rtcChannels.get(this.signalHostSub) : undefined;
    if (dc?.readyState === 'open') {
      try {
        dc.send(JSON.stringify(msg));
        return;
      } catch {
        // fallback to signalWs
      }
    }
    if (this.signalWs?.readyState === WebSocket.OPEN) {
      try {
        const frame = this.signalHostSub ? { ...msg, toSub: this.signalHostSub } : msg;
        this.signalWs.send(JSON.stringify(frame));
      } catch {
        // ignore
      }
    }
  }

  private sendToPeer(peerId: string, msg: JamMessage, conn?: DataConnection) {
    if (this.edgeRelayActive) {
      if (msg.type === 'MEMBER_LIST') return;
      void this.postEdgeRoomPayload({
        msg,
        toSub: peerId,
        state: msg.type === 'STATE_RESPONSE' ? (msg as StateResponseMsg) : undefined,
      });
      return;
    }
    const directConn = conn || this.connections.get(peerId);
    if (directConn?.open) {
      directConn.send(msg);
      return;
    }
    const dc = this.rtcChannels.get(peerId);
    if (dc?.readyState === 'open') {
      try {
        dc.send(JSON.stringify(msg));
        return;
      } catch {
        // fallback to signalWs
      }
    }
    if (this.signalWs?.readyState === WebSocket.OPEN) {
      try {
        this.signalWs.send(JSON.stringify({ ...msg, toSub: peerId }));
      } catch {
        // ignore
      }
    }
  }

  private broadcast(msg: JamMessage) {
    if (this.edgeRelayActive) {
      if (msg.type === 'MEMBER_LIST') return;
      const now = Date.now();
      this.edgeLastHeartbeatSentAt = now;
      void this.postEdgeRoomPayload({
        msg: msg.type === 'HEARTBEAT' ? undefined : msg,
        state: this.buildStateResponseMsg(),
      });
      return;
    }

    for (const [_, conn] of this.connections) {
      if (conn.open) {
        conn.send(msg);
      }
    }

    if (this.signalPeers.size === 0) return;

    let payloadCache: string | null = null;
    const serialized = () => {
      if (payloadCache === null) payloadCache = JSON.stringify(msg);
      return payloadCache;
    };

    const relaySubs: string[] = [];
    for (const peerSub of this.signalPeers.keys()) {
      const dc = this.rtcChannels.get(peerSub);
      if (dc?.readyState === 'open') {
        try {
          dc.send(serialized());
          continue;
        } catch {
          // fallback to relay
        }
      }
      relaySubs.push(peerSub);
    }

    if (relaySubs.length === 0 || this.signalWs?.readyState !== WebSocket.OPEN) return;

    // Broadcast once over signalWs if every guest uses the relay, else target only non-P2P peers
    if (relaySubs.length === this.signalPeers.size) {
      try {
        this.signalWs.send(serialized());
      } catch {
        // ignore
      }
    } else {
      for (const peerSub of relaySubs) {
        try {
          this.signalWs.send(JSON.stringify({ ...msg, toSub: peerSub }));
        } catch {
          // ignore
        }
      }
    }
  }

  // --- LEAVE / DISCONNECT ---
  leaveJam() {
    const prevEdgeCode = this.edgeRelayActive ? this.roomCode : '';
    const prevCfg = this.activeSignalCfg;

    this.joinEpoch += 1;
    this.edgeRelayActive = false;

    if (this.edgePollAbort) {
      this.edgePollAbort.abort();
      this.edgePollAbort = null;
    }
    if (prevEdgeCode && prevCfg?.endpointUrl && prevCfg?.token) {
      void fetch(`${prevCfg.endpointUrl}/v1/jam/rooms/${encodeURIComponent(prevEdgeCode)}/leave`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${prevCfg.token}` },
        keepalive: true,
      }).catch(() => {});
    }

    if (this.heartbeatInterval) {
      clearInterval(this.heartbeatInterval);
      this.heartbeatInterval = null;
    }
    if (this.pingInterval) {
      clearInterval(this.pingInterval);
      this.pingInterval = null;
    }
    if (this.signalKeepaliveInterval) {
      clearInterval(this.signalKeepaliveInterval);
      this.signalKeepaliveInterval = null;
    }
    if (this.networkReconnectTimer) {
      clearTimeout(this.networkReconnectTimer);
      this.networkReconnectTimer = null;
    }

    if (this.signalWs) {
      const ws = this.signalWs;
      this.signalWs = null;
      ws.onclose = null;
      ws.onerror = null;
      try {
        ws.close(1000, 'Left Jam');
      } catch {
        // ignore
      }
    }

    for (const peerSub of Array.from(this.rtcPeers.keys())) {
      this.cleanupRtcPeer(peerSub);
    }
    this.rtcChannels.clear();
    this.rtcPeers.clear();
    this.pendingIceCandidates.clear();
    this.signalPeers.clear();
    this.signalSub = '';
    this.signalHostSub = '';
    this.signalHadHost = false;
    this.signalHostReconnectCount = 0;
    this.signalGuestReconnectCount = 0;
    this.activeSignalCfg = null;
    this.edgeLastEventId = 0;
    this.edgeStateUpdatedAt = 0;
    this.edgeMembersVersion = 0;
    this.edgeLastHeartbeatSentAt = 0;

    for (const [_, conn] of this.connections) {
      conn.close();
    }
    this.connections.clear();
    this.guestMeta.clear();

    if (this.hostConnection) {
      this.hostConnection.close();
      this.hostConnection = null;
    }

    if (this.peer) {
      this.peer.destroy();
      this.peer = null;
    }

    if (player.audio && player.audio.playbackRate !== 1.0) {
      player.audio.playbackRate = 1.0;
    }

    this.lastStateSyncSongId = null;
    this.lastStateSyncAt = 0;
    this.status = 'idle';
    this.role = null;
    this.roomCode = '';
    this.peerCount = 0;
    this.members = [];
    this.driftMs = 0;
    this.rttMs = 0;
    this.errorMessage = '';
    this.isHostingAction = false;
    this.isJoiningAction = false;
    player.scheduleDiscordPresenceSync();
  }

  getShareUrl(code: string = this.roomCode): string {
    const clean = (code || '').trim().toUpperCase();
    return clean ? `https://vibes-social.vibes-music.workers.dev/jam/${encodeURIComponent(clean)}` : 'https://vibes-social.vibes-music.workers.dev';
  }

  async startHostFromUi(): Promise<string | null> {
    if (this.isHostingAction) return null;
    this.isHostingAction = true;
    try {
      const code = await this.hostJam();
      if (code) {
        navigationStore.showToastNotification(`Jam started • ${code}`, 1500, 'accent');
        return code;
      }
      navigationStore.showToastNotification('Host failed', 1600, 'error');
      return null;
    } finally {
      this.isHostingAction = false;
    }
  }

  async joinFromDraftUi(rawCode?: string): Promise<boolean> {
    const code = (rawCode ?? this.joinCodeDraft).trim().toUpperCase();
    if (!code || this.isJoiningAction) return false;
    this.isJoiningAction = true;
    try {
      const success = await this.joinJam(code);
      if (success) {
        this.joinCodeDraft = '';
        navigationStore.showToastNotification('Joined Jam', 1400, 'accent');
      } else {
        navigationStore.showToastNotification(this.errorMessage || 'Room not found', 1800, 'error');
      }
      return success;
    } finally {
      this.isJoiningAction = false;
    }
  }
}

export const jamStore = new JamStore();
