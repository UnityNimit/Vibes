import type { Song } from '../types';
import type { TrendingMood, RegionCode, PersistentFeedData } from './types';
import { getCircadianInfo } from './circadian';
import { getStoredRegionPreference, saveStoredRegionPreference } from './location';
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
  }

  async refreshAllFeeds(force = true) {
    if (this.isRefreshingAll) return;
    this.isRefreshingAll = true;
    this.isRefreshing = true;
    try {
      // Stagger: Trending + Recommended first (the top 2 carousels visible in viewport)
      await Promise.allSettled([
        this.refreshTrending(force),
        this.refreshRecommended(force)
      ]);
      const hasPrimary = this.trendingSongs.length > 0 || this.recommendedSongs.length > 0;
      this.persistFeed(false, hasPrimary);

      // New To You and Old Ones staggered slightly so network pipe doesn't congest
      await Promise.allSettled([
        this.refreshNewToYou(force),
        this.refreshOldOnes(force),
        this.updateRecommendedSearches()
      ]);
      const hasAnyFeed =
        hasPrimary || this.newSongs.length > 0 || this.oldSongs.length > 0;
      this.persistFeed(true, hasAnyFeed);
    } finally {
      this.isRefreshingAll = false;
      this.isRefreshing = false;
    }
  }
}

export const recommendationEngine = new RecommendationEngine();
