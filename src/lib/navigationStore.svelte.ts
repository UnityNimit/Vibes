import { invoke } from '@tauri-apps/api/core';
import type { AlbumDetail, ArtistDetail, FriendItem, FriendProfileData, Playlist, PlaylistDetail } from './types';

const DETAIL_CACHE_TTL_MS = 15 * 60 * 1000;
const FRIEND_CACHE_TTL_MS = 60 * 1000;
const DETAIL_CACHE_MAX = 48;

export type BackResult = 'handled' | 'exit';
export type ToastTone = 'neutral' | 'accent' | 'error';

export type DetailRoute =
  | { kind: 'artist'; browseId: string; name?: string; thumb?: string }
  | {
      kind: 'album';
      browseId: string;
      title?: string;
      artist?: string;
      thumb?: string;
      fallbackPlaylist?: Playlist;
    }
  | { kind: 'playlist'; browseId: string; title?: string; thumb?: string }
  | { kind: 'friend'; browseId: string; initialFriend?: FriendItem };

export interface BackHandler {
  id: string;
  priority: number;
  handle: () => boolean;
}

class NavigationStore {
  private handlers = $state<BackHandler[]>([]);

  // Tab Navigation History Stack (e.g. ['search', 'liked', 'settings'])
  tabHistory = $state<string[]>(['search']);
  currentTab = $state<string>('search');
  previousTab = $state<string>('search');
  detailStack = $state<DetailRoute[]>([]);
  activeDetail = $derived<DetailRoute | null>(
    this.detailStack.length > 0 ? this.detailStack[this.detailStack.length - 1] : null
  );
  resolvingTarget = $state<boolean>(false);

  // Instant LRU detail caches + in-flight deduplication so revisiting or hovering is 0ms
  private artistCache = new Map<string, { data: ArtistDetail; ts: number }>();
  private albumCache = new Map<string, { data: AlbumDetail; ts: number }>();
  private playlistCache = new Map<string, { data: PlaylistDetail; ts: number }>();
  private friendCache = new Map<string, { data: FriendProfileData; ts: number }>();
  private pendingArtist = new Map<string, Promise<ArtistDetail>>();
  private pendingAlbum = new Map<string, Promise<AlbumDetail>>();
  private pendingPlaylist = new Map<string, Promise<PlaylistDetail>>();
  private pendingFriend = new Map<string, Promise<FriendProfileData>>();
  friendProfileResolver: ((sub: string) => Promise<FriendProfileData>) | null = null;

  getCachedArtist(browseId: string): ArtistDetail | null {
    const entry = this.artistCache.get(browseId);
    if (entry && Date.now() - entry.ts < DETAIL_CACHE_TTL_MS) return entry.data;
    return null;
  }

  getCachedAlbum(browseId: string): AlbumDetail | null {
    const entry = this.albumCache.get(browseId);
    if (entry && Date.now() - entry.ts < DETAIL_CACHE_TTL_MS) return entry.data;
    return null;
  }

  getCachedPlaylist(browseId: string): PlaylistDetail | null {
    const entry = this.playlistCache.get(browseId);
    if (entry && Date.now() - entry.ts < DETAIL_CACHE_TTL_MS) return entry.data;
    return null;
  }

  private storeCache<T>(map: Map<string, { data: T; ts: number }>, key: string, data: T) {
    if (map.size >= DETAIL_CACHE_MAX) {
      const oldest = map.keys().next().value;
      if (oldest) map.delete(oldest);
    }
    map.set(key, { data, ts: Date.now() });
  }

  async loadArtistDetail(browseId: string): Promise<ArtistDetail> {
    const id = browseId.trim();
    const cached = this.getCachedArtist(id);
    if (cached) return cached;
    const existing = this.pendingArtist.get(id);
    if (existing) return existing;
    const p = invoke<ArtistDetail>('browse_artist', { browseId: id })
      .then((res) => {
        this.storeCache(this.artistCache, id, res);
        this.pendingArtist.delete(id);
        return res;
      })
      .catch((e) => {
        this.pendingArtist.delete(id);
        throw e;
      });
    this.pendingArtist.set(id, p);
    return p;
  }

