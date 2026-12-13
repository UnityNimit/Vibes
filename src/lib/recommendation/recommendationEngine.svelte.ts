import { invoke } from '@tauri-apps/api/core';
import type { ArtistDetail, ArtistPreview, CuratedPlaylistsPage, PlaylistPreview, RichSearchResult, Song } from '../types';
import type { TrendingMood, RegionCode, PersistentFeedData } from './types';
import { getCircadianInfo } from './circadian';
import { getStoredRegionPreference, resolveEffectiveCountryCode, saveStoredRegionPreference } from './location';
import { tasteProfile } from './tasteProfile.svelte';
import { trendingService } from './trendingService';
import { recommendedService } from './recommendedService';
import { discoveryService } from './discoveryService';
import { nostalgiaService } from './nostalgiaService';

const FEED_STORAGE_KEY = 'vibes_persistent_feed_v3';
const FEED_STALE_MS = 4 * 60 * 60 * 1000; // 4 hours between automatic full feed refreshes

export class RecommendationEngine {
  // --- Trending Section State ---
  trendingSongs = $state<Song[]>([]);
  trendingToken = $state<string | null>(null);
  trendingMood = $state<TrendingMood>('all');
  trendingRegion = $state<RegionCode>('AUTO');
  isTrendingLoading = $state<boolean>(false);
  isLoadingMoreTrending = $state<boolean>(false);

  // --- Recommended For You Section State ---
  recommendedSongs = $state<Song[]>([]);
  recommendedToken = $state<string | null>(null);
  isRecommendedLoading = $state<boolean>(false);
  isLoadingMoreRecommended = $state<boolean>(false);

  // --- New To You Discovery Section State ---
  newSongs = $state<Song[]>([]);
  newToken = $state<string | null>(null);
  isNewLoading = $state<boolean>(false);
  isLoadingMoreNew = $state<boolean>(false);

  // --- Your Old Ones Section State ---
  oldSongs = $state<Song[]>([]);
  oldToken = $state<string | null>(null);
  isOldLoading = $state<boolean>(false);
  isLoadingMoreOld = $state<boolean>(false);

  // --- Artists To Follow & Popular Curated Playlists ---
  suggestedArtists = $state<ArtistPreview[]>([]);
  isArtistsLoading = $state<boolean>(false);
  isLoadingMoreArtists = $state<boolean>(false);
  popularPlaylists = $state<PlaylistPreview[]>([]);
  isPlaylistsLoading = $state<boolean>(false);
  private visitedArtistGraphIds = new Set<string>();
  private artistSeedPoolIdx = 0;
  private artistQueryContinuations = new Map<string, string | null>();

  // --- Dynamic Search Tags & Sync Meta ---
  recommendedSearches = $state<string[]>([]);
  lastUpdated = $state<number>(0);
  isRefreshing = $state<boolean>(false);

  // Circadian state (re-computed)
  circadianInfo = $derived(getCircadianInfo());

  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private persistTimer: ReturnType<typeof setTimeout> | null = null;
  private bootRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  private isRefreshingAll = false;

  constructor() {
    if (typeof window !== 'undefined') {
      try {
        this.trendingRegion = getStoredRegionPreference();
        this.hydrateFromStorage();

        // Schedule initial feed check without double-fetching across views
        const hasCached = this.trendingSongs.length > 0 && this.recommendedSongs.length > 0;
        const delay = hasCached ? 3500 : 250;
        this.bootRefreshTimer = setTimeout(() => {
          this.bootRefreshTimer = null;
          this.ensureFeedsReady();
        }, delay);

        window.addEventListener('vibes:network-online', () => {
          this.ensureFeedsReady();
        });
      } catch (e) {
        console.error('[RecommendationEngine] Constructor init error:', e);
      }
    }
  }

  private sanitizeThumb(url?: string): string {
    if (!url) return '';
    if (url.includes('/maxresdefault.jpg')) {
      return url.replace('/maxresdefault.jpg', '/hq720.jpg');
    }
    return url;
  }

