import { invoke, convertFileSrc } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import type { Song, SongVideoHighlight, StreamResult, LyricLine, PlaybackContext, PlaybackSourceType, SearchPage } from './types';
import { parseDurationToSeconds, cleanArtistName, getHighQualityThumbCandidates } from './utils';
import { settings } from './settings.svelte';
import { savedStore } from './savedStore.svelte';
import { likedStore } from './likedStore.svelte';
import { feedStore } from './feedStore.svelte';
import { tasteProfile } from './recommendation/tasteProfile.svelte';
import { networkStore } from './networkStore.svelte';
import { navigationStore } from './navigationStore.svelte';

class PlayerState {
  currentSong = $state<Song | null>(null);
  isPlaying = $state<boolean>(false);
  currentTime = $state<number>(0);
  duration = $state<number>(0);
  volume = $state<number>(0.8);
  isMuted = $state<boolean>(false);
  isCached = $state<boolean>(false);
  isDownloading = $state<boolean>(false);
  isLiked = $state<boolean>(false);
  isLoading = $state<boolean>(false);

  // Playback Context Architecture
  currentContext = $state<PlaybackContext>({
    type: 'search',
    title: 'Search & Explore',
    songs: [],
  });

  queue = $state<Song[]>([]);
  queueIndex = $state<number>(-1);
  userQueue = $state<Song[]>([]);
  isUserQueuePlaying = $state<boolean>(false);
  repeatMode = $state<'off' | 'one' | 'shuffle'>('off');

  get isShuffle(): boolean {
    return this.repeatMode === 'shuffle';
  }

  showLyrics = $state<boolean>(false);
  lyrics = $state<{ synced: string | null; plain: string | null }>({ synced: null, plain: null });
  parsedLyrics = $state<LyricLine[]>([]);
  activeLyricIndex = $state<number>(-1);
  isLoadingLyrics = $state<boolean>(false);

  // Full-Bleed Ambient Music Video Highlight State (Experimental UI)
  videoHighlight = $state<SongVideoHighlight | null>(null);
  isLoadingVideoHighlight = $state<boolean>(false);
  private videoHighlightCache = new Map<string, { data: SongVideoHighlight | null; ts: number }>();
  private pendingVideoHighlight = new Map<string, Promise<SongVideoHighlight | null>>();
  private videoPrefetchTimer: ReturnType<typeof setTimeout> | null = null;

  // Similar Songs Radio Queue (for continuous playback when playing from search & Similar panel discovery)
  similarSongs = $state<Song[]>([]);
  similarSeedId = $state<string | null>(null);
  similarContinuationToken = $state<string | null>(null);
  isLoadingSimilar = $state<boolean>(false);
  isLoadingMoreSimilar = $state<boolean>(false);
  isSimilarPanelOpen = $state<boolean>(false);
  private similarPromise: Promise<void> | null = null;
  private similarRequestId = 0;
  private recentSearchIds: string[] = [];
  private searchPlayHistory: Song[] = [];

  audio: HTMLAudioElement | null = null;
  onPlaybackChange: ((type: 'play' | 'pause' | 'seek', payload: any) => void) | null = null;
  jamDelegate: {
    isGuest: () => boolean;
    onUserPlay?: (song: Song, context?: PlaybackContext) => boolean;
    onUserToggle?: () => boolean;
    onUserNext?: () => boolean;
    onUserPrev?: () => boolean;
    onUserSeek?: (pos: number) => boolean;
    onUserAddQueue?: (song: Song) => boolean;
    onHostQueueChanged?: (queue: Song[], index: number) => void;
  } | null = null;

  // Ultra-fast in-memory stream cache & lookahead pre-fetcher
  private streamCache = new Map<string, { result: StreamResult; timestamp: number }>();
  private autoCachedCurrent = false;
  private listenedSeconds = 0;
  private lastTimeUpdate = 0;
  private currentBlobUrl: string | null = null;
  private isRecoveringStream = false;
  private recoveryTimeout: ReturnType<typeof setTimeout> | null = null;
  private recoveryAttempts = 0;
  private readonly MAX_RECOVERY_ATTEMPTS = 5;
  private lastKnownPosition = 0;
  private stalledCheckTimer: ReturnType<typeof setTimeout> | null = null;
  private wasPlayingBeforeInterruption = false;
  private streamNeedsRefreshOnStall = false;
  private recordedPlaySongId: string | null = null;
  private stateSyncTimer: ReturnType<typeof setTimeout> | null = null;
  private lastSyncedPlayingState: boolean | null = null;
  private lastSyncedStateAt = 0;
  private playRequestId = 0;
  private loadedSongId: string | null = null;
  private discordSyncTimer: ReturnType<typeof setTimeout> | null = null;
  discordJamInfoProvider: (() => { code: string | null; peerCount: number; jamUrl: string | null }) | null = null;

  // Sleep Timer State (supports fixed minutes or End of Track with smooth fade-out)
  sleepTimerMode = $state<'off' | 'end_of_track' | 'minutes'>('off');
  sleepTimerEndsAt = $state<number | null>(null);
  sleepTimerRemainingSecs = $state<number>(0);
  private sleepTimerInterval: ReturnType<typeof setInterval> | null = null;
  private sleepFadeApplied = false;
  private sleepBaseVolume: number | null = null;