  async loadAlbumDetail(browseId: string): Promise<AlbumDetail> {
    const id = browseId.trim();
    const cached = this.getCachedAlbum(id);
    if (cached) return cached;
    const existing = this.pendingAlbum.get(id);
    if (existing) return existing;
    const p = invoke<AlbumDetail>('browse_album', { browseId: id })
      .then((res) => {
        this.storeCache(this.albumCache, id, res);
        this.pendingAlbum.delete(id);
        return res;
      })
      .catch((e) => {
        this.pendingAlbum.delete(id);
        throw e;
      });
    this.pendingAlbum.set(id, p);
    return p;
  }

  async loadPlaylistDetail(browseId: string): Promise<PlaylistDetail> {
    const id = browseId.trim();
    const cached = this.getCachedPlaylist(id);
    if (cached) return cached;
    const existing = this.pendingPlaylist.get(id);
    if (existing) return existing;
    const p = invoke<PlaylistDetail>('browse_playlist', { browseId: id })
      .then((res) => {
        this.storeCache(this.playlistCache, id, res);
        this.pendingPlaylist.delete(id);
        return res;
      })
      .catch((e) => {
        this.pendingPlaylist.delete(id);
        throw e;
      });
    this.pendingPlaylist.set(id, p);
    return p;
  }

  prefetchArtist(browseId: string) {
    const id = browseId.trim();
    if (!id || this.getCachedArtist(id) || this.pendingArtist.has(id)) return;
    void this.loadArtistDetail(id).catch(() => {});
  }

  prefetchAlbum(browseId: string) {
    const id = browseId.trim();
    if (!id || this.getCachedAlbum(id) || this.pendingAlbum.has(id)) return;
    void this.loadAlbumDetail(id).catch(() => {});
  }

  prefetchPlaylist(browseId: string) {
    const id = browseId.trim();
    if (!id || this.getCachedPlaylist(id) || this.pendingPlaylist.has(id)) return;
    void this.loadPlaylistDetail(id).catch(() => {});
  }

  getCachedFriendProfile(sub: string): FriendProfileData | null {
    const entry = this.friendCache.get(sub.trim());
    if (entry && Date.now() - entry.ts < FRIEND_CACHE_TTL_MS) return entry.data;
    return null;
  }

  invalidateFriendCache(sub?: string) {
    if (sub) {
      this.friendCache.delete(sub.trim());
    } else {
      this.friendCache.clear();
    }
  }

  async loadFriendProfile(sub: string, force = false): Promise<FriendProfileData> {
    const id = sub.trim();
    if (!force) {
      const cached = this.getCachedFriendProfile(id);
      if (cached) return cached;
    }
    const existing = this.pendingFriend.get(id);
    if (existing) return existing;
    if (!this.friendProfileResolver) {
      throw new Error('Social client not ready yet');
    }
    const p = this.friendProfileResolver(id)
      .then((res) => {
        this.storeCache(this.friendCache, id, res);
        this.pendingFriend.delete(id);
        return res;
      })
      .catch((e) => {
        this.pendingFriend.delete(id);
        throw e;
      });
    this.pendingFriend.set(id, p);
    return p;
  }

  prefetchFriend(sub: string) {
    const id = sub.trim();
    if (!id || !this.friendProfileResolver || this.getCachedFriendProfile(id) || this.pendingFriend.has(id)) return;
    void this.loadFriendProfile(id).catch(() => {});
  }

  // Minimal Global Toast State
  showToast = $state<boolean>(false);
  toastMessage = $state<string>('');
  toastTone = $state<ToastTone>('neutral');
  homeTrigger = $state<number>(0);
  private lastBackPressTime = 0;
  private toastTimeout: ReturnType<typeof setTimeout> | null = null;

  constructor() {
    if (typeof window !== 'undefined') {
      // Expose globally for Android native bridge (MainActivity.kt)
      (window as any).__handleBackNavigation = () => {
        return this.handleBack();
      };

      // Also support browser / webview history popstate
      window.addEventListener('popstate', (e) => {
        e.preventDefault();
        this.handleBack();
      });
    }
  }

  /**
   * Register a contextual back action with a given priority (higher number = runs first).
   * Returns an unregister function for easy reactive teardown in Svelte 5 $effect.
   */
  register(id: string, priority: number, handle: () => boolean): () => void {
    const existingIdx = this.handlers.findIndex((h) => h.id === id);
    if (existingIdx !== -1) {
      this.handlers[existingIdx] = { id, priority, handle };
    } else {
      this.handlers.push({ id, priority, handle });
    }

    return () => {
      this.unregister(id);
    };
  }

