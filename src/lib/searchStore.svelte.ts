import { invoke } from '@tauri-apps/api/core';
import { feedStore } from './feedStore.svelte';
import { player } from './player.svelte';
import type {
  AlbumPreview,
  ArtistPreview,
  PlaylistPreview,
  RichSearchResult,
  RichSearchScope,
  SearchPage,
  Song,
  TopSearchResult
} from './types';

class SearchStore {
  query = $state<string>('');
  scope = $state<RichSearchScope>('all');
  suggestions = $state<string[]>([]);
  isLoadingSuggestions = $state<boolean>(false);
  topResult = $state<TopSearchResult | null>(null);
  results = $state<Song[]>([]);
  artists = $state<ArtistPreview[]>([]);
  albums = $state<AlbumPreview[]>([]);
  playlists = $state<PlaylistPreview[]>([]);
  continuationToken = $state<string | null>(null);
  artistsContinuation = $state<string | null>(null);
  albumsContinuation = $state<string | null>(null);
  playlistsContinuation = $state<string | null>(null);
  activeContinuation = $derived<string | null>(
    this.scope === 'artists'
      ? this.artistsContinuation || (this.artists.length > 0 ? '__artists_graph__' : null)
      : this.scope === 'albums'
        ? this.albumsContinuation
        : this.scope === 'playlists'
          ? this.playlistsContinuation
          : this.continuationToken
  );
  hasSearched = $state<boolean>(false);
  isSearching = $state<boolean>(false);
  isLoadingMore = $state<boolean>(false);
  scrollTop = $state<number>(0);
  mobileSearchOpen = $state<boolean>(false);
  mobileInputFocusSeq = $state<number>(0);

  // High-performance in-memory rich search & suggestion caches (0ms instant repeat/filter switches)
  private richCache = new Map<string, { res: RichSearchResult; timestamp: number }>();
  private pendingRich = new Map<string, Promise<RichSearchResult>>();
  private suggestionCache = new Map<string, { items: string[]; timestamp: number }>();
  private pendingSuggestions = new Map<string, Promise<string[]>>();
  private prefetchTimer: ReturnType<typeof setTimeout> | null = null;
  private suggestTimer: ReturnType<typeof setTimeout> | null = null;

  // Horizontal scroll offsets for explore carousels
  carouselScrolls = $state<{
    recommended: number;
    trending: number;
    new: number;
    old: number;
  }>({
    recommended: 0,
    trending: 0,
    new: 0,
    old: 0,
  });

  constructor() {
    if (typeof window !== 'undefined') {
      window.addEventListener('vibes:network-online', () => {
        if (this.hasSearched && this.results.length === 0 && this.query.trim()) {
          console.log('[SearchStore] Auto-retrying search upon network reconnection:', this.query);
          this.search(this.query);
        }
      });
    }
  }

  openMobileSearch() {
    this.mobileSearchOpen = true;
    this.mobileInputFocusSeq += 1;
  }

  closeMobileSearch() {
    this.mobileSearchOpen = false;
    this.clear();
  }