  private hydrateFromStorage() {
    try {
      const rawFeed = localStorage.getItem(FEED_STORAGE_KEY);
      if (rawFeed) {
        const feed: PersistentFeedData = JSON.parse(rawFeed);
        this.recommendedSongs = (feed.recommendedSongs || []).map(s => ({ ...s, thumb: this.sanitizeThumb(s.thumb) }));
        this.recommendedToken = feed.recommendedToken || null;
        this.trendingSongs = (feed.trendingSongs || []).map(s => ({ ...s, thumb: this.sanitizeThumb(s.thumb) }));
        this.trendingToken = feed.trendingToken || null;
        this.newSongs = (feed.newSongs || []).map(s => ({ ...s, thumb: this.sanitizeThumb(s.thumb) }));
        this.newToken = feed.newToken || null;
        this.oldSongs = (feed.oldSongs || []).map(s => ({ ...s, thumb: this.sanitizeThumb(s.thumb) }));
        this.oldToken = feed.oldToken || null;
        this.suggestedArtists = (feed.suggestedArtists || []).map(a => ({ ...a, thumb: this.sanitizeThumb(a.thumb) }));
        this.popularPlaylists = (feed.popularPlaylists || []).map(p => ({ ...p, thumb: this.sanitizeThumb(p.thumb) }));
        this.recommendedSearches = feed.recommendedSearches || [];
        this.lastUpdated = feed.lastUpdated || 0;
        if (feed.trendingMood) this.trendingMood = feed.trendingMood;
      }
    } catch (e) {
      console.error('[RecommendationEngine] Hydration error:', e);
    }
  }

  private persistFeedNow(updateTimestamp = true) {
    if (typeof window === 'undefined') return;
    try {
      const nextUpdated = updateTimestamp ? Date.now() : this.lastUpdated;
      const data: PersistentFeedData = {
        recommendedSongs: this.recommendedSongs.slice(0, 60),
        recommendedToken: this.recommendedToken,
        trendingSongs: this.trendingSongs.slice(0, 60),
        trendingToken: this.trendingToken,
        newSongs: this.newSongs.slice(0, 60),
        newToken: this.newToken,
        oldSongs: this.oldSongs.slice(0, 60),
        oldToken: this.oldToken,
        suggestedArtists: this.suggestedArtists.slice(0, 24),
        popularPlaylists: this.popularPlaylists.slice(0, 24),
        recommendedSearches: this.recommendedSearches,
        lastUpdated: nextUpdated,
        trendingMood: this.trendingMood,
        trendingRegion: this.trendingRegion
      };
      localStorage.setItem(FEED_STORAGE_KEY, JSON.stringify(data));
      this.lastUpdated = nextUpdated;
    } catch (e) {
      console.error('[RecommendationEngine] Persist error:', e);
    }
  }

  private pendingTimestampUpdate = false;