  constructor() {
    if (typeof window !== 'undefined') {
      const savedVol = localStorage.getItem('vibes_volume');
      if (savedVol !== null) {
        const parsed = parseFloat(savedVol);
        if (!isNaN(parsed)) this.volume = Math.max(0, Math.min(1, parsed));
      }

      const savedMute = localStorage.getItem('vibes_muted');
      if (savedMute !== null) {
        this.isMuted = savedMute === 'true';
      }

      const savedRepeat = localStorage.getItem('vibes_repeat_mode');
      if (savedRepeat === 'off' || savedRepeat === 'one' || savedRepeat === 'shuffle') {
        this.repeatMode = savedRepeat;
      } else if (savedRepeat === 'all') {
        this.repeatMode = 'shuffle';
      } else {
        const savedShuffle = localStorage.getItem('vibes_shuffle');
        if (savedShuffle === 'true') {
          this.repeatMode = 'shuffle';
        }
      }

      this.initAudio();
      this.initMediaBridge();
      tasteProfile.attachPlaybackChecker(() => this.isPlaying);

      const onNetworkOnline = () => {
        this.handleNetworkReconnected();
      };

      window.addEventListener('online', onNetworkOnline);

      window.addEventListener('offline', () => {
        console.warn('[Player Network] Offline event');
        if (this.isPlaying || this.isLoading) {
          this.wasPlayingBeforeInterruption = true;
          if (this.currentTime > 0) {
            this.lastKnownPosition = this.currentTime;
          }
        }
      });

      window.addEventListener('vibes:network-online', onNetworkOnline);

      window.addEventListener('vibes:video-quality-changed', () => {
        this.videoHighlightCache.clear();
        this.pendingVideoHighlight.clear();
        if (settings.videoQuality === 'off') {
          this.videoHighlight = null;
          this.isLoadingVideoHighlight = false;
        } else if (this.currentSong && settings.experimentalUi) {
          this.videoHighlight = null;
          void this.ensureVideoHighlightLoaded(this.currentSong);
        }
      });

      window.addEventListener('vibes:discord-rpc-changed', () => {
        this.scheduleDiscordPresenceSync();
      });

      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible' && this.audio) {
          const actuallyPlaying = !this.audio.paused && !this.audio.ended;
          if (this.isPlaying !== actuallyPlaying && !this.isRecoveringStream) {
            this.isPlaying = actuallyPlaying;
            this.scheduleMediaStateSync();
          }
        }
      });
      try {
        if ((window as any).__TAURI_INTERNALS__) {
          listen<string>('cache-updated', async () => {
            await savedStore.refresh();
            if (this.currentSong) {
              this.isCached = savedStore.isSaved(this.currentSong.id);
            }
          }).catch(() => {});
        }
      } catch (_) {}
    }
  }

  private initAudio() {
    this.audio = new Audio();
    this.audio.preload = 'auto';
    this.audio.volume = this.volume;
    this.audio.muted = this.isMuted;

    this.audio.addEventListener('timeupdate', () => {
      if (this.audio) {
        const now = this.audio.currentTime;
        const dt = now - this.lastTimeUpdate;
        this.lastTimeUpdate = now;

        // If audio was progressing forward normally, accumulate listened time
        if (dt > 0 && dt < 2.5 && !this.audio.paused) {
          this.listenedSeconds += dt;
        }

        this.currentTime = now;
        if (now > 0) {
          this.lastKnownPosition = now;
        }
        this.updateActiveLyric();

        // 1. Automatic download only happens when the complete song has been listened to
        // (listened to >= 85% of total song duration AND arrived at the very end of the track)
        if (
          !this.autoCachedCurrent &&
          settings.autoSave &&
          !this.isCached &&
          this.currentSong &&
          this.duration > 5 &&
          this.listenedSeconds >= this.duration * 0.85 &&
          this.currentTime >= this.duration - 1.5
        ) {
          this.autoCachedCurrent = true;
          invoke('trigger_auto_cache', { song: this.currentSong }).catch(() => {});
        }

        // 2. Queue lookahead prefetch when approaching end of song
        if (this.duration > 0 && this.currentTime >= this.duration - 15) {
          if (this.queueIndex >= 0 && this.queueIndex + 1 < this.queue.length) {
            this.prefetchStream(this.queue[this.queueIndex + 1]);
          }
        }
      }
    });

    this.audio.addEventListener('durationchange', () => {
      if (this.audio && !isNaN(this.audio.duration)) {
        this.duration = this.audio.duration;
        this.syncMediaNotification('metadata');
      }
    });

    this.audio.addEventListener('playing', () => {
      tasteProfile.notifyPlaybackTransition();
      this.isPlaying = true;
      this.isLoading = false;
      this.notifyNativeLoadingState(false);
      this.wasPlayingBeforeInterruption = false;
      this.recoveryAttempts = 0;
      this.clearStallWatchdog();
      if (this.audio && !isNaN(this.audio.currentTime) && this.audio.currentTime > 0) {
        this.lastKnownPosition = this.audio.currentTime;
      }
      if (this.currentSong && this.recordedPlaySongId !== this.currentSong.id) {
        this.recordedPlaySongId = this.currentSong.id;
        feedStore.recordPlay(this.currentSong);
      }
      this.scheduleMediaStateSync();
      // Predictive prefetch of next track in queue for instant 0ms transition
      if (this.userQueue.length > 0) {
        this.prefetchStream(this.userQueue[0]);
      } else if (this.queueIndex >= 0 && this.queueIndex + 1 < this.queue.length) {
        this.prefetchStream(this.queue[this.queueIndex + 1]);
      }
    });

    this.audio.addEventListener('pause', () => {
      tasteProfile.notifyPlaybackTransition();
      if (!this.isRecoveringStream) {
        this.isPlaying = false;
      }
      this.scheduleMediaStateSync();
    });

    this.audio.addEventListener('waiting', () => {
      this.isLoading = true;
      this.armStallWatchdog();
    });

    this.audio.addEventListener('stalled', () => {
      this.isLoading = true;
      this.armStallWatchdog();
    });

    this.audio.addEventListener('canplay', () => {
      this.isLoading = false;
      this.notifyNativeLoadingState(false);
      this.clearStallWatchdog();
    });

    this.audio.addEventListener('ended', () => {
      if (!this.loadedSongId || this.loadedSongId !== this.currentSong?.id) return;
      this.notifyNativeLoadingState(true);
      this.handleSongEnd();
    });

    this.audio.addEventListener('error', async (e) => {
      if (!this.loadedSongId || this.loadedSongId !== this.currentSong?.id || !this.audio?.src) {
        return;
      }
      const audioErr = this.audio?.error;
      console.error('[Audio Error]', e, 'Code:', audioErr?.code, 'Message:', audioErr?.message);
      this.clearStallWatchdog();

      // 1. If local asset playback fails, try loading direct bytes into a Blob URL
      if (this.currentSong && this.isCached && !this.currentBlobUrl) {
        try {
          const bytes = await invoke<number[]>('get_cached_audio_bytes', { videoId: this.currentSong.id });
          if (bytes && bytes.length > 0) {
            const blob = new Blob([new Uint8Array(bytes)], { type: 'audio/mp4' });
            this.currentBlobUrl = URL.createObjectURL(blob);
            if (this.audio) {
              const pos = this.currentTime || this.lastKnownPosition;
              this.audio.src = this.currentBlobUrl;
              if (pos > 0) this.audio.currentTime = pos;
              await this.audio.play();
              this.isPlaying = true;
              this.isLoading = false;
              return;
            }
          }
        } catch (blobErr) {
          console.warn('[Cache Blob Recovery Failed]', blobErr);
        }
      }

      // 2. Automatic seamless stream recovery from same position
      if (this.currentSong) {
        console.warn('[Audio Recovery] Error on audio element. Seamlessly recovering from', this.currentTime || this.lastKnownPosition);
        this.wasPlayingBeforeInterruption = true;
        this.recoverStreamPlayback(this.currentTime || this.lastKnownPosition);
      } else {
        this.isLoading = false;
        this.isPlaying = false;
      }
    });
  }

  // Precision lead-time offset (compensates for audio buffer latency, vocal attack lead, and visual transition easing)
  private readonly LYRIC_OFFSET = 0.25;

  private updateActiveLyricWithPos(cur: number) {
    if (this.parsedLyrics.length === 0) {
      if (this.activeLyricIndex !== -1) {
        this.activeLyricIndex = -1;
      }
      return;
    }
    const ct = cur + this.LYRIC_OFFSET;
    const len = this.parsedLyrics.length;

    // Fast-path O(1): check current active line and immediate next line
    const curr = this.activeLyricIndex;
    if (curr >= 0 && curr < len) {
      const currTime = this.parsedLyrics[curr].time;
      const nextTime = curr + 1 < len ? this.parsedLyrics[curr + 1].time : Infinity;
      if (ct >= currTime && ct < nextTime) {
        return; // Still in current lyric line, zero allocation or loop
      }
      if (curr + 1 < len && ct >= nextTime) {
        const nextNextTime = curr + 2 < len ? this.parsedLyrics[curr + 2].time : Infinity;
        if (ct < nextNextTime) {
          this.activeLyricIndex = curr + 1;
          return;
        }
      }
    }

    // Binary search fallback for track skips or seeks: O(log n)
    let low = 0;
    let high = len - 1;
    let idx = -1;
    while (low <= high) {
      const mid = (low + high) >> 1;
      if (this.parsedLyrics[mid].time <= ct) {
        idx = mid;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    if (this.activeLyricIndex !== idx) {
      this.activeLyricIndex = idx;
    }
  }

  private updateActiveLyric() {
    this.updateActiveLyricWithPos(this.currentTime);
  }

  tickLyricSync() {
    if (this.audio && this.isPlaying && this.parsedLyrics.length > 0) {
      const cur = this.audio.currentTime;
      this.updateActiveLyricWithPos(cur);
      // Throttle reactive Svelte 5 currentTime rune updates to ~12Hz (every ~80ms)
      // This completely eliminates high-frequency layout re-renders on 60Hz/120Hz screens
      if (Math.abs(cur - this.currentTime) >= 0.08) {
        this.currentTime = cur;
      }
    }
  }

  private parseLyrics(synced: string): LyricLine[] {
    const lines = synced.split('\n');
    const result: LyricLine[] = [];
    let offsetMs = 0;

    // 1. Detect [offset: +/-ms] metadata tag
    for (const line of lines) {
      const offsetMatch = line.match(/\[offset:\s*([+-]?\d+)\]/i);
      if (offsetMatch) {
        offsetMs = parseInt(offsetMatch[1], 10) || 0;
        break;
      }
    }

    const offsetSecs = offsetMs / 1000;
    const timestampRegex = /\[(\d{1,3}):(\d{2})(?:\.(\d{1,3}))?\]/g;

    for (const line of lines) {
      const trimmed = line.trim();
      // Skip LRC metadata tags like [ar:...], [ti:...], [offset:...]
      if (/^\[(ti|ar|al|au|by|offset|length|re|ve):/i.test(trimmed)) {
        continue;
      }

      // 2. Support multiple timestamps per line (e.g. [00:12.30][00:45.10]Chorus line)
      const timestamps: number[] = [];
      let lastMatchIndex = 0;
      let match: RegExpExecArray | null;

      timestampRegex.lastIndex = 0;
      while ((match = timestampRegex.exec(trimmed)) !== null) {
        const minutes = parseInt(match[1], 10);
        const seconds = parseInt(match[2], 10);
        let fraction = 0;
        if (match[3]) {
          if (match[3].length === 1) {
            fraction = parseInt(match[3], 10) / 10;
          } else if (match[3].length === 2) {
            fraction = parseInt(match[3], 10) / 100;
          } else {
            fraction = parseInt(match[3].slice(0, 3), 10) / 1000;
          }
        }
        const time = Math.max(0, minutes * 60 + seconds + fraction - offsetSecs);
        timestamps.push(time);
        lastMatchIndex = timestampRegex.lastIndex;
      }

      if (timestamps.length > 0) {
        const text = trimmed.slice(lastMatchIndex).trim();
        for (const time of timestamps) {
          result.push({ time, text });
        }
      }
    }

    // 3. Sort ascending by time
    result.sort((a, b) => a.time - b.time);
    return result;
  }

  async prefetchStream(song: Song | null | undefined) {
    if (!song || !song.id) return;
    if (savedStore.isSaved(song.id)) return;
    const cached = this.streamCache.get(song.id);
    if (cached && Date.now() - cached.timestamp < 3.5 * 60 * 60 * 1000) {
      return;
    }
    try {
      const res = await invoke<StreamResult>('prefetch_stream', { song });
      this.streamCache.set(song.id, { result: res, timestamp: Date.now() });
    } catch {
      // Background prefetch ignore
    }
  }

  private pushRecentSearchId(songId: string) {
    if (!songId) return;
    this.recentSearchIds = [songId, ...this.recentSearchIds.filter((id) => id !== songId)].slice(0, 25);
  }

  private pushSearchHistory(song: Song | null | undefined) {
    if (!song || !song.id) return;
    const last = this.searchPlayHistory[this.searchPlayHistory.length - 1];
    if (last?.id === song.id) return;
    this.searchPlayHistory = [...this.searchPlayHistory.slice(-39), song];
  }

  ensureSimilarLoaded(songId?: string) {
    const targetId = songId || this.currentSong?.id;
    if (!targetId) return;
    if (this.similarSeedId !== targetId || (this.similarSongs.length === 0 && !this.isLoadingSimilar)) {
      this.loadSimilarQueue(targetId);
    }
  }

  private syncSimilarForTrackChange(songId: string) {
    if (this.similarSeedId !== songId) {
      this.similarRequestId++;
      this.similarSeedId = null;
      this.similarSongs = [];
      this.similarContinuationToken = null;
      this.isLoadingSimilar = false;
    }
    if (this.isSimilarPanelOpen) {
      this.loadSimilarQueue(songId);
    }
  }

  async loadSimilarQueue(songId: string, force = false) {
    if (!songId) return;
    if (!force && this.similarSeedId === songId && (this.similarSongs.length > 0 || this.isLoadingSimilar)) {
      if (
        this.currentContext.type === 'search' &&
        this.currentSong?.id === songId &&
        this.queue.length <= 1 &&
        this.similarSongs.length > 0 &&
        !this.isUserQueuePlaying &&
        !this.jamDelegate?.isGuest()
      ) {
        this.queue = [this.currentSong, ...this.similarSongs];
        this.queueIndex = 0;
        this.currentContext.songs = [...this.queue];
      }
      return;
    }

    const reqId = ++this.similarRequestId;
    if (this.similarSeedId !== songId) {
      this.similarSongs = [];
    }
    this.similarSeedId = songId;
    this.isLoadingSimilar = true;
    this.similarContinuationToken = null;

    const currentPromise = (async () => {
      try {
        const res = await invoke<SearchPage>('get_similar_songs', { videoId: songId });
        if (reqId !== this.similarRequestId || this.currentSong?.id !== songId) {
          return;
        }

        const rawRecs = (res.songs || []).filter((s) => s.id !== songId);
        const recentSet = new Set(this.recentSearchIds);
        const fresh = rawRecs.filter((s) => !recentSet.has(s.id));
        const revisited = rawRecs.filter((s) => recentSet.has(s.id));
        const recs = fresh.length > 0 ? [...fresh, ...revisited] : rawRecs;

        this.similarSongs = recs;
        this.similarContinuationToken = res.continuation_token ?? null;

        // If in 'search' context and currently playing this song directly (not explicit user queue), sync radio queue
        if (
          this.currentContext.type === 'search' &&
          this.currentSong?.id === songId &&
          !this.isUserQueuePlaying &&
          !this.jamDelegate?.isGuest()
        ) {
          this.queue = [this.currentSong, ...recs];
          this.queueIndex = 0;
          this.currentContext.songs = [...this.queue];
          this.jamDelegate?.onHostQueueChanged?.(this.queue, this.queueIndex);
        }

        // Prefetch stream for the very next recommended track
        if (recs.length > 0) {
          this.prefetchStream(recs[0]);
        }
      } catch (err) {
        if (reqId === this.similarRequestId) {
          console.error('[Similar Queue Error]', err);
          this.similarSongs = [];
        }
      } finally {
        if (reqId === this.similarRequestId) {
          this.isLoadingSimilar = false;
        }
      }
    })();
    this.similarPromise = currentPromise;
    await currentPromise;
  }

  async loadMoreSimilar() {
    if (this.isLoadingMoreSimilar || this.isLoadingSimilar) return;
    if (!this.similarContinuationToken && this.similarSongs.length === 0) return;
    const seedAtStart = this.similarSeedId;
    this.isLoadingMoreSimilar = true;
    try {
      const existing = new Set(this.similarSongs.map((s) => s.id));
      if (this.currentSong?.id) existing.add(this.currentSong.id);
      let collected: Song[] = [];
      let token: string | null = this.similarContinuationToken;
      let depth = 0;

      while (token && collected.length < 16 && depth < 3) {
        depth++;
        const res: SearchPage = await invoke<SearchPage>('get_more_similar_songs', { continuationToken: token });
        token = res.continuation_token ?? null;
        for (const s of res.songs) {
          if (!existing.has(s.id)) {
            existing.add(s.id);
            collected.push(s);
          }
        }
      }

      // If radio continuation ends, seamlessly seed next radio hop from tail of similarSongs
      if (collected.length < 8 && this.similarSongs.length > 0) {
        const candidates = this.similarSongs.slice(-8).reverse();
        for (const cand of candidates) {
          if (collected.length >= 12) break;
          try {
            const res = await invoke<SearchPage>('get_similar_songs', { videoId: cand.id });
            if (res.continuation_token) token = res.continuation_token;
            for (const s of res.songs || []) {
              if (!existing.has(s.id)) {
                existing.add(s.id);
                collected.push(s);
              }
            }
          } catch (_) {}
        }
      }

      if (seedAtStart !== this.similarSeedId) return;

      if (collected.length > 0) {
        this.similarSongs = [...this.similarSongs, ...collected];
        if (this.currentContext.type === 'search' && !this.isUserQueuePlaying) {
          this.queue = [...this.queue, ...collected];
          this.currentContext.songs = [...this.queue];
          if (!this.jamDelegate?.isGuest()) {
            this.jamDelegate?.onHostQueueChanged?.(this.queue, this.queueIndex);
          }
        }
      }
      this.similarContinuationToken = token;
    } catch (err) {
      console.error('[Load More Similar Error]', err);
    } finally {
      this.isLoadingMoreSimilar = false;
    }
  }

  async play(
    song: Song,
    context?: { type: PlaybackSourceType; title: string; playlistId?: string; songs?: Song[] },
    startIndex?: number,
    fromSync = false,
    syncStartPosition?: number,
    autoPlay = true,
    fromUserQueue = false,
    skipSearchHistory = false
  ) {
    if (!fromSync && this.jamDelegate?.isGuest()) {
      const intercepted = this.jamDelegate.onUserPlay?.(
        song,
        context
          ? {
              type: context.type,
              title: context.title,
              playlistId: context.playlistId,
              songs: context.songs || [song],
            }
          : undefined
      );
      if (intercepted) return;
    }

    if (!this.audio) this.initAudio();
    if (!this.audio) return;

    const previousSong = this.currentSong;

    // Update context & queue if explicitly provided
    if (context) {
      this.isUserQueuePlaying = false;
      if (context.type === 'search') {
        const continuingSearchRadio =
          !fromSync &&
          this.currentContext.type === 'search' &&
          context.title === 'Similar Vibes' &&
          previousSong &&
          previousSong.id !== song.id;

        if (continuingSearchRadio) {
          if (!skipSearchHistory) {
            this.pushSearchHistory(previousSong);
          }
          this.pushRecentSearchId(song.id);
        } else {
          this.searchPlayHistory = [];
          this.recentSearchIds = song.id ? [song.id] : [];
        }

        // When played from search: Queue is seeded with current song and immediately populated with similar tracks!
        this.currentContext = {
          type: 'search',
          title: context.title || 'Search',
          songs: [song],
        };
        this.queue = [song];
        this.queueIndex = 0;
        this.loadSimilarQueue(song.id);
      } else {
        this.searchPlayHistory = [];
        this.recentSearchIds = [];
        const songsList = context.songs && context.songs.length > 0 ? [...context.songs] : [song];
        this.currentContext = {
          type: context.type,
          title: context.title,
          playlistId: context.playlistId,
          songs: songsList,
        };
        this.queue = songsList;
        if (startIndex !== undefined && startIndex >= 0 && startIndex < songsList.length) {
          this.queueIndex = startIndex;
        } else {
          const foundIdx = this.queue.findIndex((s) => s.id === song.id);
          this.queueIndex = foundIdx !== -1 ? foundIdx : 0;
        }
        this.syncSimilarForTrackChange(song.id);
      }
      if (!fromSync) {
        this.jamDelegate?.onHostQueueChanged?.(this.queue, this.queueIndex);
      }
    } else if (fromUserQueue) {
      this.isUserQueuePlaying = true;
      if (this.queue.length === 0) {
        this.queue = [song];
        this.queueIndex = 0;
      }
      if (this.currentContext.type === 'search') {
        this.pushRecentSearchId(song.id);
        this.loadSimilarQueue(song.id);
      } else {
        this.syncSimilarForTrackChange(song.id);
      }
    } else {
      this.isUserQueuePlaying = false;
      if (this.currentContext.type === 'search') {
        if (!fromSync && previousSong && previousSong.id !== song.id) {
          if (!skipSearchHistory) {
            this.pushSearchHistory(previousSong);
          }
          this.pushRecentSearchId(song.id);
        }
        if (fromSync) {
          const existingIdx = this.queue.findIndex((s) => s.id === song.id);
          if (existingIdx !== -1) {
            this.queueIndex = existingIdx;
          } else {
            this.queue.push(song);
            this.queueIndex = this.queue.length - 1;
          }
          this.syncSimilarForTrackChange(song.id);
        } else {
          this.queue = [song];
          this.queueIndex = 0;
          this.currentContext.songs = [song];
          this.loadSimilarQueue(song.id);
        }
      } else {
        // Retain current playlist/liked/saved context & queue
        const existingIdx = this.queue.findIndex((s) => s.id === song.id);
        if (existingIdx !== -1) {
          this.queueIndex = existingIdx;
        } else {
          this.queue.push(song);
          this.queueIndex = this.queue.length - 1;
        }
        this.syncSimilarForTrackChange(song.id);
      }
      if (!fromSync) {
        this.jamDelegate?.onHostQueueChanged?.(this.queue, this.queueIndex);
      }
    }

    const reqId = ++this.playRequestId;
    this.recoveryAttempts = 0;
    this.isRecoveringStream = false;
    this.clearStallWatchdog();
    if (this.recoveryTimeout) {
      clearTimeout(this.recoveryTimeout);
      this.recoveryTimeout = null;
    }

    const isSameLoadedSong =
      this.currentSong?.id === song.id &&
      this.loadedSongId === song.id &&
      Boolean(this.audio.src) &&
      !this.audio.error &&
      this.audio.readyState > 0;

    // Fast path when tapping/seeking the already loaded, healthy track
    if (isSameLoadedSong) {
      if (syncStartPosition !== undefined && syncStartPosition > 0) {
        this.audio.currentTime = syncStartPosition;
        this.currentTime = syncStartPosition;
      }
      if (autoPlay) {
        try {
          await this.audio.play();
          if (reqId !== this.playRequestId) return;
          this.isPlaying = true;
          this.isLoading = false;
          this.syncMediaNotification('state');
          if (!fromSync && this.onPlaybackChange) {
            this.onPlaybackChange('play', {
              song: this.currentSong,
              context: this.currentContext,
              position: this.audio.currentTime,
            });
          }
          return;
        } catch {
          if (reqId !== this.playRequestId) return;
          // Fall through to full stream refresh if play() rejected
          this.loadedSongId = null;
          this.streamCache.delete(song.id);
          invoke('invalidate_stream', { videoId: song.id }).catch(() => {});
        }
      } else {
        this.audio.pause();
        this.isPlaying = false;
        this.syncMediaNotification('state');
        if (!fromSync && this.onPlaybackChange) {
          this.onPlaybackChange('pause', {
            song: this.currentSong,
            context: this.currentContext,
            position: this.audio.currentTime,
          });
        }
        return;
      }
    }

    const safeSong: Song = {
      id: song.id,
      title: song.title || 'Unknown Title',
      artist: song.artist || 'Unknown Artist',
      album: song.album || song.artist || '',
      duration: song.duration || '--:--',
      thumb: song.thumb || ''
    };

    const isRetryingSameSong = previousSong?.id === safeSong.id;

    // Halt any outgoing track immediately so old ended/error events cannot fire mid-load
    this.notifyNativeLoadingState(true);
    this.loadedSongId = null;
    if (!this.audio.paused) {
      this.audio.pause();
    }
    this.isPlaying = false;
    this.currentSong = safeSong;
    this.recordedPlaySongId = null;
    this.lastSyncedPlayingState = null;
    this.recoveryAttempts = 0;
    this.syncMediaNotification('metadata');
    this.isLoading = true;
    this.autoCachedCurrent = false;
    this.listenedSeconds = 0;
    this.lastTimeUpdate = 0;
    this.currentTime = syncStartPosition && syncStartPosition > 0 ? syncStartPosition : 0;
    this.duration = 0;
    this.activeLyricIndex = -1;
    this.parsedLyrics = [];
    this.lyrics = { synced: null, plain: null };
    this.videoHighlight = null;
    if (this.videoPrefetchTimer) {
      clearTimeout(this.videoPrefetchTimer);
      this.videoPrefetchTimer = null;
    }

    // Initialize cached status from local saved store & liked status from liked store
    this.isCached = savedStore.isSaved(safeSong.id);
    this.isLiked = likedStore.isLiked(safeSong.id);

    // Fetch lyrics in background & pre-resolve video highlight slightly after audio stabilizes
    this.fetchLyrics(safeSong);
    if (settings.experimentalUi && (typeof navigator === 'undefined' || navigator.onLine)) {
      const targetSong = { ...safeSong };
      this.videoPrefetchTimer = setTimeout(() => {
        this.videoPrefetchTimer = null;
        if (this.currentSong?.id === targetSong.id && settings.experimentalUi) {
          void this.ensureVideoHighlightLoaded(targetSong);
        }
      }, 150);
    }

    try {
      if (isRetryingSameSong) {
        this.streamCache.delete(safeSong.id);
        await invoke('invalidate_stream', { videoId: safeSong.id }).catch(() => {});
        if (reqId !== this.playRequestId) return;
      }

      // 1. Check ultra-fast in-memory stream cache (2h window avoids stale CDN URLs on long sessions)
      let streamRes: StreamResult | null = null;
      const cached = this.streamCache.get(safeSong.id);
      if (cached && Date.now() - cached.timestamp < 2 * 60 * 60 * 1000) {
        streamRes = cached.result;
      }

      if (!streamRes) {
        streamRes = await invoke<StreamResult>('get_stream', {
          song: safeSong,
          autoSave: false,
          forceRefresh: isRetryingSameSong,
        });
        if (reqId !== this.playRequestId) return;
        this.streamCache.set(safeSong.id, { result: streamRes, timestamp: Date.now() });
      }

      if (reqId !== this.playRequestId || this.currentSong?.id !== safeSong.id) return;

      this.isCached = streamRes.is_cached;

      if (this.currentBlobUrl) {
        URL.revokeObjectURL(this.currentBlobUrl);
        this.currentBlobUrl = null;
      }

      if (streamRes.is_cached && streamRes.local_path) {
        this.audio.src = convertFileSrc(streamRes.local_path);
      } else {
        this.audio.src = streamRes.url;
      }
      this.loadedSongId = safeSong.id;

      if (syncStartPosition !== undefined && syncStartPosition > 0) {
        this.audio.currentTime = syncStartPosition;
        this.currentTime = syncStartPosition;
      }

      if (autoPlay) {
        try {
          await this.audio.play();
          if (reqId !== this.playRequestId) return;
          this.isPlaying = true;
          this.isLoading = false;
          this.notifyNativeLoadingState(false);
        } catch (playErr) {
          if (reqId !== this.playRequestId) return;
          console.warn('[Audio Play Promise Rejected]', playErr);
          this.isCached = false;
          this.streamCache.delete(safeSong.id);
          if (this.currentBlobUrl) {
            URL.revokeObjectURL(this.currentBlobUrl);
            this.currentBlobUrl = null;
          }
          const freshRes = await invoke<StreamResult>('get_online_stream', {
            song: safeSong,
            forceRefresh: true,
          });
          if (reqId !== this.playRequestId || this.currentSong?.id !== safeSong.id) return;
          this.streamCache.set(safeSong.id, { result: freshRes, timestamp: Date.now() });
          this.audio.src = freshRes.url;
          this.audio.load();
          this.loadedSongId = safeSong.id;
          if (syncStartPosition !== undefined && syncStartPosition > 0) {
            this.audio.currentTime = syncStartPosition;
          }
          await this.audio.play();
          if (reqId !== this.playRequestId) return;
          this.isPlaying = true;
          this.isLoading = false;
          this.notifyNativeLoadingState(false);
        }
      } else {
        this.audio.pause();
        this.isPlaying = false;
        this.isLoading = false;
        this.notifyNativeLoadingState(false);
      }

      this.syncMediaNotification('state');
      if (!fromSync && this.onPlaybackChange && this.currentSong) {
        this.onPlaybackChange(autoPlay ? 'play' : 'pause', {
          song: this.currentSong,
          context: this.currentContext,
          position: this.currentTime,
        });
      }
    } catch (err) {
      if (reqId === this.playRequestId) {
        console.error('Failed to get stream:', err);
        this.loadedSongId = null;
        this.isLoading = false;
        this.notifyNativeLoadingState(false);
        this.isPlaying = false;
        if (!fromSync && autoPlay) {
          navigationStore.showToastNotification('Could not start track · Tap to retry', 1600, 'error');
        }
      }
    }
  }

  playQueue(
    songs: Song[],
    startIndex = 0,
    context?: { type: PlaybackSourceType; title: string; playlistId?: string }
  ) {
    if (!songs || songs.length === 0) return;
    const validIdx = Math.max(0, Math.min(startIndex, songs.length - 1));
    this.play(
      songs[validIdx],
      {
        type: context?.type ?? 'search',
        title: context?.title ?? 'Queue',
        playlistId: context?.playlistId,
        songs,
      },
      validIdx
    );
  }

  pause(fromSync = false, notify = false) {
    if (!fromSync && this.jamDelegate?.isGuest()) {
      if (this.jamDelegate.onUserToggle?.()) return;
    }
    if (!this.audio) return;
    this.audio.pause();
    this.isPlaying = false;
    if (!fromSync && notify) {
      navigationStore.showToastNotification('Paused', 1100, 'neutral');
    }
    this.scheduleMediaStateSync();
    if (!fromSync && this.onPlaybackChange) {
      this.onPlaybackChange('pause', { position: this.currentTime });
    }
  }

  resume(fromSync = false, notify = false) {
    if (!fromSync && this.jamDelegate?.isGuest()) {
      if (this.jamDelegate.onUserToggle?.()) return;
    }
    if (!this.audio || !this.currentSong) return;
    if (this.loadedSongId !== this.currentSong.id || !this.audio.src || this.audio.readyState === 0) {
      if (!this.isLoading) {
        void this.play(this.currentSong);
      }
      return;
    }
    if (this.audio.error || (this.isLoading && !this.isCached)) {
      this.recoverStreamPlayback(this.currentTime || this.lastKnownPosition);
      return;
    }
    this.audio.play().catch((err) => {
      console.warn('Audio resume failed, recovering stream:', err);
      this.recoverStreamPlayback(this.currentTime || this.lastKnownPosition);
    });
    this.isPlaying = true;
    if (!fromSync && notify) {
      navigationStore.showToastNotification('Playing', 1100, 'neutral');
    }
    this.scheduleMediaStateSync();
    if (!fromSync && this.onPlaybackChange) {
      this.onPlaybackChange('play', {
        song: this.currentSong,
        context: this.currentContext,
        position: this.currentTime,
      });
    }
  }

  togglePlay(notify = true) {
    if (this.isPlaying) {
      this.pause(false, notify);
    } else {
      this.resume(false, notify);
    }
  }

  dismissCurrentSong() {
    this.playRequestId += 1;
    this.clearStallWatchdog();
    if (this.recoveryTimeout) {
      clearTimeout(this.recoveryTimeout);
      this.recoveryTimeout = null;
    }
    this.isRecoveringStream = false;
    this.wasPlayingBeforeInterruption = false;
    this.loadedSongId = null;
    this.notifyNativeLoadingState(false);

    if (this.audio) {
      try {
        this.audio.pause();
        this.audio.removeAttribute('src');
        this.audio.load();
      } catch {
        // ignore audio reset error
      }
    }

    if (this.currentBlobUrl) {
      try {
        URL.revokeObjectURL(this.currentBlobUrl);
      } catch {
        // ignore revoke error
      }
      this.currentBlobUrl = null;
    }

    this.currentSong = null;
    this.isPlaying = false;
    this.isLoading = false;
    this.isCached = false;
    this.isLiked = false;
    this.currentTime = 0;
    this.duration = 0;
    this.lastKnownPosition = 0;
    this.queue = [];
    this.queueIndex = -1;
    this.userQueue = [];
    this.isUserQueuePlaying = false;
    this.showLyrics = false;
    this.lyrics = { synced: null, plain: null };
    this.parsedLyrics = [];
    this.activeLyricIndex = -1;
    this.lastSyncedPlayingState = null;
    this.videoHighlight = null;
    if (this.videoPrefetchTimer) {
      clearTimeout(this.videoPrefetchTimer);
      this.videoPrefetchTimer = null;
    }

    if (typeof window !== 'undefined') {
      if ('mediaSession' in navigator) {
        try {
          navigator.mediaSession.playbackState = 'none';
          navigator.mediaSession.metadata = null;
        } catch {
          // ignore
        }
      }
      try {
        (window as any).AndroidMediaNotification?.stopNotification?.();
      } catch {
        // ignore
      }
    }

    if (!this.jamDelegate?.isGuest() && this.onPlaybackChange) {
      this.onPlaybackChange('pause', { position: 0 });
    }
    this.scheduleDiscordPresenceSync();
  }

  seek(seconds: number, fromSync = false) {
    if (!fromSync && this.jamDelegate?.isGuest()) {
      if (this.jamDelegate.onUserSeek?.(seconds)) return;
    }
    if (!this.audio) return;
    this.audio.currentTime = seconds;
    this.currentTime = seconds;
    this.syncMediaNotification('state');
    if (!fromSync && this.onPlaybackChange) {
      this.onPlaybackChange('seek', { position: seconds });
    }
  }

  setVolume(vol: number) {
    this.volume = Math.max(0, Math.min(1, vol));
    if (this.audio) {
      this.audio.volume = this.volume;
    }
    if (typeof window !== 'undefined') {
      localStorage.setItem('vibes_volume', String(this.volume));
    }
  }

  toggleMute() {
    this.isMuted = !this.isMuted;
    if (this.audio) {
      this.audio.muted = this.isMuted;
    }
    if (typeof window !== 'undefined') {
      localStorage.setItem('vibes_muted', String(this.isMuted));
    }
    navigationStore.showToastNotification(this.isMuted ? 'Muted' : 'Unmuted', 1100, 'neutral');
  }

  async toggleLike() {
    if (!this.currentSong) return;
    const song = this.currentSong;
    const optimistic = !this.isLiked;
    this.isLiked = optimistic;
    try {
      const confirmed = await likedStore.toggleLike(song);
      if (this.currentSong?.id === song.id) {
        this.isLiked = confirmed;
      }
    } catch {
      if (this.currentSong?.id === song.id) {
        this.isLiked = !optimistic;
      }
    }
  }

  async toggleDownload() {
    if (!this.currentSong || this.isDownloading) return;

    if (this.isCached || savedStore.isSaved(this.currentSong.id)) {
      try {
        await invoke('delete_cache', { id: this.currentSong.id });
        this.isCached = false;
        await savedStore.refresh();
        navigationStore.showToastNotification('Removed download', 1300, 'neutral');
      } catch (err) {
        console.error('Failed to remove cache:', err);
        navigationStore.showToastNotification('Remove failed', 1500, 'error');
      }
      return;
    }

    this.isDownloading = true;
    try {
      await invoke('download_song', { song: this.currentSong });
      this.isCached = true;
      await savedStore.refresh();
      navigationStore.showToastNotification('Saved offline', 1500, 'accent');
    } catch (err) {
      console.error('Failed to download song:', err);
      navigationStore.showToastNotification('Download failed', 1600, 'error');
    } finally {
      this.isDownloading = false;
    }
  }

  addToUserQueue(song: Song) {
    if (this.jamDelegate?.isGuest()) {
      if (this.jamDelegate.onUserAddQueue?.(song)) return;
    }
    if (!this.currentSong) {
      this.play(song);
      return;
    }
    this.userQueue.push(song);
    this.prefetchStream(song);
  }

  addToQueue(song: Song) {
    this.addToUserQueue(song);
  }

  playNext(song: Song) {
    if (this.jamDelegate?.isGuest()) {
      if (this.jamDelegate.onUserAddQueue?.(song)) return;
    }
    if (!this.currentSong) {
      this.play(song);
      return;
    }
    const existingIdx = this.userQueue.findIndex((s) => s.id === song.id);
    if (existingIdx !== -1) {
      this.userQueue.splice(existingIdx, 1);
    }
    this.userQueue.unshift(song);
    this.prefetchStream(song);
  }

  removeFromUserQueue(index: number) {
    if (index >= 0 && index < this.userQueue.length) {
      this.userQueue.splice(index, 1);
      navigationStore.showToastNotification('Removed from queue', 1200, 'neutral');
    }
  }

  playFromUserQueue(index: number) {
    if (index >= 0 && index < this.userQueue.length) {
      const song = this.userQueue.splice(index, 1)[0];
      if (song) {
        this.play(song, undefined, undefined, false, undefined, true, true);
      }
    }
  }

  setQueueFromSync(newQueue: Song[], newIndex: number) {
    this.queue = newQueue;
    this.queueIndex = newIndex;
  }

  async next(notify = true) {
    if (this.jamDelegate?.isGuest()) {
      if (this.jamDelegate.onUserNext?.()) {
        if (notify) navigationStore.showToastNotification('Next track', 1200, 'neutral');
        return;
      }
    }

    // 1. If user has explicit queued songs, play the next one!
    if (this.userQueue.length > 0) {
      const nextSong = this.userQueue.shift();
      if (nextSong) {
        if (notify) navigationStore.showToastNotification('Next track', 1200, 'neutral');
        this.play(nextSong, undefined, undefined, false, undefined, true, true);
        return;
      }
    }

    const songBeforeAwait = this.currentSong?.id;

    // If playing from search and similar queue is still loading, await the initial recommendations
    if (this.currentContext.type === 'search' && this.queue.length <= 1 && this.similarPromise) {
      await this.similarPromise;
      if (this.currentSong?.id !== songBeforeAwait) return;
    }

    if (this.queue.length === 0) {
      if (notify) navigationStore.showToastNotification('End of queue', 1200, 'neutral');
      return;
    }

    if (this.isShuffle) {
      if (this.queue.length === 1) {
        this.seek(0);
        this.audio?.play();
        if (notify) navigationStore.showToastNotification('Restarted', 1100, 'neutral');
        return;
      }
      let nextIdx = Math.floor(Math.random() * this.queue.length);
      if (nextIdx === this.queueIndex) {
        nextIdx = (nextIdx + 1) % this.queue.length;
      }
      if (notify) navigationStore.showToastNotification('Next track', 1200, 'neutral');
      this.play(this.queue[nextIdx]);
    } else if (this.queueIndex < this.queue.length - 1) {
      if (this.currentContext.type === 'search' && this.queueIndex >= this.queue.length - 3) {
        this.loadMoreSimilar();
      }
      if (notify) navigationStore.showToastNotification('Next track', 1200, 'neutral');
      this.play(this.queue[this.queueIndex + 1]);
    } else if (this.currentContext.type === 'search' && this.similarContinuationToken) {
      await this.loadMoreSimilar();
      if (this.currentSong?.id !== songBeforeAwait) return;
      if (this.queueIndex < this.queue.length - 1) {
        if (notify) navigationStore.showToastNotification('Next track', 1200, 'neutral');
        this.play(this.queue[this.queueIndex + 1]);
      } else if (notify) {
        navigationStore.showToastNotification('End of queue', 1200, 'neutral');
      }
    } else if (notify) {
      navigationStore.showToastNotification('End of queue', 1200, 'neutral');
    }
  }

  prev(notify = true) {
    if (this.jamDelegate?.isGuest()) {
      if (this.jamDelegate.onUserPrev?.()) {
        if (notify) navigationStore.showToastNotification('Previous track', 1200, 'neutral');
        return;
      }
    }
    if (this.currentTime > 3) {
      this.seek(0);
      if (notify) navigationStore.showToastNotification('Restarted', 1100, 'neutral');
      return;
    }
    if (this.isUserQueuePlaying) {
      this.isUserQueuePlaying = false;
      if (this.queueIndex >= 0 && this.queueIndex < this.queue.length) {
        if (notify) navigationStore.showToastNotification('Previous track', 1200, 'neutral');
        this.play(this.queue[this.queueIndex]);
        return;
      }
      this.seek(0);
      if (notify) navigationStore.showToastNotification('At start', 1100, 'neutral');
      return;
    }
    if (this.isShuffle && this.queue.length > 1) {
      let prevIdx = Math.floor(Math.random() * this.queue.length);
      if (prevIdx === this.queueIndex) {
        prevIdx = (prevIdx + this.queue.length - 1) % this.queue.length;
      }
      if (notify) navigationStore.showToastNotification('Previous track', 1200, 'neutral');
      this.play(this.queue[prevIdx]);
    } else if (this.currentContext.type === 'search' && this.queueIndex <= 0 && this.searchPlayHistory.length > 0) {
      const prevSong = this.searchPlayHistory.pop();
      if (prevSong) {
        if (notify) navigationStore.showToastNotification('Previous track', 1200, 'neutral');
        this.play(prevSong, undefined, undefined, false, undefined, true, false, true);
      }
    } else if (this.queueIndex > 0) {
      if (notify) navigationStore.showToastNotification('Previous track', 1200, 'neutral');
      this.play(this.queue[this.queueIndex - 1]);
    } else {
      this.seek(0);
      if (notify) navigationStore.showToastNotification('At start', 1100, 'neutral');
    }
  }

  private handleSongEnd() {
    // Automatic download only happens when the complete song has been listened to
    if (
      !this.autoCachedCurrent &&
      settings.autoSave &&
      !this.isCached &&
      this.currentSong &&
      (this.duration <= 5 || this.listenedSeconds >= Math.min(this.duration * 0.8, Math.max(10, this.duration - 4)))
    ) {
      this.autoCachedCurrent = true;
      invoke('trigger_auto_cache', { song: this.currentSong }).catch(() => {});
    }

    if (this.sleepTimerMode === 'end_of_track') {
      this.clearSleepTimer();
      this.pause();
      navigationStore.showToastNotification('Sleep timer paused playback', 2000, 'neutral');
      return;
    }

    if (this.jamDelegate?.isGuest()) {
      // Guest lets Host orchestrate track progression
      return;
    }
    if (this.repeatMode === 'one') {
      this.seek(0);
      this.audio?.play().catch(() => {});
      this.isPlaying = true;
      if (this.onPlaybackChange && this.currentSong) {
        this.onPlaybackChange('play', {
          song: this.currentSong,
          context: this.currentContext,
          position: 0,
        });
      }
    } else {
      this.next(false);
    }
  }

  toggleRepeat() {
    if (this.repeatMode === 'off') this.repeatMode = 'one';
    else if (this.repeatMode === 'one') this.repeatMode = 'shuffle';
    else this.repeatMode = 'off';
    const mode = this.repeatMode;
    navigationStore.showToastNotification(
      mode === 'one' ? 'Repeat one' : mode === 'shuffle' ? 'Shuffle on' : 'Loop off',
      1300,
      mode === 'off' ? 'neutral' : 'accent'
    );
    if (typeof window !== 'undefined') {
      setTimeout(() => {
        localStorage.setItem('vibes_repeat_mode', mode);
        localStorage.setItem('vibes_shuffle', String(mode === 'shuffle'));
      }, 0);
    }
  }

  toggleShuffle() {
    this.repeatMode = this.repeatMode === 'shuffle' ? 'off' : 'shuffle';
    const mode = this.repeatMode;
    navigationStore.showToastNotification(
      mode === 'shuffle' ? 'Shuffle on' : 'Shuffle off',
      1300,
      mode === 'shuffle' ? 'accent' : 'neutral'
    );
    if (typeof window !== 'undefined') {
      setTimeout(() => {
        localStorage.setItem('vibes_repeat_mode', mode);
        localStorage.setItem('vibes_shuffle', String(mode === 'shuffle'));
      }, 0);
    }
  }

  private initMediaBridge() {
    if (typeof window === 'undefined') return;

    // Direct bridge for Native Android MediaSession and Notification controls
    (window as any).__onAndroidMediaAction = (action: string, arg?: number) => {
      if (action === 'play') {
        if (!this.isPlaying) this.togglePlay(false);
      } else if (action === 'pause') {
        if (this.isPlaying) this.togglePlay(false);
      } else if (action === 'toggle') {
        this.togglePlay(false);
      } else if (action === 'next') {
        this.next(false);
      } else if (action === 'prev') {
        this.prev(false);
      } else if (action === 'seek' && typeof arg === 'number') {
        this.seek(arg);
      }
    };

    // Standard web navigator.mediaSession (Supports Windows SMTC & desktop media hotkeys)
    if ('mediaSession' in navigator) {
      try {
        navigator.mediaSession.setActionHandler('play', () => {
          if (!this.isPlaying) this.togglePlay(false);
        });
        navigator.mediaSession.setActionHandler('pause', () => {
          if (this.isPlaying) this.togglePlay(false);
        });
        navigator.mediaSession.setActionHandler('previoustrack', () => {
          this.prev(false);
        });
        navigator.mediaSession.setActionHandler('nexttrack', () => {
          this.next(false);
        });
        navigator.mediaSession.setActionHandler('seekto', (details) => {
          if (details.seekTime !== undefined) {
            this.seek(details.seekTime);
          }
        });
      } catch (e) {
        console.warn('Navigator mediaSession registration error:', e);
      }
    }
  }


  fetchLyrics(safeSong: Song) {
    this.isLoadingLyrics = true;
    const durSecs = safeSong.duration ? parseDurationToSeconds(safeSong.duration) : null;
    const durationParam = durSecs && durSecs > 0 ? durSecs : null;
    invoke<{ synced: string | null; plain: string | null }>('get_song_lyrics', {
      title: safeSong.title,
      artist: safeSong.artist,
      durationSecs: durationParam
    }).then(res => {
      if (this.currentSong?.id === safeSong.id) {
        this.lyrics = res;
        if (res.synced) {
          this.parsedLyrics = this.parseLyrics(res.synced);
          this.refineVideoHighlightFromLyrics(safeSong.id);
        }
      }
      this.isLoadingLyrics = false;
    }).catch(err => {
      console.log('Lyrics not found:', err);
      this.isLoadingLyrics = false;
    });
  }

  private findChorusWindowFromLyrics(durationSecs: number): number | null {
    if (!this.parsedLyrics || this.parsedLyrics.length < 6) return null;
    const freq = new Map<string, number[]>();
    for (const line of this.parsedLyrics) {
      const norm = line.text
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      if (norm.length < 8) continue;
      const list = freq.get(norm) ?? [];
      list.push(line.time);
      freq.set(norm, list);
    }
    const maxWindow = durationSecs > 25 ? durationSecs * 0.78 : Infinity;
    const minWindow = durationSecs > 25 ? Math.max(8, durationSecs * 0.16) : 8;
    let bestTime: number | null = null;
    let bestRepeats = 1;
    for (const times of freq.values()) {
      if (times.length <= bestRepeats) continue;
      // Pick first occurrence well inside main song body
      const candidate = times.find((t) => t >= minWindow && t <= maxWindow) ?? times[0];
      if (candidate >= 6) {
        bestRepeats = times.length;
        bestTime = candidate;
      }
    }
    return bestTime;
  }

  private applyChorusRefinement(h: SongVideoHighlight | null): SongVideoHighlight | null {
    if (!h || h.source !== 'mid') return h;
    const chorusStart = this.findChorusWindowFromLyrics(h.duration_secs);
    if (chorusStart === null) return h;
    const clipLen = Math.min(14, Math.max(6, h.duration_secs - 4));
    const clampedStart = Math.max(3, Math.min(chorusStart, Math.max(3, h.duration_secs - clipLen - 2)));
    return {
      ...h,
      start_secs: clampedStart,
      end_secs: Math.min(Math.max(clampedStart + 5, h.duration_secs - 1.5), clampedStart + clipLen),
      source: 'chorus'
    };
  }

  private refineVideoHighlightFromLyrics(songId: string) {
    if (!this.videoHighlight || this.videoHighlight.song_id !== songId) return;
    if (this.videoHighlight.source !== 'mid') return;
    const refined = this.applyChorusRefinement(this.videoHighlight);
    if (refined && refined.source === 'chorus') {
      this.videoHighlight = refined;
      this.videoHighlightCache.set(songId, { data: refined, ts: Date.now() });
    }
  }

  async ensureVideoHighlightLoaded(targetSong?: Song): Promise<void> {
    const song = targetSong ?? this.currentSong;
    if (!song || !song.id || !settings.experimentalUi || settings.videoQuality === 'off') {
      if (this.currentSong?.id === song?.id && settings.videoQuality === 'off') {
        this.videoHighlight = null;
      }
      return;
    }
    if (typeof navigator !== 'undefined' && !navigator.onLine) return;

    const cached = this.videoHighlightCache.get(song.id);
    if (cached && Date.now() - cached.ts < 90 * 60 * 1000) {
      if (this.currentSong?.id === song.id) {
        this.videoHighlight = this.applyChorusRefinement(cached.data);
      }
      return;
    }

    let req = this.pendingVideoHighlight.get(song.id);
    if (!req) {
      if (this.currentSong?.id === song.id) {
        this.isLoadingVideoHighlight = true;
      }
      req = invoke<SongVideoHighlight | null>('resolve_song_video_highlight', {
        songId: song.id,
        title: song.title,
        artist: song.artist
      })
        .then((res) => {
          const normalized = res ?? null;
          if (this.videoHighlightCache.size >= 40) {
            const oldest = this.videoHighlightCache.keys().next().value;
            if (oldest) this.videoHighlightCache.delete(oldest);
          }
          this.videoHighlightCache.set(song.id, { data: normalized, ts: Date.now() });
          this.pendingVideoHighlight.delete(song.id);
          return normalized;
        })
        .catch(() => {
          this.pendingVideoHighlight.delete(song.id);
          return null;
        });
      this.pendingVideoHighlight.set(song.id, req);
    }

    try {
      const res = await req;
      if (this.currentSong?.id === song.id) {
        this.videoHighlight = this.applyChorusRefinement(res);
      }
    } finally {
      if (this.currentSong?.id === song.id) {
        this.isLoadingVideoHighlight = false;
      }
    }
  }

  private armStallWatchdog() {
    if (this.stalledCheckTimer) return;
    const stallDelayMs = this.streamNeedsRefreshOnStall ? 1200 : 4500;
    this.stalledCheckTimer = setTimeout(() => {
      this.stalledCheckTimer = null;
      if (this.currentSong && !this.isCached && (this.isLoading || this.streamNeedsRefreshOnStall) && (this.isPlaying || this.wasPlayingBeforeInterruption)) {
        const resumeAt = this.currentTime > 0 ? this.currentTime : this.lastKnownPosition;
        console.warn(`[Audio Watchdog] Stream stalled for ${stallDelayMs}ms. Initiating auto-recovery at`, resumeAt);
        this.wasPlayingBeforeInterruption = true;
        this.recoverStreamPlayback(resumeAt);
      }
    }, stallDelayMs);
  }

  private handleNetworkReconnected() {
    console.log('[Player Network] Network reconnected / switched');
    this.recoveryAttempts = 0;
    if (this.recoveryTimeout) {
      clearTimeout(this.recoveryTimeout);
      this.recoveryTimeout = null;
    }

    if (this.currentSong && !this.isCached) {
      // YouTube CDN URLs are bound to client IP; clear stale cached URLs across network swaps
      this.streamCache.clear();
      invoke('invalidate_stream', { videoId: this.currentSong.id }).catch(() => {});

      const stalledOrInterrupted =
        this.isLoading ||
        this.wasPlayingBeforeInterruption ||
        Boolean(this.audio?.error) ||
        (this.isPlaying && this.audio !== null && this.audio.readyState < 3);

      if (stalledOrInterrupted) {
        const resumeAt = this.currentTime > 0 ? this.currentTime : this.lastKnownPosition;
        console.log('[Player Network] Auto-recovering interrupted stream at position', resumeAt);
        this.wasPlayingBeforeInterruption = true;
        void this.recoverStreamPlayback(resumeAt);
      } else if (this.isPlaying) {
        // Keep playing seamlessly from remaining buffer; fast-refresh if range fetches fail on new IP
        this.streamNeedsRefreshOnStall = true;
      }
    }

    if (this.currentSong && !this.lyrics.synced && !this.lyrics.plain) {
      this.fetchLyrics(this.currentSong);
    }
  }

  private clearStallWatchdog() {
    if (this.stalledCheckTimer) {
      clearTimeout(this.stalledCheckTimer);
      this.stalledCheckTimer = null;
    }
  }

  async recoverStreamPlayback(forcedPosition?: number) {
    if (!this.currentSong) return;
    if (this.isRecoveringStream) return;
    if (this.recoveryAttempts >= this.MAX_RECOVERY_ATTEMPTS) {
      console.warn(`[Stream Recovery] Stopped after ${this.MAX_RECOVERY_ATTEMPTS} failed attempts for "${this.currentSong.title}"`);
      this.isLoading = false;
      this.isPlaying = false;
      this.wasPlayingBeforeInterruption = false;
      return;
    }
    this.isRecoveringStream = true;
    this.recoveryAttempts++;
    this.notifyNativeLoadingState(true);

    const song = this.currentSong;
    const resumePos = forcedPosition !== undefined && forcedPosition >= 0
      ? forcedPosition
      : (this.currentTime > 0 ? this.currentTime : this.lastKnownPosition);

    console.log(`[Stream Recovery] Recovering "${song.title}" from ${resumePos.toFixed(2)}s`);
    this.isLoading = true;
    this.clearStallWatchdog();

    // Invalidate stale in-memory stream URLs
    this.streamNeedsRefreshOnStall = false;
    this.streamCache.delete(song.id);
    try {
      await invoke('invalidate_stream', { videoId: song.id }).catch(() => {});
    } catch (_) {}

    try {
      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        console.warn('[Stream Recovery] Device currently offline. Auto-recovery will fire upon reconnection.');
        this.recoveryAttempts = Math.max(0, this.recoveryAttempts - 1);
        this.isRecoveringStream = false;
        this.wasPlayingBeforeInterruption = true;
        return;
      }

      const freshRes = await invoke<StreamResult>('get_online_stream', {
        song,
        forceRefresh: true
      });

      if (!freshRes || !freshRes.url) {
        throw new Error('No stream URL received');
      }

      if (this.currentSong?.id !== song.id) {
        this.isRecoveringStream = false;
        return;
      }

      this.streamCache.set(song.id, { result: freshRes, timestamp: Date.now() });
      this.isCached = freshRes.is_cached;

      if (this.currentBlobUrl) {
        URL.revokeObjectURL(this.currentBlobUrl);
        this.currentBlobUrl = null;
      }

      if (!this.audio) {
        this.isRecoveringStream = false;
        return;
      }

      this.audio.src = freshRes.url;
      if (resumePos > 0) {
        try {
          this.audio.currentTime = resumePos;
          this.currentTime = resumePos;
          this.lastKnownPosition = resumePos;
        } catch (_) {}
      }

      const onCanPlay = async () => {
        this.audio?.removeEventListener('canplay', onCanPlay);
        try {
          if (this.audio && resumePos > 0 && Math.abs(this.audio.currentTime - resumePos) > 1.5) {
            this.audio.currentTime = resumePos;
          }
          await this.audio?.play();
          this.isPlaying = true;
          this.isLoading = false;
          this.isRecoveringStream = false;
          this.wasPlayingBeforeInterruption = false;
          this.syncMediaNotification('state');
          console.log(`[Stream Recovery Success] Resumed "${song.title}" at ${resumePos.toFixed(2)}s`);
        } catch (err) {
          console.warn('[Stream Recovery Playback Failed]', err);
          this.isRecoveringStream = false;
          this.scheduleStreamRecoveryRetry(resumePos);
        }
      };

      this.audio.addEventListener('canplay', onCanPlay, { once: true });
      this.audio.load();

      // Fallback timer if canplay doesn't fire within 4.5s
      setTimeout(async () => {
        if (this.isRecoveringStream && this.currentSong?.id === song.id) {
          this.audio?.removeEventListener('canplay', onCanPlay);
          try {
            if (this.audio) {
              if (resumePos > 0) this.audio.currentTime = resumePos;
              await this.audio.play();
              this.isPlaying = true;
              this.isLoading = false;
              this.isRecoveringStream = false;
              this.wasPlayingBeforeInterruption = false;
              this.syncMediaNotification('state');
            }
          } catch (_) {
            this.isRecoveringStream = false;
            this.scheduleStreamRecoveryRetry(resumePos);
          }
        }
      }, 4500);

    } catch (err) {
      console.error('[Stream Recovery Error]', err);
      this.isRecoveringStream = false;
      this.scheduleStreamRecoveryRetry(resumePos);
    }
  }

  private scheduleStreamRecoveryRetry(targetPos: number) {
    if (this.recoveryTimeout) clearTimeout(this.recoveryTimeout);
    const delay = Math.min(8000, 1800 * Math.max(1, this.recoveryAttempts));
    this.recoveryTimeout = setTimeout(() => {
      if (this.currentSong && (this.isPlaying || this.wasPlayingBeforeInterruption || this.isLoading)) {
        this.recoverStreamPlayback(targetPos);
      } else {
        this.notifyNativeLoadingState(false);
      }
    }, delay);
  }

  private notifyNativeLoadingState(loading: boolean) {
    if (typeof window === 'undefined') return;
    try {
      (window as any).AndroidMediaNotification?.setTrackLoading?.(loading);
    } catch (_) {}
  }

  private scheduleMediaStateSync() {
    if (typeof window === 'undefined') return;
    if (this.stateSyncTimer) {
      clearTimeout(this.stateSyncTimer);
    }
    // Defer notification/MediaSession IPC slightly so Play/Pause animation frames launch uncontended
    this.stateSyncTimer = setTimeout(() => {
      this.stateSyncTimer = null;
      const now = performance.now();
      if (this.lastSyncedPlayingState === this.isPlaying && now - this.lastSyncedStateAt < 180) {
        return;
      }
      this.syncMediaNotification('state');
    }, 45);
  }

  syncMediaNotification(type: 'metadata' | 'state') {
    if (typeof window === 'undefined' || !this.currentSong) return;

    if (type === 'state') {
      this.lastSyncedPlayingState = this.isPlaying;
      this.lastSyncedStateAt = performance.now();
      if ('mediaSession' in navigator) {
        try {
          navigator.mediaSession.playbackState = this.isPlaying ? 'playing' : 'paused';
        } catch (_) {}
      }
      const bridge = (window as any).AndroidMediaNotification;
      if (bridge) {
        try {
          bridge.updatePlaybackState(this.isPlaying, this.currentTime || 0);
        } catch (err) {
          console.error('[AndroidMediaBridge] Notification state update failed:', err);
        }
      }
      this.scheduleDiscordPresenceSync();
      return;
    }

    let durationSec = this.duration || 0;
    if (!durationSec && this.currentSong.duration) {
      durationSec = parseDurationToSeconds(this.currentSong.duration);
    }

    const cleanTitle = (() => {
      if (!this.currentSong) return 'Vibes';
      const t = (this.currentSong.title || '').trim();
      if (t.includes(' - ')) {
        const parts = t.split(' - ');
        if (parts.length === 2 && parts[1].trim()) return parts[1].trim();
      }
      return t || 'Vibes';
    })();

    const cleanArtist = this.currentSong
      ? cleanArtistName(this.currentSong.artist, this.currentSong.title, this.currentSong.album) || 'Playing music'
      : '';

    const localThumbPath = this.currentSong
      ? savedStore.getLocalThumbPath(this.currentSong.id, this.currentSong.thumb)
      : null;
    const localThumbAsset =
      localThumbPath && typeof window !== 'undefined' && (window as any).__TAURI_INTERNALS__
        ? convertFileSrc(localThumbPath)
        : null;

    const candidates = this.currentSong
      ? getHighQualityThumbCandidates(this.currentSong.thumb, this.currentSong.id, true, localThumbAsset)
      : [];
    const thumbUrl = (candidates && candidates.length > 0 ? candidates[0] : this.currentSong?.thumb) || '';
    const nativeThumbUrl = localThumbPath
      ? (localThumbPath.startsWith('/') ? localThumbPath : `file://${localThumbPath}`)
      : thumbUrl;

    // 1. Sync standard navigator.mediaSession
    if ('mediaSession' in navigator) {
      try {
        navigator.mediaSession.metadata = new MediaMetadata({
          title: cleanTitle,
          artist: cleanArtist,
          album: this.currentSong.album || cleanArtist || 'Vibes',
          artwork: candidates.length > 0
            ? candidates.map((src) => ({ src, sizes: '512x512', type: 'image/jpeg' }))
            : (thumbUrl ? [{ src: thumbUrl, sizes: '512x512', type: 'image/jpeg' }] : [])
        });
        navigator.mediaSession.playbackState = this.isPlaying ? 'playing' : 'paused';
      } catch (_) {}
    }

    // 2. Sync native Android Foreground Media Notification & MediaSession
    const bridge = (window as any).AndroidMediaNotification;
    if (bridge) {
      try {
        this.lastSyncedPlayingState = this.isPlaying;
        this.lastSyncedStateAt = performance.now();
        bridge.updateMetadata(
          cleanTitle,
          cleanArtist,
          nativeThumbUrl,
          durationSec
        );
        bridge.updatePlaybackState(this.isPlaying, this.currentTime || 0);
      } catch (err) {
        console.error('[AndroidMediaBridge] Notification update failed:', err);
      }
    }

    this.scheduleDiscordPresenceSync();
  }

  setSleepTimerMinutes(minutes: number | null) {
    this.clearSleepTimer(true);
    if (!minutes || minutes <= 0) {
      navigationStore.showToastNotification('Sleep timer off', 1300, 'neutral');
      return;
    }
    this.sleepTimerMode = 'minutes';
    this.sleepTimerEndsAt = Date.now() + minutes * 60_000;
    this.sleepTimerRemainingSecs = minutes * 60;
    this.sleepFadeApplied = false;
    this.sleepBaseVolume = this.volume;
    navigationStore.showToastNotification(`Sleep timer: ${minutes}m`, 1500, 'accent');

    this.sleepTimerInterval = setInterval(() => {
      if (!this.sleepTimerEndsAt) {
        this.clearSleepTimer(true);
        return;
      }
      const remMs = this.sleepTimerEndsAt - Date.now();
      if (remMs <= 0) {
        this.clearSleepTimer(false);
        this.pause();
        if (this.audio && this.sleepBaseVolume !== null) {
          this.audio.volume = this.isMuted ? 0 : this.sleepBaseVolume;
        }
        this.sleepBaseVolume = null;
        navigationStore.showToastNotification('Sleep timer paused playback', 2200, 'neutral');
        return;
      }
      this.sleepTimerRemainingSecs = Math.ceil(remMs / 1000);
      // Smooth 4-second volume fade-out right before sleep timer expires
      if (remMs <= 4000 && this.audio && !this.isMuted && this.sleepBaseVolume !== null) {
        this.sleepFadeApplied = true;
        this.audio.volume = Math.max(0, this.sleepBaseVolume * (remMs / 4000));
      }
    }, 500);
  }

  setSleepTimerEndOfTrack() {
    this.clearSleepTimer(true);
    this.sleepTimerMode = 'end_of_track';
    this.sleepTimerEndsAt = null;
    this.sleepTimerRemainingSecs = 0;
    navigationStore.showToastNotification('Sleep timer: End of track', 1600, 'accent');
  }

  clearSleepTimer(restoreVolume = true) {
    if (this.sleepTimerInterval) {
      clearInterval(this.sleepTimerInterval);
      this.sleepTimerInterval = null;
    }
    this.sleepTimerMode = 'off';
    this.sleepTimerEndsAt = null;
    this.sleepTimerRemainingSecs = 0;
    if (restoreVolume && this.sleepFadeApplied && this.audio && this.sleepBaseVolume !== null) {
      this.audio.volume = this.isMuted ? 0 : this.sleepBaseVolume;
    }
    this.sleepFadeApplied = false;
    if (restoreVolume) {
      this.sleepBaseVolume = null;
    }
  }

  scheduleDiscordPresenceSync() {
    if (typeof window === 'undefined' || !(window as any).__TAURI_INTERNALS__) return;
    if (this.discordSyncTimer) clearTimeout(this.discordSyncTimer);
    this.discordSyncTimer = setTimeout(() => {
      this.discordSyncTimer = null;
      void this.pushDiscordPresence();
    }, 180);
  }

  private async pushDiscordPresence() {
    if (typeof window === 'undefined' || !(window as any).__TAURI_INTERNALS__) return;
    // Skip on mobile platforms
    if ((window as any).AndroidMediaNotification) return;

    if (!settings.discordRpcEnabled || !this.currentSong) {
      try {
        await invoke('discord_clear_presence');
        settings.discordStatusText = settings.discordRpcEnabled ? 'Idle' : 'Off';
      } catch {}
      return;
    }

    let durationSec = this.duration || 0;
    if (!durationSec && this.currentSong.duration) {
      durationSec = parseDurationToSeconds(this.currentSong.duration);
    }
    const cleanTitle = (this.currentSong.title || 'Vibes').trim();
    const cleanArtist = cleanArtistName(
      this.currentSong.artist,
      this.currentSong.title,
      this.currentSong.album
    );
    const jamInfo = this.discordJamInfoProvider?.() ?? { code: null, peerCount: 0, jamUrl: null };
    const thumbUrl = (this.currentSong.thumb || '').startsWith('http')
      ? this.currentSong.thumb
      : null;

    try {
      const res = await invoke<{ supported: boolean; connected: boolean; configured: boolean; message: string }>(
        'discord_update_presence',
        {
          payload: {
            enabled: true,
            client_id: settings.discordClientId.trim() || null,
            title: cleanTitle,
            artist: cleanArtist,
            album: this.currentSong.album || null,
            thumb_url: thumbUrl,
            is_playing: this.isPlaying,
            elapsed_secs: Math.max(0, this.currentTime || 0),
            duration_secs: Math.max(0, durationSec),
            jam_code: jamInfo.code,
            jam_url: jamInfo.jamUrl,
            peer_count: jamInfo.peerCount || null,
            app_url: 'https://github.com/UnityNimit/Vibes',
          },
        }
      );
      if (res?.supported) {
        settings.discordStatusText = res.message || (res.connected ? 'Connected' : 'Disconnected');
      }
    } catch {}
  }
}

export const player = new PlayerState();