  onQueryInput(val: string, resetSearched = false) {
    this.query = val;
    if (resetSearched && this.hasSearched) {
      this.hasSearched = false;
    }
    if (this.prefetchTimer) {
      clearTimeout(this.prefetchTimer);
      this.prefetchTimer = null;
    }
    if (this.suggestTimer) {
      clearTimeout(this.suggestTimer);
      this.suggestTimer = null;
    }
    const trimmed = val.trim();
    if (!trimmed) {
      this.suggestions = [];
      this.isLoadingSuggestions = false;
      return;
    }

    // 1. Instant 0ms local matches from recent searches & warm suggestion cache
    const lower = trimmed.toLowerCase();
    const localRecents = feedStore.recentSearches.filter((s) =>
      s.toLowerCase().includes(lower)
    );
    const cached = this.suggestionCache.get(lower);
    if (cached && Date.now() - cached.timestamp < 10 * 60 * 1000) {
      const merged = [...localRecents];
      for (const item of cached.items) {
        if (!merged.some((m) => m.toLowerCase() === item.toLowerCase())) {
          merged.push(item);
        }
      }
      this.suggestions = merged.slice(0, 10);
      this.isLoadingSuggestions = false;
    } else {
      this.suggestions = localRecents.slice(0, 6);
      if (trimmed.length >= 2) {
        this.isLoadingSuggestions = true;
        this.suggestTimer = setTimeout(() => {
          void this.fetchSuggestions(trimmed);
        }, 135);
      }
    }

    // 2. Background full rich-search prefetch so Enter / tap is near-instant
    if (trimmed.length >= 2) {
      this.prefetchTimer = setTimeout(() => {
        this.prefetch(trimmed);
      }, 240);
    }
  }

  private async fetchSuggestions(rawQuery: string) {
    const q = rawQuery.trim();
    if (q.length < 2) return;
    const key = q.toLowerCase();

    try {
      let req = this.pendingSuggestions.get(key);
      if (!req) {
        req = invoke<string[]>('get_search_suggestions', { query: q }).then((items) => {
          if (this.suggestionCache.size >= 80) {
            const oldest = this.suggestionCache.keys().next().value;
            if (oldest) this.suggestionCache.delete(oldest);
          }
          this.suggestionCache.set(key, { items: items || [], timestamp: Date.now() });
          this.pendingSuggestions.delete(key);
          return items || [];
        }).catch((e) => {
          this.pendingSuggestions.delete(key);
          throw e;
        });
        this.pendingSuggestions.set(key, req);
      }

      const remote = await req;
      if (this.query.trim().toLowerCase() !== key) return;

      const localRecents = feedStore.recentSearches.filter((s) =>
        s.toLowerCase().includes(key)
      );
      const merged: string[] = [];
      for (const item of [...localRecents, ...remote]) {
        if (!merged.some((m) => m.toLowerCase() === item.toLowerCase())) {
          merged.push(item);
        }
      }
      this.suggestions = merged.slice(0, 10);
    } catch (_) {
      // Ignore transient suggestion failures silently
    } finally {
      if (this.query.trim().toLowerCase() === key) {
        this.isLoadingSuggestions = false;
      }
    }
  }

  private applyRichResult(res: RichSearchResult) {
    this.topResult = res.top_result ?? null;
    this.results = res.songs || [];
    this.artists = res.artists || [];
    this.albums = res.albums || [];
    this.playlists = res.playlists || [];
    this.continuationToken = res.songs_continuation ?? null;
    this.artistsContinuation = res.artists_continuation ?? null;
    this.albumsContinuation = res.albums_continuation ?? null;
    this.playlistsContinuation = res.playlists_continuation ?? null;
  }

  prefetch(queryToPrefetch: string) {
    const q = queryToPrefetch.trim();
    if (!q) return;
    const cacheKey = `${this.scope}::${q.toLowerCase()}`;
    const cached = this.richCache.get(cacheKey);
    if (cached && Date.now() - cached.timestamp < 15 * 60 * 1000) {
      return;
    }
    if (this.pendingRich.has(cacheKey)) {
      return;
    }

    const p = invoke<RichSearchResult>('search_music_rich', { query: q, scope: this.scope })
      .then((res) => {
        if (this.richCache.size >= 50) {
          const oldestKey = this.richCache.keys().next().value;
          if (oldestKey) this.richCache.delete(oldestKey);
        }
        this.richCache.set(cacheKey, { res, timestamp: Date.now() });
        this.pendingRich.delete(cacheKey);
        return res;
      })
      .catch((e) => {
        this.pendingRich.delete(cacheKey);
        throw e;
      });

    this.pendingRich.set(cacheKey, p);
  }