  persistFeed(immediate = false, updateTimestamp = true) {
    if (typeof window === 'undefined') return;
    this.pendingTimestampUpdate = this.pendingTimestampUpdate || updateTimestamp;
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    if (immediate) {
      const shouldUpdateTs = this.pendingTimestampUpdate;
      this.pendingTimestampUpdate = false;
      this.persistFeedNow(shouldUpdateTs);
      return;
    }
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      const shouldUpdateTs = this.pendingTimestampUpdate;
      this.pendingTimestampUpdate = false;
      this.persistFeedNow(shouldUpdateTs);
    }, 800);
  }

  // --- TRENDING REVOLUTION: MOOD & REGION SWITCHING ---

  async setTrendingMood(mood: TrendingMood) {
    if (this.trendingMood === mood) return;
    this.trendingMood = mood;
    await this.refreshTrending(true);
  }

  async setTrendingRegion(region: RegionCode) {
    if (this.trendingRegion === region) return;
    this.trendingRegion = region;
    saveStoredRegionPreference(region);
    await this.refreshTrending(true);
  }

  async refreshTrending(force = false) {
    if (this.isTrendingLoading) return;
    this.isTrendingLoading = true;
    try {
      const effectiveMood = this.trendingMood === 'circadian'
        ? this.circadianInfo.queryKeyword as TrendingMood
        : this.trendingMood;

      const res = await trendingService.fetchTrending(effectiveMood, this.trendingRegion, force);
      if (res && res.songs && res.songs.length > 0) {
        this.trendingSongs = res.songs;
        this.trendingToken = res.continuationToken;
        this.persistFeed();
      }
    } catch (err) {
      console.error('[RecommendationEngine] refreshTrending error:', err);
    } finally {
      this.isTrendingLoading = false;
    }
  }

  async loadMoreTrending() {
    if (this.isLoadingMoreTrending || this.isTrendingLoading) return;
    this.isLoadingMoreTrending = true;
    try {
      const effectiveMood = this.trendingMood === 'circadian'
        ? this.circadianInfo.queryKeyword as TrendingMood
        : this.trendingMood;

      const existing = new Set(this.trendingSongs.map(s => s.id));
      const res = await trendingService.fetchMoreTrending(
        effectiveMood,
        this.trendingRegion,
        this.trendingToken,
        existing
      );

      if (res && res.songs && res.songs.length > 0) {
        this.trendingSongs = [...this.trendingSongs, ...res.songs];
        this.trendingToken = res.continuationToken;
        this.persistFeed();
      }
    } catch (err) {
      console.error('[RecommendationEngine] loadMoreTrending error:', err);
    } finally {
      this.isLoadingMoreTrending = false;
    }
  }

  // --- RECOMMENDED FOR YOU (Dynamic Multi-Seed & Continual Evolution Engine) ---

  async refreshRecommended(force = false) {
    if (this.isRecommendedLoading) return;
    this.isRecommendedLoading = true;
    try {
      const { songs, continuationToken } = await recommendedService.generateRecommended(force);
      if (songs && songs.length > 0) {
        this.recommendedSongs = songs;
        this.recommendedToken = continuationToken;
        this.persistFeed();
      }
    } catch (e) {
      console.error('[RecommendationEngine] Error in refreshRecommended:', e);
    } finally {
      this.isRecommendedLoading = false;
    }
  }

  async loadMoreRecommended() {
    if (this.isLoadingMoreRecommended || this.isRecommendedLoading) return;
    this.isLoadingMoreRecommended = true;
    try {
      const existing = new Set(this.recommendedSongs.map(s => s.id));
      const res = await recommendedService.fetchNextBatch(existing, this.recommendedToken);

      if (res && res.songs && res.songs.length > 0) {
        this.recommendedSongs = [...this.recommendedSongs, ...res.songs];
        this.recommendedToken = res.continuationToken;
        this.persistFeed();
      }
    } catch (e) {
      console.error('[RecommendationEngine] Error in loadMoreRecommended:', e);
    } finally {
      this.isLoadingMoreRecommended = false;
    }
  }

  // --- NEW TO YOU (Super Addictive Infinite Discovery Engine) ---

  async refreshNewToYou(force = false) {
    if (this.isNewLoading) return;
    this.isNewLoading = true;
    try {
      const { songs, continuationToken } = await discoveryService.generateNewToYou(force);
      if (songs && songs.length > 0) {
        this.newSongs = songs;
        this.newToken = continuationToken;
        this.persistFeed();
      }
    } catch (e) {
      console.error('[RecommendationEngine] Error in refreshNewToYou:', e);
    } finally {
      this.isNewLoading = false;
    }
  }

  async loadMoreNew() {
    if (this.isLoadingMoreNew || this.isNewLoading) return;
    this.isLoadingMoreNew = true;
    try {
      const existing = new Set(this.newSongs.map(s => s.id));
      const res = await discoveryService.fetchMoreNew(this.newToken, existing);

      if (res && res.songs && res.songs.length > 0) {
        this.newSongs = [...this.newSongs, ...res.songs];
        this.newToken = res.continuationToken;
        this.persistFeed();
      }
    } catch (e) {
      console.error('[RecommendationEngine] Error in loadMoreNew:', e);
    } finally {
      this.isLoadingMoreNew = false;
    }
  }

  // --- YOUR OLD ONES (Super Addictive Infinite Repeat Favorites & Nostalgia Engine) ---

  async refreshOldOnes(force = false) {
    if (this.isOldLoading) return;
    this.isOldLoading = true;
    try {
      const { songs, continuationToken } = await nostalgiaService.generateOldOnes(force);
      if (songs && songs.length > 0) {
        this.oldSongs = songs;
        this.oldToken = continuationToken;
        this.persistFeed();
      }
    } catch (e) {
      console.error('[RecommendationEngine] Error in refreshOldOnes:', e);
    } finally {
      this.isOldLoading = false;
    }
  }

  async loadMoreOld() {
    if (this.isLoadingMoreOld || this.isOldLoading) return;
    this.isLoadingMoreOld = true;
    try {
      const existing = new Set(this.oldSongs.map(s => s.id));
      const res = await nostalgiaService.fetchMoreOld(this.oldToken, existing);

      if (res && res.songs && res.songs.length > 0) {
        this.oldSongs = [...this.oldSongs, ...res.songs];
        this.oldToken = res.continuationToken;
        this.persistFeed();
      }
    } catch (e) {
      console.error('[RecommendationEngine] Error in loadMoreOld:', e);
    } finally {
      this.isLoadingMoreOld = false;
    }
  }

  // --- DYNAMIC SEARCH TAGS & CONTINUOUS LEARNING TRIGGERS ---

  async updateRecommendedSearches() {
    const list: string[] = [];
    const seen = new Set<string>();

    const addTag = (tag: string) => {
      const clean = tag.trim();
      const lower = clean.toLowerCase();
      if (!clean || seen.has(lower) || clean.length < 2 || clean.length > 32) return;
      if (['song', 'video', 'music', 'unknown artist', 'various artists', 'topic', 'official'].includes(lower)) return;
      seen.add(lower);
      list.push(clean);
    };

    const topArtists = tasteProfile.getTopArtists(4);
    for (const art of topArtists) {
      addTag(art);
      addTag(`${art} Mix`);
    }

    for (const query of tasteProfile.recentSearches.slice(0, 3)) {
      addTag(query);
    }

    // Circadian tag
    addTag(this.circadianInfo.label);

    const defaultVibes = [
      'Top Hits Worldwide',
      'Trending Hits',
      'Late Night Vibes',
      'Chill Acoustic',
      'Lofi Beats',
      'Throwback Classics',
      'Workout Motivation',
      'Synthwave Melodies'
    ];
    for (const vibe of defaultVibes) {
      if (list.length >= 10) break;
      addTag(vibe);
    }

    this.recommendedSearches = list.slice(0, 10);
    this.persistFeed(false, false);
  }

  recordPlay(song: Song) {
    tasteProfile.recordPlay(song);
    if (this.oldSongs.length === 0) {
      const count = tasteProfile.playCounts[song.id] || 0;
      if (count >= 2) {
        this.oldSongs = [song];
        this.persistFeed(false, false);
      }
    }
    this.scheduleTagUpdate();
  }

  recordLike(song: Song, isLiked: boolean) {
    tasteProfile.recordLike(song, isLiked);
    if (isLiked && this.oldSongs.length === 0) {
      this.oldSongs = [song];
      this.persistFeed(false, false);
    }
    this.scheduleTagUpdate();
  }

  recordSave(song: Song) {
    tasteProfile.recordSave(song);
    if (this.oldSongs.length === 0) {
      this.oldSongs = [song];
      this.persistFeed(false, false);
    }
  }

  get recentSearches(): string[] {
    return tasteProfile.recentSearches || [];
  }

  recordSearch(query: string) {
    tasteProfile.recordSearch(query);
    this.updateRecommendedSearches();
  }

  removeSearch(query: string) {
    tasteProfile.removeSearch(query);
    this.updateRecommendedSearches();
  }

  clearRecentSearches() {
    tasteProfile.clearRecentSearches();
    this.updateRecommendedSearches();
  }

  private scheduleTagUpdate() {
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      this.updateRecommendedSearches();
      // Only fill missing sections if still empty; never churn populated feeds mid-session
      if (this.recommendedSongs.length === 0 && !this.isRecommendedLoading) {
        this.refreshRecommended(false);
      }
      if (this.oldSongs.length === 0 && !this.isOldLoading) {
        this.refreshOldOnes(false);
      }
    }, 4500);
  }

  async ensureFeedsReady() {
    if (this.bootRefreshTimer) {
      clearTimeout(this.bootRefreshTimer);
      this.bootRefreshTimer = null;
    }
    if (this.isRefreshingAll) return;

    const isOnline = typeof navigator === 'undefined' || navigator.onLine;
    const hasPrimary = this.trendingSongs.length > 0 && this.recommendedSongs.length > 0;
    const hasAll = hasPrimary && this.newSongs.length > 0 && this.oldSongs.length > 0;
    const isStale = this.lastUpdated <= 0 || Date.now() - this.lastUpdated > FEED_STALE_MS;

    if (!isOnline && hasPrimary) return;

    if (isStale || !hasPrimary) {
      await this.refreshAllFeeds(true);
      return;
    }

    if (!hasAll) {
      const missingTasks: Promise<void>[] = [];
      if (this.newSongs.length === 0) missingTasks.push(this.refreshNewToYou(false));
      if (this.oldSongs.length === 0) missingTasks.push(this.refreshOldOnes(false));
      if (missingTasks.length > 0) {
        await Promise.allSettled(missingTasks);
      }
    }

    if (this.popularPlaylists.length < 4 && !this.isPlaylistsLoading) {
      void this.refreshPopularPlaylists(false);
    }
    if (this.suggestedArtists.length < 6 && !this.isArtistsLoading) {
      void this.refreshSuggestedArtists(false);
    }
  }

  async refreshAllFeeds(force = true) {
    if (this.isRefreshingAll) return;
    this.isRefreshingAll = true;
    this.isRefreshing = true;
    try {
      // Stagger: Trending + Recommended first (the top 2 carousels visible in viewport)
      await Promise.allSettled([
        this.refreshTrending(force),
        this.refreshRecommended(force),
        this.refreshPopularPlaylists(force)
      ]);
      const hasPrimary = this.trendingSongs.length > 0 || this.recommendedSongs.length > 0;
      this.persistFeed(false, hasPrimary);

      // New To You, Old Ones & Artists to Follow staggered slightly so network pipe doesn't congest
      await Promise.allSettled([
        this.refreshNewToYou(force),
        this.refreshOldOnes(force),
        this.refreshSuggestedArtists(force),
        this.updateRecommendedSearches()
      ]);
      const hasAnyFeed =
        hasPrimary || this.newSongs.length > 0 || this.oldSongs.length > 0 || this.suggestedArtists.length > 0;
      this.persistFeed(true, hasAnyFeed);
    } finally {
      this.isRefreshingAll = false;
      this.isRefreshing = false;
    }
  }

  async refreshPopularPlaylists(force = false) {
    if (this.isPlaylistsLoading) return;
    if (!force && this.popularPlaylists.length >= 6) return;
    if (typeof window === 'undefined' || !(window as any).__TAURI_INTERNALS__) return;
    this.isPlaylistsLoading = true;
    try {
      const countryCode = resolveEffectiveCountryCode(this.trendingRegion);
      const page = await invoke<CuratedPlaylistsPage>('get_curated_playlists', {
        countryCode,
        params: null
      });
      const collected: PlaylistPreview[] = [];
      const seen = new Set<string>();
      for (const shelf of page?.shelves || []) {
        for (const pl of shelf.playlists || []) {
          if (!pl?.browse_id || seen.has(pl.browse_id)) continue;
          seen.add(pl.browse_id);
          collected.push({ ...pl, thumb: this.sanitizeThumb(pl.thumb) });
        }
      }
      if (collected.length > 0) {
        this.popularPlaylists = collected.slice(0, 24);
        this.persistFeed(false, false);
      }
    } catch (e) {
      console.error('[RecommendationEngine] refreshPopularPlaylists error:', e);
    } finally {
      this.isPlaylistsLoading = false;
    }
  }

  async refreshSuggestedArtists(force = false) {
    if (this.isArtistsLoading) return;
    if (!force && this.suggestedArtists.length >= 8) return;
    if (typeof window === 'undefined' || !(window as any).__TAURI_INTERNALS__) return;
    this.isArtistsLoading = true;
    try {
      const seedIds = new Map<string, string>();
      const addSeedFromSong = (s?: Song) => {
        if (!s?.artist) return;
        const primary = s.artist.split(',')[0].trim();
        const lower = primary.toLowerCase();
        if (!primary || lower === 'unknown artist' || lower === 'various artists') return;
        if (s.artist_id && s.artist_id.startsWith('UC') && !seedIds.has(s.artist_id)) {
          seedIds.set(s.artist_id, primary);
        }
      };
      for (const h of tasteProfile.history.slice(0, 20)) addSeedFromSong(h.song);
      for (const s of this.recommendedSongs.slice(0, 12)) addSeedFromSong(s);
      for (const s of this.trendingSongs.slice(0, 12)) addSeedFromSong(s);

      const candidateMap = new Map<string, ArtistPreview>();
      const pushArtist = (a?: ArtistPreview | null) => {
        if (!a?.browse_id || !a.browse_id.startsWith('UC') || !a.name) return;
        const lower = a.name.trim().toLowerCase();
        if (!lower || lower === 'unknown artist' || lower === 'various artists') return;
        if (!candidateMap.has(a.browse_id)) {
          candidateMap.set(a.browse_id, {
            ...a,
            thumb: this.sanitizeThumb(a.thumb)
          });
        }
      };

      const idTasks = Array.from(seedIds.keys())
        .slice(0, 2)
        .map((id) =>
          invoke<ArtistDetail>('browse_artist', { browseId: id })
            .then((detail) => {
              for (const sim of detail.similar_artists || []) pushArtist(sim);
              pushArtist({
                browse_id: detail.browse_id,
                name: detail.name,
                thumb: detail.thumb,
                subtitle: detail.monthly_listeners || (detail.subscribers ? `${detail.subscribers} subscribers` : 'Artist')
              });
            })
            .catch(() => {})
        );

      const nameSeeds: string[] = [];
      const seenSeeds = new Set<string>();
      const pushSeedName = (raw?: string) => {
        if (!raw) return;
        const clean = raw.split(',')[0].trim();
        const lower = clean.toLowerCase();
        if (!clean || lower === 'unknown artist' || lower === 'various artists' || seenSeeds.has(lower)) return;
        seenSeeds.add(lower);
        nameSeeds.push(clean);
      };
      for (const a of tasteProfile.getTopArtists(4)) pushSeedName(a);
      for (const s of this.recommendedSongs.slice(0, 6)) pushSeedName(s.artist);
      for (const s of this.trendingSongs.slice(0, 6)) pushSeedName(s.artist);
      for (const fallback of ['The Weeknd', 'Billie Eilish', 'Arijit Singh', 'Daft Punk']) {
        if (nameSeeds.length >= 4) break;
        pushSeedName(fallback);
      }

      const searchTasks = nameSeeds.slice(0, 3).map((q) =>
        invoke<RichSearchResult>('search_music_rich', { query: q, scope: 'artists' })
          .then((res) => {
            for (const art of (res?.artists || []).slice(0, 6)) {
              pushArtist(art);
            }
          })
          .catch(() => {})
      );

      await Promise.allSettled([...idTasks, ...searchTasks]);

      if (force) {
        this.visitedArtistGraphIds.clear();
        this.artistQueryContinuations.clear();
        this.artistSeedPoolIdx = 0;
      }
      const merged = Array.from(candidateMap.values());
      if (merged.length > 0) {
        // Light shuffle beyond top matches when force-refreshing so Artists to Follow stays lively
        if (force && merged.length > 4) {
          for (let i = merged.length - 1; i > 2; i--) {
            const j = 2 + Math.floor(Math.random() * (i - 1));
            [merged[i], merged[j]] = [merged[j], merged[i]];
          }
        }
        this.suggestedArtists = merged;
        this.persistFeed(false, false);
      }
    } catch (e) {
      console.error('[RecommendationEngine] refreshSuggestedArtists error:', e);
    } finally {
      this.isArtistsLoading = false;
    }
  }

  async loadMoreSuggestedArtists() {
    if (this.isLoadingMoreArtists || this.isArtistsLoading) return;
    if (typeof window === 'undefined' || !(window as any).__TAURI_INTERNALS__) return;
    this.isLoadingMoreArtists = true;
    try {
      const existing = new Set(this.suggestedArtists.map((a) => a.browse_id));
      const additions: ArtistPreview[] = [];
      const pushArtist = (a?: ArtistPreview | null) => {
        if (!a?.browse_id || !a.browse_id.startsWith('UC') || !a.name) return;
        const lower = a.name.trim().toLowerCase();
        if (!lower || lower === 'unknown artist' || lower === 'various artists') return;
        if (existing.has(a.browse_id)) return;
        existing.add(a.browse_id);
        additions.push({
          ...a,
          thumb: this.sanitizeThumb(a.thumb)
        });
      };

      // Phase 1: Walk similarity graph of unvisited artists already in the feed
      const unvisited = this.suggestedArtists
        .map((a) => a.browse_id)
        .filter((id) => id.startsWith('UC') && !this.visitedArtistGraphIds.has(id));

      for (const id of unvisited.slice(0, 3)) {
        if (additions.length >= 16) break;
        this.visitedArtistGraphIds.add(id);
        try {
          const detail = await invoke<ArtistDetail>('browse_artist', { browseId: id });
          for (const sim of detail?.similar_artists || []) {
            pushArtist(sim);
          }
        } catch {
          // ignore single artist failures
        }
      }

      // Phase 2: Query diverse artist pools (with continuation tracking)
      if (additions.length < 10) {
        const dynamicSeeds: string[] = [
          ...tasteProfile.getTopArtists(6),
          'Pop Artists',
          'Indie Artists',
          'Hip Hop Artists',
          'Electronic Music Artists',
          'R&B Soul Artists',
          'Rock Alternative Artists',
          'Bollywood Singers',
          'K-Pop Groups',
          'Latin Music Artists',
          'Jazz Classical Artists'
        ];
        let attempts = 0;
        while (additions.length < 14 && attempts < 4 && dynamicSeeds.length > 0) {
          attempts++;
          const q = dynamicSeeds[this.artistSeedPoolIdx % dynamicSeeds.length];
          this.artistSeedPoolIdx++;
          try {
            let res: RichSearchResult | null = null;
            if (this.artistQueryContinuations.has(q)) {
              const tok = this.artistQueryContinuations.get(q);
              if (!tok) continue;
              res = await invoke<RichSearchResult>('search_music_rich_scope_more', {
                continuationToken: tok,
                scope: 'artists'
              });
            } else {
              res = await invoke<RichSearchResult>('search_music_rich', {
                query: q,
                scope: 'artists'
              });
            }
            this.artistQueryContinuations.set(q, res?.artists_continuation ?? null);
            for (const art of res?.artists || []) {
              pushArtist(art);
            }
          } catch {
            // ignore transient search errors
          }
        }
      }

      if (additions.length > 0) {
        this.suggestedArtists = [...this.suggestedArtists, ...additions];
        this.persistFeed(false, false);
      }
    } catch (e) {
      console.error('[RecommendationEngine] loadMoreSuggestedArtists error:', e);
    } finally {
      this.isLoadingMoreArtists = false;
    }
  }
}

export const recommendationEngine = new RecommendationEngine();