  unregister(id: string) {
    this.handlers = this.handlers.filter((h) => h.id !== id);
  }

  /**
   * Display a minimalistic toast notification across the app.
   */
  showToastNotification(msg: string, durationMs = 1500, tone: ToastTone = 'neutral') {
    const clean = msg.trim();
    if (!clean) return;
    this.toastMessage = clean;
    this.toastTone = tone;
    this.showToast = true;
    if (this.toastTimeout) clearTimeout(this.toastTimeout);
    this.toastTimeout = setTimeout(() => {
      this.showToast = false;
    }, durationMs);
  }

  private dismissNowPlayingSurface() {
    if (this.currentTab === 'now_playing') {
      this.toggleNowPlaying();
    }
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('vibes:close-mobile-player'));
    }
  }

  openArtist(browseId: string, opts?: { name?: string; thumb?: string }) {
    const id = browseId.trim();
    if (!id) return;
    this.dismissNowPlayingSurface();
    const top = this.activeDetail;
    if (top?.kind === 'artist' && top.browseId === id) return;
    this.detailStack = [...this.detailStack, { kind: 'artist', browseId: id, name: opts?.name, thumb: opts?.thumb }];
  }

  openAlbum(
    browseId: string,
    opts?: { title?: string; artist?: string; thumb?: string; fallbackPlaylist?: Playlist }
  ) {
    const id = browseId.trim();
    if (!id) return;
    this.dismissNowPlayingSurface();
    const top = this.activeDetail;
    if (top?.kind === 'album' && top.browseId === id) return;
    this.detailStack = [
      ...this.detailStack,
      {
        kind: 'album',
        browseId: id,
        title: opts?.title,
        artist: opts?.artist,
        thumb: opts?.thumb,
        fallbackPlaylist: opts?.fallbackPlaylist
      }
    ];
  }

  openCuratedPlaylist(browseId: string, opts?: { title?: string; thumb?: string }) {
    const id = browseId.trim();
    if (!id) return;
    this.dismissNowPlayingSurface();
    const top = this.activeDetail;
    if (top?.kind === 'playlist' && top.browseId === id) return;
    this.detailStack = [...this.detailStack, { kind: 'playlist', browseId: id, title: opts?.title, thumb: opts?.thumb }];
  }

  openFriend(friend: FriendItem) {
    const sub = friend.sub.trim();
    if (!sub) return;
    this.dismissNowPlayingSurface();
    const top = this.activeDetail;
    if (top?.kind === 'friend' && top.browseId === sub) return;
    this.detailStack = [...this.detailStack, { kind: 'friend', browseId: sub, initialFriend: friend }];
  }

  async openArtistByName(name: string, knownBrowseId?: string | null) {
    if (knownBrowseId && knownBrowseId.trim().startsWith('UC')) {
      this.openArtist(knownBrowseId, { name });
      return;
    }
    const clean = name.trim();
    if (!clean || clean.toLowerCase() === 'unknown artist') return;
    this.resolvingTarget = true;
    try {
      const browseId = await invoke<string>('resolve_artist_by_name', { name: clean });
      if (browseId) {
        this.openArtist(browseId, { name: clean });
      }
    } catch (_) {
      this.showToastNotification(`Couldn't open artist "${clean}"`, 1500, 'neutral');
    } finally {
      this.resolvingTarget = false;
    }
  }

  async openAlbumByName(album: string, artist?: string, knownBrowseId?: string | null) {
    if (knownBrowseId && knownBrowseId.trim().startsWith('MPRE')) {
      this.openAlbum(knownBrowseId, { title: album, artist });
      return;
    }
    const clean = album.trim();
    if (!clean || clean.toLowerCase() === 'unknown artist') return;
    this.resolvingTarget = true;
    try {
      const browseId = await invoke<string>('resolve_album_by_name', {
        album: clean,
        artist: artist || null
      });
      if (browseId) {
        this.openAlbum(browseId, { title: clean, artist });
      }
    } catch (_) {
      this.showToastNotification(`Couldn't find album "${clean}"`, 1500, 'neutral');
    } finally {
      this.resolvingTarget = false;
    }
  }

  popDetail(): boolean {
    if (this.detailStack.length === 0) return false;
    this.detailStack = this.detailStack.slice(0, -1);
    return true;
  }

  clearDetails() {
    if (this.detailStack.length > 0) {
      this.detailStack = [];
    }
  }

  /**
   * Record a tab transition in history.
   */
  recordTab(tab: string) {
    if (tab !== 'now_playing') {
      this.clearDetails();
    }
    if (this.currentTab === tab) return;

    if (this.currentTab !== 'now_playing' && tab === 'now_playing') {
      this.previousTab = this.currentTab;
    }

    if (tab !== 'now_playing') {
      const last = this.tabHistory[this.tabHistory.length - 1];
      if (last !== tab) {
        this.tabHistory.push(tab);
      }
    }

    this.currentTab = tab;
  }

  /**
   * Collapses legacy 'liked' and 'saved' tabs into 'playlists' when mobile
   * Experimental UI embeds both inside PlaylistsView.
   */
  normalizeTabsForExperimentalUi() {
    const collapsed: string[] = [];
    for (const entry of this.tabHistory) {
      const mapped = entry === 'liked' || entry === 'saved' ? 'playlists' : entry;
      if (collapsed[collapsed.length - 1] !== mapped) {
        collapsed.push(mapped);
      }
    }
    this.tabHistory = collapsed.length > 0 ? collapsed : ['search'];

    if (this.previousTab === 'liked' || this.previousTab === 'saved') {
      this.previousTab = 'playlists';
    }
    if (this.currentTab === 'liked' || this.currentTab === 'saved') {
      this.currentTab = 'playlists';
    }
  }

  /**
   * Navigate directly to the Home tab and notify views to reset to top.
   */
  goHome() {
    this.clearDetails();
    this.homeTrigger++;
    this.recordTab('search');
  }

  /**
   * Toggle Now Playing bigger player open/close.
   */
  toggleNowPlaying() {
    if (this.currentTab === 'now_playing') {
      const target =
        this.previousTab && this.previousTab !== 'now_playing'
          ? this.previousTab
          : this.tabHistory[this.tabHistory.length - 1] || 'search';
      this.currentTab = target;
    } else {
      this.previousTab = this.currentTab;
      this.currentTab = 'now_playing';
    }
  }

  /**
   * Main back navigation coordinator.
   * Traverses from highest priority overlay down to root exit safeguard.
   */
  handleBack(): BackResult {
    // 1. Sort registered handlers by priority (descending)
    const sorted = [...this.handlers].sort((a, b) => b.priority - a.priority);

    for (const h of sorted) {
      try {
        const handled = h.handle();
        if (handled) {
          return 'handled';
        }
      } catch (err) {
        console.error(`[NavigationBackHandler Error] handler '${h.id}':`, err);
      }
    }

    // 1.5 Detail view stack (Artist / Album / Curated Playlist)
    if (this.popDetail()) {
      return 'handled';
    }

    // 2. Active input blur (e.g. search bar or dialog input with soft keyboard open)
    if (typeof document !== 'undefined') {
      const active = document.activeElement;
      if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) {
        active.blur();
        return 'handled';
      }
    }

    // 3. Tab history navigation (e.g. Settings -> Liked -> Search)
    if (this.tabHistory.length > 1) {
      this.tabHistory.pop(); // remove current tab
      const prev = this.tabHistory[this.tabHistory.length - 1] || 'search';
      this.currentTab = prev;
      return 'handled';
    } else if (this.currentTab !== 'search') {
      this.tabHistory = ['search'];
      this.currentTab = 'search';
      return 'handled';
    }

    // 4. Root Home View Exit Safeguard
    const now = Date.now();
    if (now - this.lastBackPressTime < 2000) {
      this.lastBackPressTime = 0;
      this.showToast = false;
      // Direct call into Android Activity if available
      if (typeof window !== 'undefined' && (window as any).AndroidMediaNotification?.moveAppToBack) {
        try {
          (window as any).AndroidMediaNotification.moveAppToBack();
        } catch (_) {}
      }
      return 'exit';
    } else {
      this.lastBackPressTime = now;
      this.showToastNotification('Press back again to exit', 2000, 'neutral');
      return 'handled';
    }
  }
}

export const navigationStore = new NavigationStore();