  async setScope(nextScope: RichSearchScope) {
    if (this.scope === nextScope) return;
    this.scope = nextScope;
    if (this.hasSearched && this.query.trim()) {
      await this.search(this.query, nextScope);
    }
  }

  async search(searchQuery?: string, scopeOverride?: RichSearchScope) {
    if (this.prefetchTimer) {
      clearTimeout(this.prefetchTimer);
      this.prefetchTimer = null;
    }
    const q = (searchQuery ?? this.query).trim();
    if (!q) return;
    const activeScope = scopeOverride ?? this.scope;
    this.scope = activeScope;
    this.query = q;
    this.isSearching = true;
    this.hasSearched = true;
    this.continuationToken = null;
    this.artistsContinuation = null;
    this.albumsContinuation = null;
    this.playlistsContinuation = null;

    feedStore.recordSearch(q);

    const cacheKey = `${activeScope}::${q.toLowerCase()}`;
    const cached = this.richCache.get(cacheKey);
    if (cached && Date.now() - cached.timestamp < 15 * 60 * 1000) {
      this.applyRichResult(cached.res);
      this.scrollTop = 0;
      this.isSearching = false;
      if (this.results.length > 0) player.prefetchStream(this.results[0]);
      if (this.results.length > 1) player.prefetchStream(this.results[1]);
      return;
    }

    try {
      let res: RichSearchResult;
      if (this.pendingRich.has(cacheKey)) {
        res = await this.pendingRich.get(cacheKey)!;
      } else {
        res = await invoke<RichSearchResult>('search_music_rich', {
          query: q,
          scope: activeScope
        });
        if (this.richCache.size >= 50) {
          const oldestKey = this.richCache.keys().next().value;
          if (oldestKey) this.richCache.delete(oldestKey);
        }
        this.richCache.set(cacheKey, { res, timestamp: Date.now() });
      }

      this.applyRichResult(res);
      this.scrollTop = 0;

      if (this.results.length > 0) player.prefetchStream(this.results[0]);
      if (this.results.length > 1) player.prefetchStream(this.results[1]);
    } catch (e) {
      console.error('Search error:', e);
      this.topResult = null;
      this.results = [];
      this.artists = [];
      this.albums = [];
      this.playlists = [];
    } finally {
      this.isSearching = false;
    }
  }

  private async loadMoreSongs() {
    if (!this.continuationToken) return;
    const existingIds = new Set(this.results.map((s) => s.id));
    let collected: Song[] = [];
    let token: string | null = this.continuationToken;
    let depth = 0;

    while (token && collected.length < 16 && depth < 3) {
      depth++;
      const page: SearchPage = await invoke<SearchPage>('search_music_rich_more', {
        continuationToken: token
      });
      token = page.continuation_token ?? null;
      for (const s of page.songs) {
        if (!existingIds.has(s.id)) {
          existingIds.add(s.id);
          collected.push(s);
        }
      }
    }

    if (collected.length > 0) {
      this.results = [...this.results, ...collected];
    }
    this.continuationToken = token;
  }

  private async collectScopeMore<T>(
    startToken: string | null,
    scope: 'artists' | 'albums' | 'playlists',
    existingKeys: Set<string>,
    extractItems: (page: RichSearchResult) => T[],
    extractToken: (page: RichSearchResult) => string | null | undefined,
    getKey: (item: T) => string
  ): Promise<{ collected: T[]; nextToken: string | null }> {
    const collected: T[] = [];
    let token: string | null = startToken;
    let depth = 0;

    while (token && collected.length < 12 && depth < 3) {
      depth++;
      const page: RichSearchResult = await invoke<RichSearchResult>('search_music_rich_scope_more', {
        continuationToken: token,
        scope
      });
      token = extractToken(page) ?? null;
      for (const item of extractItems(page)) {
        const key = getKey(item);
        if (key && !existingKeys.has(key)) {
          existingKeys.add(key);
          collected.push(item);
        }
      }
    }

    return { collected, nextToken: token };
  }

  private async loadMoreArtists() {
    const existing = new Set(this.artists.map((a) => a.browse_id));
    const { collected, nextToken } = await this.collectScopeMore(
      this.artistsContinuation,
      'artists',
      existing,
      (p) => p.artists || [],
      (p) => p.artists_continuation,
      (a) => a.browse_id
    );
    this.artistsContinuation = nextToken;

    // Graph expansion fallback so Artists scope stays truly infinite
    if (collected.length < 6 && this.artists.length > 0) {
      for (const seed of this.artists.slice(-6).reverse()) {
        if (collected.length >= 12) break;
        try {
          const detail = await invoke<{ similar_artists?: ArtistPreview[] }>('browse_artist', {
            browseId: seed.browse_id
          });
          for (const sim of detail.similar_artists || []) {
            if (sim.browse_id && !existing.has(sim.browse_id)) {
              existing.add(sim.browse_id);
              collected.push(sim);
            }
          }
        } catch (_) {}
      }
    }

    if (collected.length > 0) {
      this.artists = [...this.artists, ...collected];
    }
  }

  private async loadMoreAlbums() {
    if (!this.albumsContinuation) return;
    const existing = new Set(this.albums.map((a) => a.browse_id));
    const { collected, nextToken } = await this.collectScopeMore(
      this.albumsContinuation,
      'albums',
      existing,
      (p) => p.albums || [],
      (p) => p.albums_continuation,
      (a) => a.browse_id
    );
    if (collected.length > 0) {
      this.albums = [...this.albums, ...collected];
    }
    this.albumsContinuation = nextToken;
  }

  private async loadMorePlaylists() {
    if (!this.playlistsContinuation) return;
    const existing = new Set(this.playlists.map((p) => p.browse_id));
    const { collected, nextToken } = await this.collectScopeMore(
      this.playlistsContinuation,
      'playlists',
      existing,
      (p) => p.playlists || [],
      (p) => p.playlists_continuation,
      (p) => p.browse_id
    );
    if (collected.length > 0) {
      this.playlists = [...this.playlists, ...collected];
    }
    this.playlistsContinuation = nextToken;
  }

  async loadMore() {
    if (this.isLoadingMore || this.isSearching) return;
    const targetScope = this.scope;
    if (targetScope === 'artists') {
      if (!this.artistsContinuation && this.artists.length === 0) return;
    } else if (targetScope === 'albums') {
      if (!this.albumsContinuation) return;
    } else if (targetScope === 'playlists') {
      if (!this.playlistsContinuation) return;
    } else if (!this.continuationToken) {
      return;
    }

    this.isLoadingMore = true;
    try {
      if (targetScope === 'artists') {
        await this.loadMoreArtists();
      } else if (targetScope === 'albums') {
        await this.loadMoreAlbums();
      } else if (targetScope === 'playlists') {
        await this.loadMorePlaylists();
      } else {
        await this.loadMoreSongs();
      }
    } catch (e) {
      console.error('Load more search error:', e);
    } finally {
      this.isLoadingMore = false;
    }
  }

  clear() {
    if (this.prefetchTimer) {
      clearTimeout(this.prefetchTimer);
      this.prefetchTimer = null;
    }
    if (this.suggestTimer) {
      clearTimeout(this.suggestTimer);
      this.suggestTimer = null;
    }
    this.query = '';
    this.scope = 'all';
    this.suggestions = [];
    this.isLoadingSuggestions = false;
    this.topResult = null;
    this.results = [];
    this.artists = [];
    this.albums = [];
    this.playlists = [];
    this.continuationToken = null;
    this.artistsContinuation = null;
    this.albumsContinuation = null;
    this.playlistsContinuation = null;
    this.hasSearched = false;
    this.isSearching = false;
    this.isLoadingMore = false;
    this.scrollTop = 0;
  }
}

export const searchStore = new SearchStore();
