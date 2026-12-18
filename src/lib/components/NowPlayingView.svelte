<script lang="ts">
  import { onMount } from 'svelte';
  import { invoke } from '@tauri-apps/api/core';
  import { isMobile } from '../platform';
  import { player } from '../player.svelte';
  import { settings, THEMES } from '../settings.svelte';
  import { renderLyricCard } from '../shareCards';
  import { extractSpotifyLyricsColor } from '../dominantColor';
  import ShareCardModal from './ShareCardModal.svelte';
  import { playlistStore } from '../playlistStore.svelte';
  import { likedStore } from '../likedStore.svelte';
  import { savedStore } from '../savedStore.svelte';
  import { formatTime, formatToastLabel, MAX_PLAYLIST_NAME_LENGTH } from '../utils';
  import { navigationStore } from '../navigationStore.svelte';
  import { jamStore } from '../jamStore.svelte';
  import { copyTextWithFallback } from '../clipboard';
  import { mobilePlayerMorph } from '../mobilePlayerMorph';
  import { clamp, evaluateCriticalSpring } from '../spring';
  import { songContextMenu } from '../songContextMenuStore.svelte';
  import { popItem } from '../popAction';
  import TrackImage from './TrackImage.svelte';
  import PlayingEqualizer from './PlayingEqualizer.svelte';
  import RepeatIcon from './RepeatIcon.svelte';
  import PlayPauseIcon from './PlayPauseIcon.svelte';
  import HeartIcon from './HeartIcon.svelte';
  import DownloadIcon from './DownloadIcon.svelte';
  import PrevIcon from './PrevIcon.svelte';
  import NextIcon from './NextIcon.svelte';
  import BackIcon from './BackIcon.svelte';
  import WaveProgressBar from './WaveProgressBar.svelte';
  import AmbientVideoBackdrop from './AmbientVideoBackdrop.svelte';
  import type { SearchPage, Song } from '../types';

  interface Props {
    onClose?: () => void;
    isVisible?: boolean;
  }

  let { onClose, isVisible = true }: Props = $props();

  let isMobileView = $state(isMobile());

  type RightPanelMode = 'similar' | 'collection';

  let hasCollectionContext = $derived(player.currentContext.type !== 'search');

  let mobileDrawer = $state<RightPanelMode | null>(null);
  let swipeMountingDrawer = $state<RightPanelMode | null>(null);
  let showMobilePlaylistMenu = $state(false);
  let isCreatingPlaylist = $state(false);
  let newPlaylistInput = $state('');
  let isMobileMorphSettled = $state(false);
  let lyricShareOpen = $state(false);
  let lyricShareBlob = $state<Blob | null>(null);
  let lyricShareGenerating = $state(false);
  let showSleepTimerMenu = $state(false);
  let isStartingInstantJam = $state(false);
  let lyricsBgColor = $state('#262834');
  let lyricsColorReqId = 0;
  let isMobileVideoCameoActive = $state(false);
  let isDesktopVideoCameoActive = $state(false);

  let spotifyLyricsOpen = $derived(settings.experimentalUi && player.showLyrics && isVisible);
  let hideMobileHeroArt = $derived(
    settings.experimentalUi &&
      isVisible &&
      isMobileMorphSettled &&
      !player.showLyrics &&
      mobileDrawer === null &&
      isMobileVideoCameoActive
  );
  let hideDesktopHeroArt = $derived(
    settings.experimentalUi && isVisible && !player.showLyrics && isDesktopVideoCameoActive
  );

  // Precompute dominant cover-art color whenever the track changes so Spotify Lyrics open instantly
  $effect(() => {
    const song = player.currentSong;
    if (!song) return;
    const reqId = ++lyricsColorReqId;
    const localThumb = savedStore.getLocalThumbAssetUrl(song.id, song.thumb);
    void extractSpotifyLyricsColor(song.id, song.thumb, localThumb, `${song.title} ${song.artist}`).then(
      (hex) => {
        if (reqId === lyricsColorReqId && hex) {
          lyricsBgColor = hex;
        }
      }
    );
  });

  const sleepTimerLabel = $derived.by(() => {
    if (player.sleepTimerMode === 'end_of_track') return 'Track';
    if (player.sleepTimerMode === 'minutes' && player.sleepTimerRemainingSecs > 0) {
      const m = Math.floor(player.sleepTimerRemainingSecs / 60);
      const s = player.sleepTimerRemainingSecs % 60;
      return `${m}:${String(s).padStart(2, '0')}`;
    }
    return 'Sleep';
  });

  async function handleInstantJam() {
    if (isStartingInstantJam) return;
    if (jamStore.status === 'connected' && jamStore.roomCode) {
      navigationStore.recordTab('jam');
      return;
    }
    isStartingInstantJam = true;
    try {
      const code = await jamStore.startHostFromUi();
      if (code) {
        await copyTextWithFallback(jamStore.getShareUrl(code));
        navigationStore.showToastNotification(`Jam ${code} live · link copied`, 2000, 'accent');
      }
    } finally {
      isStartingInstantJam = false;
    }
  }

  function pickShareLyricText(): string {
    if (player.parsedLyrics.length > 0) {
      const activeIdx = player.activeLyricIndex;
      if (activeIdx >= 0 && player.parsedLyrics[activeIdx]?.text.trim()) {
        return player.parsedLyrics[activeIdx].text.trim();
      }
      for (let i = Math.max(0, activeIdx); i < player.parsedLyrics.length; i++) {
        const t = player.parsedLyrics[i]?.text.trim();
        if (t) return t;
      }
      const first = player.parsedLyrics.find((l) => l.text.trim());
      if (first) return first.text.trim();
    }
    if (player.lyrics.plain) {
      const lines = player.lyrics.plain
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l.length > 2 && !l.startsWith('['));
      if (lines.length > 0) {
        return lines.slice(0, lines[0].length < 28 && lines[1] ? 2 : 1).join(' ');
      }
    }
    return cleanTitle || player.currentSong?.title || 'Listening on Vibes';
  }

  function handleShareButton() {
    if (!player.currentSong) return;
    void openLyricShareCard(pickShareLyricText());
  }

  function handleLyricLineSeek(time: number, idx: number) {
    if (!Number.isFinite(time) || time < 0) return;
    isUserScrollingLyrics = false;
    if (userScrollTimeout) {
      clearTimeout(userScrollTimeout);
      userScrollTimeout = null;
    }
    lastActiveIndex = idx;
    player.seek(time);
    requestAnimationFrame(() => {
      scrollToActiveLyric(idx, false);
    });
  }

  async function openLyricShareCard(rawText: string) {
    const clean = (rawText || '').trim();
    if (!clean || !player.currentSong) return;
    lyricShareBlob = null;
    lyricShareGenerating = true;
    lyricShareOpen = true;
    try {
      const accentHex =
        settings.experimentalUi && lyricsBgColor
          ? lyricsBgColor
          : (THEMES.find((t) => t.id === settings.accentTheme)?.bg ?? '#a855f7');
      lyricShareBlob = await renderLyricCard({
        lyricText: clean,
        song: player.currentSong,
        accentHex,
      });
    } catch {
      navigationStore.showToastNotification('Could not render lyric card', 1500, 'error');
      lyricShareOpen = false;
    } finally {
      lyricShareGenerating = false;
    }
  }

  let mobileVideoEnabled = $derived(
    settings.experimentalUi &&
      isVisible &&
      isMobileMorphSettled &&
      mobileDrawer === null &&
      !showMobilePlaylistMenu &&
      !player.showLyrics
  );
  let desktopVideoEnabled = $derived(settings.experimentalUi && isVisible);

  // Morph & chrome element refs registered cleanly with mobilePlayerMorph
  let sheetSurfaceEl = $state<HTMLDivElement | null>(null);
  let heroArtSlotEl = $state<HTMLDivElement | null>(null);
  let heroArtTransformEl = $state<HTMLDivElement | null>(null);
  let heroVinylEl = $state<HTMLDivElement | null>(null);
  let topChromeEl = $state<HTMLDivElement | null>(null);
  let bottomChromeEl = $state<HTMLDivElement | null>(null);
  // Experimental pure-GPU shared-element refs
  let morphCapsuleBgEl = $state<HTMLDivElement | null>(null);
  let morphAuraEl = $state<HTMLDivElement | null>(null);
  let morphSharedLayerEl = $state<HTMLDivElement | null>(null);
  let morphTitleEl = $state<HTMLDivElement | null>(null);
  let morphArtistEl = $state<HTMLDivElement | null>(null);
  let morphPlayEl = $state<HTMLDivElement | null>(null);
  let morphPlayHaloEl = $state<HTMLDivElement | null>(null);
  let morphWaveCanvasEl = $state<HTMLCanvasElement | null>(null);
  let fullTitleEl = $state<HTMLDivElement | null>(null);
  let fullArtistEl = $state<HTMLDivElement | null>(null);
  let fullPlayBtnEl = $state<HTMLDivElement | null>(null);
  let fullWaveEl = $state<HTMLDivElement | null>(null);
  let fullWaveTimestampsEl = $state<HTMLDivElement | null>(null);
  let quickActionsEl = $state<HTMLDivElement | null>(null);
  let progressGroupEl = $state<HTMLDivElement | null>(null);
  let likeBtnEl = $state<HTMLButtonElement | null>(null);
  let prevBtnEl = $state<HTMLButtonElement | null>(null);
  let nextBtnEl = $state<HTMLButtonElement | null>(null);
  let repeatBtnEl = $state<HTMLButtonElement | null>(null);
  let bottomActionsEl = $state<HTMLDivElement | null>(null);

  let desktopPanel = $state<RightPanelMode | null>(null);
  let lastDesktopPanel = $state<RightPanelMode>('similar');
  let showDesktopPanel = $derived(desktopPanel !== null);
  let activeDesktopPanel = $derived<RightPanelMode>(desktopPanel ?? lastDesktopPanel);

  function maybePop(node: HTMLElement, opts: { enabled: boolean; index: number }) {
    let activeHandle = opts.enabled ? popItem(node, opts.index) : null;
    return {
      update(nextOpts: { enabled: boolean; index: number }) {
        if (nextOpts.enabled && !activeHandle) {
          activeHandle = popItem(node, nextOpts.index);
        } else if (!nextOpts.enabled && activeHandle) {
          activeHandle.destroy();
          activeHandle = null;
        }
      },
      destroy() {
        activeHandle?.destroy();
        activeHandle = null;
      }
    };
  }

  function openMobileDrawer(mode: RightPanelMode) {
    if (mode === 'collection' && !hasCollectionContext) return;
    if (!drawerMounted[mode]) {
      drawerMounted[mode] = true;
      if (mode === 'collection') {
        syncCollectionScrollToActive();
      }
      requestAnimationFrame(() => {
        if (!isVisible) return;
        mobileDrawer = mode;
      });
      return;
    }
    mobileDrawer = mode;
  }

  function toggleDesktopPanel(mode: RightPanelMode) {
    if (mode === 'collection' && !hasCollectionContext) return;
    lastDesktopPanel = mode;
    const opening = desktopPanel !== mode;
    desktopPanel = opening ? mode : null;
    if (opening) {
      const label = mode === 'similar' ? 'Similar songs' : formatToastLabel(collectionTitle, 20) || 'Playlist';
      navigationStore.showToastNotification(label, 1200, 'neutral');
    } else {
      navigationStore.showToastNotification(mode === 'similar' ? 'Similar hidden' : 'List hidden', 1100, 'neutral');
    }
  }

  // Auto-close collection drawer/panel if playback leaves playlist/liked/saved context
  $effect(() => {
    if (!hasCollectionContext) {
      if (mobileDrawer === 'collection') mobileDrawer = null;
      if (desktopPanel === 'collection') desktopPanel = null;
    }
  });

  // Hierarchical back button navigation registrations (only active while NowPlayingView is visible)
  $effect(() => {
    if (isVisible && isCreatingPlaylist) {
      return navigationStore.register('np_create_playlist', 60, () => {
        isCreatingPlaylist = false;
        return true;
      });
    }
  });

  $effect(() => {
    if (isVisible && showMobilePlaylistMenu) {
      return navigationStore.register('np_playlist_menu', 50, () => {
        showMobilePlaylistMenu = false;
        isCreatingPlaylist = false;
        return true;
      });
    }
  });

  $effect(() => {
    if (isVisible && mobileDrawer !== null) {
      return navigationStore.register('np_queue_drawer', 40, () => {
        mobileDrawer = null;
        return true;
      });
    }
  });

  $effect(() => {
    if (isVisible && player.showLyrics) {
      return navigationStore.register('np_lyrics', 35, () => {
        player.showLyrics = false;
        return true;
      });
    }
  });

  $effect(() => {
    if (isVisible && !isMobileView && desktopPanel !== null) {
      return navigationStore.register('np_queue_desktop', 25, () => {
        desktopPanel = null;
        return true;
      });
    }
  });

  let isCurrentSongInAnyPlaylist = $derived(
    player.currentSong ? playlistStore.isSongInAnyPlaylist(player.currentSong.id) : false
  );

  async function handleCreatePlaylistMobile() {
    const pl = await playlistStore.create(newPlaylistInput);
    if (!pl) return;
    if (player.currentSong) {
      await playlistStore.toggleSong(pl.id, player.currentSong);
    }
    newPlaylistInput = '';
    isCreatingPlaylist = false;
  }

  let lyricsContainerEl = $state<HTMLDivElement | null>(null);
  let lastActiveIndex = $state<number>(-1);
  let lastShowLyrics = $state<boolean>(false);

  // Marquee overflow detection for Title and Artist
  let titleContainerEl = $state<HTMLDivElement | null>(null);
  let measureTitleSpanEl = $state<HTMLSpanElement | null>(null);
  let isTitleOverflowing = $state<boolean>(false);
  let marqueeTitleDuration = $state<number>(10);

  let artistContainerEl = $state<HTMLDivElement | null>(null);
  let measureArtistSpanEl = $state<HTMLSpanElement | null>(null);
  let isArtistOverflowing = $state<boolean>(false);
  let marqueeArtistDuration = $state<number>(10);

  // Dual Queue Lists State (Top-Right: live Similar Songs, Bottom-Right: Playlist/Liked/Saved collection)
  let similarSongs = $derived(player.similarSongs);
  let isLoadingSimilar = $derived(player.isLoadingSimilar);
  let isLoadingMoreSimilar = $derived(player.isLoadingMoreSimilar);
  let similarScrollEl = $state<HTMLDivElement | null>(null);
  let collectionScrollEl = $state<HTMLDivElement | null>(null);
  let lastScrolledSimilarSeed: string | null = null;

  function getCleanArtist(song: { title: string; artist: string; album?: string }): string {
    const art = (song.artist || '').trim();
    if (!art || art.toLowerCase() === 'song' || art.toLowerCase() === 'unknown artist') {
      if (song.title.includes(' - ')) {
        const p0 = song.title.split(' - ')[0].trim();
        if (p0) return p0;
      }
      if (song.album && song.album.toLowerCase() !== 'song') {
        return song.album;
      }
      return 'Unknown Artist';
    }
    return art;
  }

  function getCleanTitle(song: { title: string; artist: string }): string {
    const t = (song.title || '').trim();
    if (t.includes(' - ')) {
      const parts = t.split(' - ');
      if (parts.length === 2 && parts[1].trim()) {
        return parts[1].trim();
      }
    }
    return t;
  }

  let cleanTitle = $derived(player.currentSong ? getCleanTitle(player.currentSong) : '');
  let cleanArtist = $derived(player.currentSong ? getCleanArtist(player.currentSong) : '');

  function checkOverflow() {
    if (titleContainerEl && measureTitleSpanEl && player.currentSong) {
      const textW = measureTitleSpanEl.offsetWidth;
      const contW = titleContainerEl.clientWidth;
      if (contW > 0 && textW > contW) {
        isTitleOverflowing = true;
        marqueeTitleDuration = Math.max(6, (textW + 32) / 35);
      } else {
        isTitleOverflowing = false;
      }
    }
    if (artistContainerEl && measureArtistSpanEl && player.currentSong) {
      const artW = measureArtistSpanEl.offsetWidth;
      const contW = artistContainerEl.clientWidth;
      if (contW > 0 && artW > contW) {
        isArtistOverflowing = true;
        marqueeArtistDuration = Math.max(6, (artW + 32) / 30);
      } else {
        isArtistOverflowing = false;
      }
    }
  }

  $effect(() => {
    if (cleanTitle) {
      requestAnimationFrame(() => {
        checkOverflow();
      });
    }
  });

  $effect(() => {
    if (!titleContainerEl) return;
    const ro = new ResizeObserver(() => {
      checkOverflow();
    });
    ro.observe(titleContainerEl);
    return () => ro.disconnect();
  });

  function handleSimilarScroll(e: Event) {
    const el = e.target as HTMLElement;
    if (!el || !player.similarContinuationToken || player.isLoadingMoreSimilar || player.isLoadingSimilar) return;
    const threshold = 1000;
    if (el.scrollHeight - el.scrollTop - el.clientHeight <= threshold) {
      player.loadMoreSimilar();
    }
  }

  let collectionSongs = $derived.by<Song[]>(() => {
    if (player.currentContext.type === 'playlist') {
      const pl = playlistStore.playlists.find((p) => p.id === player.currentContext.playlistId);
      return pl ? pl.songs : player.currentContext.songs;
    }
    if (player.currentContext.type === 'liked') {
      return likedStore.songs;
    }
    if (player.currentContext.type === 'saved') {
      return savedStore.items.map((i) => ({
        id: i.id,
        title: i.title,
        artist: i.artist,
        album: i.album,
        duration: i.duration,
        thumb: i.thumb,
      }));
    }
    return [];
  });

  let collectionTitle = $derived.by(() => {
    if (player.currentContext.type === 'liked') return 'Liked Songs';
    if (player.currentContext.type === 'saved') return player.currentContext.title || 'Saved Tracks';
    if (player.currentContext.type === 'playlist') {
      const pl = playlistStore.playlists.find((p) => p.id === player.currentContext.playlistId);
      return pl?.name || player.currentContext.title || 'Playlist';
    }
    return '';
  });

  let similarTotalTracks = $derived(
    similarSongs.length + (!hasCollectionContext ? player.userQueue.length : 0)
  );
  let collectionTotalTracks = $derived(
    collectionSongs.length + (hasCollectionContext ? player.userQueue.length : 0)
  );

  // Sync player.isSimilarPanelOpen and ensure Similar Songs matches the playing track
  $effect(() => {
    const similarOpen = isVisible && (isMobileView ? mobileDrawer === 'similar' : desktopPanel === 'similar');
    player.isSimilarPanelOpen = similarOpen;
    if (similarOpen) {
      player.ensureSimilarLoaded();
    }
  });

  // Scroll Similar Songs back to top when its seed changes to a new song
  $effect(() => {
    const seed = player.similarSeedId;
    const similarOpen = isMobileView ? mobileDrawer === 'similar' : desktopPanel === 'similar';
    if (similarOpen && seed && seed !== lastScrolledSimilarSeed) {
      lastScrolledSimilarSeed = seed;
      requestAnimationFrame(() => {
        if (similarScrollEl) similarScrollEl.scrollTop = 0;
      });
    }
  });

  // Sync mobile collection scrollTop cleanly in O(1) without layout thrash or competing smooth scroll
  $effect(() => {
    const activeId = player.currentSong?.id;
    const songsLen = collectionSongs.length;
    if (!isVisible || !isMobileView || !hasCollectionContext || !activeId || songsLen === 0) return;

    const isCollectionOpen = mobileDrawer === 'collection';
    if (isCollectionOpen) {
      if (activeId !== lastCollectionSyncedSongId) {
        lastCollectionSyncedSongId = activeId;
        const activeIdx = collectionSongs.findIndex((s) => s.id === activeId);
        if (activeIdx >= 0 && collectionScrollEl) {
          const vpH = collectionScrollEl.clientHeight || drawerViewportH.collection || 600;
          const queueHeaderPx = hasCollectionContext && player.userQueue.length > 0
            ? player.userQueue.length * COMPACT_ROW_STRIDE + COMPACT_DIVIDER_STRIDE
            : 0;
          const targetTop = Math.max(0, queueHeaderPx + activeIdx * COMPACT_ROW_STRIDE - vpH / 2 + COMPACT_ROW_HEIGHT / 2);
          drawerViewportH.collection = vpH;
          drawerScrollTop.collection = targetTop;
          // Instant jump when just opened; only smooth scroll if already open and changing tracks
          const shouldSmooth = !drawerAnimating.collection && swipeMode !== 'open-drawer';
          requestAnimationFrame(() => {
            if (!collectionScrollEl) return;
            collectionScrollEl.scrollTo({ top: targetTop, behavior: shouldSmooth ? 'smooth' : 'instant' });
          });
        }
      }
      return;
    }

    if (activeId !== lastCollectionSyncedSongId && drawerMounted.collection) {
      lastCollectionSyncedSongId = activeId;
      syncCollectionScrollToActive();
    }
  });

  // Scroll desktop Collection panel smoothly to active track when opened or changed
  $effect(() => {
    const collectionOpen = isVisible && !isMobileView && desktopPanel === 'collection';
    const activeId = player.currentSong?.id;
    if (collectionOpen && hasCollectionContext && activeId && collectionScrollEl) {
      requestAnimationFrame(() => {
        const container = collectionScrollEl;
        if (!container) return;
        const activeNode = container.querySelector(`[data-song-id="${activeId}"]`) as HTMLElement | null;
        if (activeNode) {
          const targetTop = Math.max(
            0,
            activeNode.offsetTop - container.clientHeight / 2 + activeNode.offsetHeight / 2
          );
          container.scrollTo({ top: targetTop, behavior: 'smooth' });
        }
      });
    }
  });

  function playSimilarSong(song: Song, index: number) {
    player.play(song, { type: 'search', title: 'Similar Vibes', songs: player.similarSongs }, index);
  }

  function playCollectionSong(song: Song, index: number) {
    if (!hasCollectionContext) return;
    player.play(song, { ...player.currentContext, songs: collectionSongs }, index);
  }

  function toggleLyrics() {
    player.showLyrics = !player.showLyrics;
    if (!(isMobileView && settings.experimentalUi)) {
      navigationStore.showToastNotification(player.showLyrics ? 'Lyrics on' : 'Lyrics off', 1100, 'neutral');
    }
  }

  // Mobile sheet + horizontal queue drawer gestures (Direct GPU compositor + unlimited-FPS spring physics)
  const COMPACT_ROW_HEIGHT = 66;
  const COMPACT_ROW_GAP = 6;
  const COMPACT_ROW_STRIDE = COMPACT_ROW_HEIGHT + COMPACT_ROW_GAP;
  const COMPACT_DIVIDER_STRIDE = 22; // h-4 (16px) + mb-[6px]

  let mobileRootEl = $state<HTMLDivElement | null>(null);
  let drawerMounted = $state<Record<RightPanelMode, boolean>>({ similar: false, collection: false });
  let drawerAnimating = $state<Record<RightPanelMode, boolean>>({ similar: false, collection: false });
  let isDrawerScrollingBlocked = $state<boolean>(false);
  let drawerScrollTop = $state<Record<RightPanelMode, number>>({ similar: 0, collection: 0 });
  let drawerViewportH = $state<Record<RightPanelMode, number>>({ similar: 680, collection: 680 });
  let lastCollectionSyncedSongId: string | null = null;
  let prewarmTimer: ReturnType<typeof setTimeout> | null = null;

  const drawerEls: Record<RightPanelMode, HTMLElement | null> = { similar: null, collection: null };
  const drawerRatio: Record<RightPanelMode, number> = { similar: 1, collection: 1 };
  const drawerVel: Record<RightPanelMode, number> = { similar: 0, collection: 0 };
  const drawerTarget: Record<RightPanelMode, 0 | 1> = { similar: 1, collection: 1 };
  const drawerRaf: Record<RightPanelMode, number | null> = { similar: null, collection: null };
  const scrollRaf: Record<RightPanelMode, number | null> = { similar: null, collection: null };
  let drawerDragRaf: number | null = null;

  const DRAWER_SPRING_OMEGA = 18.2;

  function syncCollectionScrollToActive() {
    if (!hasCollectionContext || !player.currentSong) return;
    const activeIdx = collectionSongs.findIndex((s) => s.id === player.currentSong?.id);
    const vpH = collectionScrollEl?.clientHeight || drawerViewportH.collection || 640;
    drawerViewportH.collection = vpH;
    if (activeIdx < 0) return;
    const queueHeaderPx = hasCollectionContext && player.userQueue.length > 0
      ? player.userQueue.length * COMPACT_ROW_STRIDE + COMPACT_DIVIDER_STRIDE
      : 0;
    const targetTop = Math.max(0, queueHeaderPx + activeIdx * COMPACT_ROW_STRIDE - vpH / 2 + COMPACT_ROW_HEIGHT / 2);
    drawerScrollTop.collection = targetTop;
    requestAnimationFrame(() => {
      if (collectionScrollEl) {
        collectionScrollEl.scrollTop = targetTop;
      }
    });
  }

  function handleDrawerScroll(mode: RightPanelMode, e: Event) {
    const el = e.currentTarget as HTMLElement | null;
    if (!el) return;
    if (mode === 'similar') {
      handleSimilarScroll(e);
    }
    if (scrollRaf[mode] !== null) return;
    scrollRaf[mode] = requestAnimationFrame(() => {
      scrollRaf[mode] = null;
      const scroller = mode === 'similar' ? similarScrollEl : collectionScrollEl;
      if (!scroller) return;
      const vpH = scroller.clientHeight;
      if (vpH > 0 && Math.abs(vpH - drawerViewportH[mode]) > 8) {
        drawerViewportH[mode] = vpH;
      }
      const nextTop = scroller.scrollTop;
      // Quantize reactive updates to row boundaries (+ extremes) so 120Hz scrolling runs off main thread
      const curBucket = Math.floor(drawerScrollTop[mode] / COMPACT_ROW_STRIDE);
      const nextBucket = Math.floor(nextTop / COMPACT_ROW_STRIDE);
      if (curBucket !== nextBucket || nextTop <= 2) {
        drawerScrollTop[mode] = nextTop;
      }
    });
  }

  function applyDrawerPose(mode: RightPanelMode) {
    const el = drawerEls[mode];
    if (!el) return;
    const ratio = clamp(drawerRatio[mode], 0, 1);
    const active = isVisible && (ratio < 0.998 || drawerTarget[mode] === 0);
    if (ratio <= 0.0005) {
      el.style.transform = 'translate3d(0px, 0, 0)';
    } else if (ratio >= 0.9995) {
      el.style.transform = 'translate3d(100%, 0, 0)';
    } else {
      const w = swipeDragWidth > 0 ? swipeDragWidth : el.clientWidth;
      el.style.transform = w > 0
        ? `translate3d(${(ratio * w).toFixed(2)}px, 0, 0)`
        : `translate3d(${(ratio * 100).toFixed(3)}%, 0, 0)`;
    }
    el.style.visibility = active ? 'visible' : 'hidden';
    el.style.pointerEvents = active ? 'auto' : 'none';
  }

  function clearPrewarmTimer() {
    if (prewarmTimer) {
      clearTimeout(prewarmTimer);
      prewarmTimer = null;
    }
  }

  function resetMobileDrawersImmediate() {
    clearPrewarmTimer();
    if (drawerDragRaf !== null) {
      cancelAnimationFrame(drawerDragRaf);
      drawerDragRaf = null;
    }
    const modes: RightPanelMode[] = ['similar', 'collection'];
    for (const m of modes) {
      cancelDrawerRaf(m);
      if (scrollRaf[m] !== null) {
        cancelAnimationFrame(scrollRaf[m]!);
        scrollRaf[m] = null;
      }
      drawerRatio[m] = 1;
      drawerVel[m] = 0;
      drawerTarget[m] = 1;
      drawerAnimating[m] = false;
      applyDrawerPose(m);
      drawerMounted[m] = false;
    }
    isDrawerScrollingBlocked = false;
    mobileDrawer = null;
    swipeMountingDrawer = null;
    swipeMode = 'none';
    swipeTargetDrawer = null;
    lastCollectionSyncedSongId = null;
    showMobilePlaylistMenu = false;
    isCreatingPlaylist = false;
  }

  function drawerRef(node: HTMLElement, mode: RightPanelMode) {
    drawerEls[mode] = node;
    applyDrawerPose(mode);
    return {
      destroy() {
        if (drawerEls[mode] === node) drawerEls[mode] = null;
      }
    };
  }

  function cancelDrawerRaf(mode: RightPanelMode) {
    const id = drawerRaf[mode];
    if (id !== null) {
      cancelAnimationFrame(id);
      drawerRaf[mode] = null;
    }
    drawerAnimating[mode] = false;
  }

  function animateDrawer(mode: RightPanelMode, target: 0 | 1, initialVel?: number) {
    cancelDrawerRaf(mode);
    if (drawerDragRaf !== null) {
      cancelAnimationFrame(drawerDragRaf);
      drawerDragRaf = null;
    }
    drawerTarget[mode] = target;
    if (target === 0 && !drawerMounted[mode]) {
      drawerMounted[mode] = true;
    }

    const startRatio = drawerRatio[mode];
    const startVel = initialVel !== undefined ? initialVel : drawerVel[mode];
    if (Math.abs(startRatio - target) < 0.001 && Math.abs(startVel) < 0.01) {
      drawerRatio[mode] = target;
      drawerVel[mode] = 0;
      drawerAnimating[mode] = false;
      isDrawerScrollingBlocked = false;
      applyDrawerPose(mode);
      return;
    }

    drawerAnimating[mode] = true;
    isDrawerScrollingBlocked = true;
    const startTime = performance.now();
    const tick = (now: number) => {
      const sample = evaluateCriticalSpring(
        startRatio,
        startVel,
        target,
        DRAWER_SPRING_OMEGA,
        (now - startTime) / 1000
      );
      drawerRatio[mode] = clamp(sample.value, 0, 1);
      drawerVel[mode] = sample.velocity;
      applyDrawerPose(mode);

      if (sample.done) {
        drawerRaf[mode] = null;
        drawerAnimating[mode] = false;
        isDrawerScrollingBlocked = false;
        drawerRatio[mode] = target;
        drawerVel[mode] = 0;
        applyDrawerPose(mode);
      } else {
        drawerRaf[mode] = requestAnimationFrame(tick);
      }
    };

    drawerRaf[mode] = requestAnimationFrame(tick);
  }

  onMount(() => {
    isMobileView = isMobile();
    mobilePlayerMorph.setOnDragStart(() => {
      isMobileVideoCameoActive = false;
      if (mobileDrawer !== null || drawerRatio.similar < 0.99 || drawerRatio.collection < 0.99) {
        resetMobileDrawersImmediate();
      }
      showMobilePlaylistMenu = false;
      isCreatingPlaylist = false;
    });
    mobilePlayerMorph.setOnSettledOpenChange((settledOpen) => {
      isMobileMorphSettled = settledOpen;
    });
    return () => {
      mobilePlayerMorph.setOnSettledOpenChange(null);
      mobilePlayerMorph.setOnDragStart(null);
      clearPrewarmTimer();
      cancelDrawerRaf('similar');
      cancelDrawerRaf('collection');
      if (scrollRaf.similar !== null) cancelAnimationFrame(scrollRaf.similar);
      if (scrollRaf.collection !== null) cancelAnimationFrame(scrollRaf.collection);
      if (drawerDragRaf !== null) cancelAnimationFrame(drawerDragRaf);
      mobilePlayerMorph.setNowPlayingElements({
        sheetSurfaceEl: null,
        heroArtSlotEl: null,
        heroArtTransformEl: null,
        heroVinylEl: null,
        topChromeEl: null,
        bottomChromeEl: null,
      });
    };
  });

  $effect(() => {
    if (!isMobileView) return;
    if (!isVisible) {
      isMobileMorphSettled = false;
      return;
    }
    if (mobilePlayerMorph.isSettledOpen()) {
      isMobileMorphSettled = true;
      return;
    }
    const safety = setTimeout(() => {
      if (isVisible && !mobilePlayerMorph.isDraggingNow() && mobilePlayerMorph.getProgress() >= 0.94) {
        isMobileMorphSettled = true;
      }
    }, 480);
    return () => clearTimeout(safety);
  });

  $effect(() => {
    if (!isVisible || !isMobileMorphSettled || player.showLyrics || mobileDrawer !== null) {
      isMobileVideoCameoActive = false;
    }
    if (!isVisible || player.showLyrics) {
      isDesktopVideoCameoActive = false;
    }
  });

  $effect(() => {
    const songId = player.currentSong?.id;
    if (settings.experimentalUi && (isVisible || isMobileMorphSettled) && songId) {
      void player.ensureVideoHighlightLoaded();
    }
  });

  // Always dismiss transient drawers & sheets cleanly whenever Now Playing collapses to Bottom Player;
  // when Now Playing settles open, pre-warm windowed drawers so left-swipe & arrow open at 120 FPS.
  $effect(() => {
    if (!isVisible) {
      resetMobileDrawersImmediate();
      return;
    }
    if (!isMobileView || !player.currentSong) return;

    clearPrewarmTimer();
    const collectActive = hasCollectionContext;
    prewarmTimer = setTimeout(() => {
      prewarmTimer = null;
      if (!isVisible) return;
      const rootRect = mobileRootEl?.getBoundingClientRect();
      if (rootRect && rootRect.width > 0) {
        swipeDragWidth = rootRect.width;
        const estVp = Math.max(400, rootRect.height - 80);
        drawerViewportH.similar = estVp;
        drawerViewportH.collection = estVp;
      }
      drawerMounted.similar = true;
      player.ensureSimilarLoaded();
      if (collectActive) {
        drawerMounted.collection = true;
        syncCollectionScrollToActive();
      }
    }, 260);

    return () => clearPrewarmTimer();
  });

  $effect(() => {
    const exp = settings.experimentalUi;
    if (isMobileView && player.currentSong && heroArtSlotEl) {
      mobilePlayerMorph.setNowPlayingElements({
        sheetSurfaceEl,
        heroArtSlotEl,
        heroArtTransformEl,
        heroVinylEl,
        topChromeEl,
        bottomChromeEl,
        morphCapsuleBgEl: exp ? morphCapsuleBgEl : null,
        morphAuraEl: exp ? morphAuraEl : null,
        morphSharedLayerEl: exp ? morphSharedLayerEl : null,
        morphTitleEl: exp ? morphTitleEl : null,
        morphArtistEl: exp ? morphArtistEl : null,
        morphPlayEl: exp ? morphPlayEl : null,
        morphPlayHaloEl: exp ? morphPlayHaloEl : null,
        morphWaveCanvasEl: exp ? morphWaveCanvasEl : null,
        fullTitleEl: exp ? fullTitleEl : null,
        fullArtistEl: exp ? fullArtistEl : null,
        fullPlayBtnEl: exp ? fullPlayBtnEl : null,
        fullWaveEl: exp ? fullWaveEl : null,
        fullWaveTimestampsEl: exp ? fullWaveTimestampsEl : null,
        quickActionsEl: exp ? quickActionsEl : null,
        progressGroupEl: exp ? progressGroupEl : null,
        likeBtnEl: exp ? likeBtnEl : null,
        prevBtnEl: exp ? prevBtnEl : null,
        nextBtnEl: exp ? nextBtnEl : null,
        repeatBtnEl: exp ? repeatBtnEl : null,
        bottomActionsEl: exp ? bottomActionsEl : null,
        getAudioProgress: () => (player.duration > 0 ? player.currentTime / player.duration : 0),
        getAudioDuration: () => (player.duration > 0 ? player.duration : 0),
        getIsPlaying: () => player.isPlaying,
        getSongId: () => player.currentSong?.id ?? null,
      });
    } else if (!player.currentSong) {
      mobilePlayerMorph.setNowPlayingElements({
        sheetSurfaceEl: null,
        heroArtSlotEl: null,
        heroArtTransformEl: null,
        heroVinylEl: null,
        topChromeEl: null,
        bottomChromeEl: null,
      });
    }
  });

  $effect(() => {
    const activeMode = mobileDrawer;
    if (!isMobileView) return;
    if (activeMode !== null) {
      drawerMounted[activeMode] = true;
    }
    const modes: RightPanelMode[] = ['similar', 'collection'];
    for (const m of modes) {
      if (swipeMode === 'open-drawer' && swipeTargetDrawer === m) continue;
      if (swipeMode === 'close-drawer' && mobileDrawer === m) continue;
      const want: 0 | 1 = activeMode === m ? 0 : 1;
      if (drawerTarget[m] !== want || (drawerRaf[m] === null && Math.abs(drawerRatio[m] - want) > 0.001)) {
        animateDrawer(m, want);
      }
    }
  });

  let swipeMode: 'none' | 'sheet-vertical' | 'open-drawer' | 'close-drawer' | 'ignored' = 'none';
  let swipeTargetDrawer: RightPanelMode | null = null;
  let swipeStartX = 0;
  let swipeStartY = 0;
  let swipeLastX = 0;
  let swipeLastTime = 0;
  let swipeSmoothedVelX = 0;
  let swipeDragWidth = 380;
  let swipeStartedInLyrics = false;
  let swipeStartedInDrawerHeader = false;
  let potentialLeftDrawer: RightPanelMode = 'similar';
  let suppressClickUntil = 0;

  function handleMobileTouchStart(e: TouchEvent) {
    const canTouchSheet = isVisible || mobilePlayerMorph.getProgress() > 0.08;
    if (!isMobileView || !canTouchSheet || showMobilePlaylistMenu || isCreatingPlaylist || spotifyLyricsOpen || e.touches.length !== 1) {
      swipeMode = 'none';
      return;
    }
    const target = e.target as HTMLElement | null;
    if (target?.closest('[data-no-card-swipe], canvas, input, textarea')) {
      swipeMode = 'none';
      return;
    }

    const touch = e.touches[0];
    swipeStartX = touch.clientX;
    swipeStartY = touch.clientY;
    swipeLastX = touch.clientX;
    swipeLastTime = performance.now();
    swipeSmoothedVelX = 0;
    swipeMode = 'none';
    swipeTargetDrawer = null;
    swipeStartedInLyrics = Boolean(lyricsContainerEl && lyricsContainerEl.contains(target));
    swipeStartedInDrawerHeader = Boolean(target?.closest('[data-drawer-header]'));

    const rect = mobileRootEl?.getBoundingClientRect();
    swipeDragWidth = rect && rect.width > 0 ? rect.width : (typeof window !== 'undefined' ? window.innerWidth : 380);
    const midY = rect ? rect.top + rect.height / 2 : (typeof window !== 'undefined' ? window.innerHeight : 800) / 2;
    potentialLeftDrawer = hasCollectionContext && swipeStartY >= midY ? 'collection' : 'similar';
  }

  function handleMobileTouchMove(e: TouchEvent) {
    if (!isMobileView || e.touches.length !== 1 || swipeMode === 'ignored') return;
    if (showMobilePlaylistMenu || isCreatingPlaylist || spotifyLyricsOpen) return;

    const touch = e.touches[0];
    const dx = touch.clientX - swipeStartX;
    const dy = touch.clientY - swipeStartY;
    const now = performance.now();
    const dtMs = now - swipeLastTime;
    if (dtMs >= 2) {
      const instVx = ((touch.clientX - swipeLastX) / dtMs) * 1000;
      swipeSmoothedVelX = swipeSmoothedVelX * 0.45 + instVx * 0.55;
      swipeLastX = touch.clientX;
      swipeLastTime = now;
    }

    if (swipeMode === 'none') {
      if (Math.hypot(dx, dy) < 8) return;

      if (mobileDrawer !== null) {
        if (dx > 8 && Math.abs(dx) > Math.abs(dy) * 1.1) {
          const closingMode = mobileDrawer;
          swipeMode = 'close-drawer';
          swipeTargetDrawer = closingMode;
          isDrawerScrollingBlocked = true;
          cancelDrawerRaf(closingMode);
          drawerRatio[closingMode] = clamp(dx / swipeDragWidth, 0, 1);
          applyDrawerPose(closingMode);
          if (e.cancelable) e.preventDefault();
        } else if (swipeStartedInDrawerHeader && dy > 8 && Math.abs(dy) > Math.abs(dx) * 1.1) {
          resetMobileDrawersImmediate();
          swipeMode = 'sheet-vertical';
          mobilePlayerMorph.beginDrag(touch.clientY);
          if (e.cancelable) e.preventDefault();
        } else if (Math.hypot(dx, dy) > 14) {
          swipeMode = 'ignored';
        }
        return;
      }

      const drawersClear = drawerRatio.similar > 0.96 && drawerRatio.collection > 0.96;
      if (isVisible && drawersClear && dx < -8 && Math.abs(dx) > Math.abs(dy) * 1.1 && mobilePlayerMorph.getProgress() > 0.85) {
        const openingMode = potentialLeftDrawer;
        swipeMode = 'open-drawer';
        swipeTargetDrawer = openingMode;
        swipeMountingDrawer = openingMode;
        isDrawerScrollingBlocked = true;
        if (!drawerMounted[openingMode]) {
          drawerMounted[openingMode] = true;
          if (openingMode === 'collection') {
            syncCollectionScrollToActive();
          }
        }
        cancelDrawerRaf(openingMode);
        drawerRatio[openingMode] = clamp(1 + dx / swipeDragWidth, 0, 1);
        applyDrawerPose(openingMode);
        if (openingMode === 'similar') {
          player.ensureSimilarLoaded();
        }
        if (e.cancelable) e.preventDefault();
      } else {
        const catchingMidFlight = mobilePlayerMorph.getProgress() < 0.995;
        const verticalTrigger = dy > 8 || (catchingMidFlight && dy < -8);
        if (verticalTrigger && Math.abs(dy) > Math.abs(dx) * 1.1) {
          const lyricsScrollable =
            !catchingMidFlight &&
            player.showLyrics &&
            swipeStartedInLyrics &&
            lyricsContainerEl &&
            lyricsContainerEl.scrollHeight > lyricsContainerEl.clientHeight + 4 &&
            lyricsContainerEl.scrollTop > 2;
          if (lyricsScrollable) {
            swipeMode = 'ignored';
            return;
          }
          swipeMode = 'sheet-vertical';
          mobilePlayerMorph.beginDrag(touch.clientY);
          if (e.cancelable) e.preventDefault();
        } else if (Math.hypot(dx, dy) > 14) {
          swipeMode = 'ignored';
        }
      }
      return;
    }

    if (swipeMode === 'sheet-vertical') {
      mobilePlayerMorph.updateDrag(touch.clientY);
      if (e.cancelable) e.preventDefault();
    } else if (swipeMode === 'open-drawer' && swipeTargetDrawer) {
      const m = swipeTargetDrawer;
      drawerRatio[m] = clamp(1 + dx / swipeDragWidth, 0, 1);
      if (drawerDragRaf === null) {
        drawerDragRaf = requestAnimationFrame(() => {
          drawerDragRaf = null;
          if (swipeMode === 'open-drawer' && swipeTargetDrawer) {
            applyDrawerPose(swipeTargetDrawer);
          }
        });
      }
      if (e.cancelable) e.preventDefault();
    } else if (swipeMode === 'close-drawer' && swipeTargetDrawer) {
      const m = swipeTargetDrawer;
      drawerRatio[m] = clamp(dx / swipeDragWidth, 0, 1);
      if (drawerDragRaf === null) {
        drawerDragRaf = requestAnimationFrame(() => {
          drawerDragRaf = null;
          if (swipeMode === 'close-drawer' && swipeTargetDrawer) {
            applyDrawerPose(swipeTargetDrawer);
          }
        });
      }
      if (e.cancelable) e.preventDefault();
    }
  }

  function handleMobileTouchEnd(e: TouchEvent) {
    const mode = swipeMode;
    const targetDrawer = swipeTargetDrawer;
    swipeMode = 'none';
    swipeTargetDrawer = null;
    swipeMountingDrawer = null;
    if (drawerDragRaf !== null) {
      cancelAnimationFrame(drawerDragRaf);
      drawerDragRaf = null;
    }
    if (mode === 'none' || mode === 'ignored') {
      if (!drawerAnimating.similar && !drawerAnimating.collection) {
        isDrawerScrollingBlocked = false;
      }
      return;
    }

    const cancelled = e.type === 'touchcancel';

    if (mode === 'sheet-vertical') {
      isDrawerScrollingBlocked = false;
      suppressClickUntil = Date.now() + 280;
      mobilePlayerMorph.endDrag(cancelled);
      return;
    }

    const staleMs = performance.now() - swipeLastTime;
    const releaseVelRatio = staleMs < 95 ? clamp(swipeSmoothedVelX / swipeDragWidth, -6, 6) : 0;

    if (mode === 'open-drawer' && targetDrawer) {
      suppressClickUntil = Date.now() + 280;
      applyDrawerPose(targetDrawer);
      const shouldOpen = !cancelled && (releaseVelRatio < -0.48 || (Math.abs(releaseVelRatio) <= 0.48 && drawerRatio[targetDrawer] < 0.78));
      animateDrawer(targetDrawer, shouldOpen ? 0 : 1, releaseVelRatio);
      if (shouldOpen) {
        mobileDrawer = targetDrawer;
      }
      return;
    }

    if (mode === 'close-drawer' && targetDrawer) {
      suppressClickUntil = Date.now() + 280;
      applyDrawerPose(targetDrawer);
      const shouldClose = !cancelled && (releaseVelRatio > 0.48 || (Math.abs(releaseVelRatio) <= 0.48 && drawerRatio[targetDrawer] > 0.22));
      animateDrawer(targetDrawer, shouldClose ? 1 : 0, releaseVelRatio);
      if (shouldClose) {
        mobileDrawer = null;
      }
    }
  }

  function handleMobileClickCapture(e: MouseEvent) {
    if (Date.now() < suppressClickUntil) {
      e.preventDefault();
      e.stopPropagation();
    }
  }

  let isTouchDragging = false;
  let touchStartY = 0;

  function onUserLyricsTouchStart(e: TouchEvent) {
    if (e.touches.length > 0) {
      touchStartY = e.touches[0].clientY;
      isTouchDragging = false;
    }
  }

  function onUserLyricsTouchMove(e: TouchEvent) {
    if (e.touches.length > 0) {
      const diff = Math.abs(e.touches[0].clientY - touchStartY);
      if (diff > 8) {
        isTouchDragging = true;
      }
    }
    isUserScrollingLyrics = true;
    if (userScrollTimeout) clearTimeout(userScrollTimeout);
    userScrollTimeout = setTimeout(() => {
      isUserScrollingLyrics = false;
      if (player.showLyrics && player.activeLyricIndex !== -1) {
        scrollToActiveLyric(player.activeLyricIndex, false);
      }
    }, 2500);
  }

  function handleArtClick() {
    if (isTouchDragging) {
      isTouchDragging = false;
      return;
    }
    toggleLyrics();
  }

  let scrollAnimId: number | null = null;
  let isUserScrollingLyrics = false;
  let userScrollTimeout: ReturnType<typeof setTimeout> | null = null;

  function onUserLyricsWheel() {
    isUserScrollingLyrics = true;
    if (userScrollTimeout) clearTimeout(userScrollTimeout);
    userScrollTimeout = setTimeout(() => {
      isUserScrollingLyrics = false;
      if (player.showLyrics && player.activeLyricIndex !== -1) {
        scrollToActiveLyric(player.activeLyricIndex, false);
      }
    }, 2500);
  }

  // Quintic ease-out interpolation engine: adapts smoothly to 60Hz, 120Hz, 144Hz, 240Hz+ displays
  function smoothScrollLyricsTo(targetY: number, durationMs = 450) {
    if (!lyricsContainerEl) return;
    if (scrollAnimId !== null) {
      cancelAnimationFrame(scrollAnimId);
      scrollAnimId = null;
    }

    const startY = lyricsContainerEl.scrollTop;
    const diff = targetY - startY;
    if (Math.abs(diff) < 1) return;

    const startTime = performance.now();

    function easeOutQuint(x: number): number {
      return 1 - Math.pow(1 - x, 5);
    }

    function step(now: number) {
      if (!lyricsContainerEl) return;
      const elapsed = now - startTime;
      const progress = Math.min(elapsed / durationMs, 1);
      const ease = easeOutQuint(progress);

      lyricsContainerEl.scrollTop = startY + diff * ease;

      if (progress < 1) {
        scrollAnimId = requestAnimationFrame(step);
      } else {
        scrollAnimId = null;
      }
    }

    scrollAnimId = requestAnimationFrame(step);
  }

  function scrollToActiveLyric(idx: number, immediate = false) {
    if (!lyricsContainerEl || idx < 0) return;
    const activeNode = lyricsContainerEl.querySelector(`[data-lyric-index="${idx}"]`) as HTMLElement;
    if (!activeNode) return;

    const containerRect = lyricsContainerEl.getBoundingClientRect();
    const nodeRect = activeNode.getBoundingClientRect();
    const containerHeight = lyricsContainerEl.clientHeight;
    const nodeHeight = activeNode.offsetHeight;
    
    // Precise screen-space delta calculation independent of offsetParent or CSS transforms
    // Spotify Experimental lyrics anchor active line slightly above center (~34%) for generous lookahead
    const anchorRatio = isMobileView && settings.experimentalUi ? 0.34 : 0.5;
    const currentVisualOffset = (nodeRect.top - containerRect.top) - (containerHeight * anchorRatio) + (nodeHeight / 2);
    const targetY = Math.max(0, lyricsContainerEl.scrollTop + currentVisualOffset);

    if (immediate) {
      if (scrollAnimId !== null) {
        cancelAnimationFrame(scrollAnimId);
        scrollAnimId = null;
      }
      lyricsContainerEl.scrollTop = targetY;
    } else {
      smoothScrollLyricsTo(targetY, 450);
    }
  }

  $effect(() => {
    const isShowing = player.showLyrics;
    const currentIdx = player.activeLyricIndex;

    if (isShowing && lyricsContainerEl && currentIdx !== -1) {
      const isFirstOpen = !lastShowLyrics;
      lastShowLyrics = true;

      if (currentIdx !== lastActiveIndex || isFirstOpen) {
        lastActiveIndex = currentIdx;

        if (isUserScrollingLyrics && !isFirstOpen) return;

        requestAnimationFrame(() => {
          scrollToActiveLyric(currentIdx, isFirstOpen);
        });
      }
    } else if (!isShowing) {
      lastShowLyrics = false;
      if (scrollAnimId !== null) {
        cancelAnimationFrame(scrollAnimId);
        scrollAnimId = null;
      }
    }
  });

  // High-precision RAF lyric sync: ensures 0ms latency synchronization when lyrics are open
  $effect(() => {
    if (!isVisible || !player.showLyrics || !player.isPlaying) return;

    let animId: number;
    function syncLyrics() {
      player.tickLyricSync();
      animId = requestAnimationFrame(syncLyrics);
    }
    animId = requestAnimationFrame(syncLyrics);

    return () => {
      cancelAnimationFrame(animId);
    };
  });
</script>

{#snippet trackListRow(song: Song, index: number, isActive: boolean, compact: boolean, onSelect: () => void)}
  <div
    role="button"
    tabindex="0"
    data-song-id={song.id}
    use:songContextMenu={song}
    use:maybePop={{ enabled: !compact, index }}
    onpointerenter={compact ? undefined : () => player.prefetchStream(song)}
    onclick={onSelect}
    onkeydown={(e) => { if (e.key === 'Enter') onSelect(); }}
    class="flex items-center gap-3.5 px-3 {compact ? 'h-[66px] mb-[6px]' : 'py-2.5 transition-colors virtual-scroll-item'} rounded-xl cursor-pointer group border-none {isActive ? 'bg-accent/15' : compact ? 'active:bg-white/10' : 'hover:bg-white/[0.05]'}"
    style={compact ? 'contain: layout style paint;' : undefined}
  >
    <div class="{compact ? 'w-12 h-12' : 'w-11 h-11'} rounded-lg overflow-hidden bg-neutral-900 flex-shrink-0 relative">
      <TrackImage src={song.thumb} songId={song.id} alt={song.title} class="w-full h-full object-cover" eager={compact} />
      {#if !compact}
        <div class="absolute inset-0 bg-black/40 opacity-0 group-hover:opacity-100 flex items-center justify-center transition-opacity">
          <svg class="w-4 h-4 fill-white" viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg>
        </div>
      {/if}
    </div>
    <div class="flex-1 min-w-0">
      <h4 class="{compact ? 'text-sm' : 'text-xs sm:text-sm transition-colors'} font-medium truncate {isActive ? 'text-accent' : compact ? 'text-white' : 'text-white group-hover:text-neutral-200'}">
        {song.title}
      </h4>
      <p class="{compact ? 'text-xs' : 'text-[11px] sm:text-xs'} text-neutral-400 truncate mt-0.5">
        {song.artist}
      </p>
    </div>
    {#if isActive && player.isPlaying}
      <PlayingEqualizer isPlaying={player.isPlaying} />
    {:else}
      <span class="text-xs text-neutral-500 font-mono flex-shrink-0">
        {song.duration}
      </span>
    {/if}
  </div>
{/snippet}

{#snippet panelTrackList(mode: RightPanelMode, compact: boolean)}
  {@const showUserQueue = player.userQueue.length > 0 && ((mode === 'similar' && !hasCollectionContext) || (mode === 'collection' && hasCollectionContext))}
  {#if showUserQueue}
    {#each player.userQueue as song, qIdx (`${song?.id || 'q'}_${qIdx}`)}
      <div
        role="button"
        tabindex="0"
        data-song-id={song.id}
        use:songContextMenu={song}
        use:maybePop={{ enabled: !compact, index: qIdx }}
        onpointerenter={compact ? undefined : () => player.prefetchStream(song)}
        onclick={() => player.playFromUserQueue(qIdx)}
        onkeydown={(e) => { if (e.key === 'Enter') player.playFromUserQueue(qIdx); }}
        class="flex items-center gap-3.5 px-3 {compact ? 'h-[66px] mb-[6px]' : 'py-2.5 transition-colors'} rounded-xl cursor-pointer group border-none {compact ? 'active:bg-white/10' : 'hover:bg-white/[0.05]'}"
        style={compact ? 'contain: layout style paint;' : undefined}
      >
        <div class="{compact ? 'w-12 h-12' : 'w-11 h-11'} rounded-lg overflow-hidden bg-neutral-900 flex-shrink-0 relative">
          <TrackImage src={song.thumb} songId={song.id} alt={song.title} class="w-full h-full object-cover" eager={compact} />
          {#if !compact}
            <div class="absolute inset-0 bg-black/40 opacity-0 group-hover:opacity-100 flex items-center justify-center transition-opacity">
              <svg class="w-4 h-4 fill-white" viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg>
            </div>
          {/if}
        </div>
        <div class="flex-1 min-w-0">
          <h4 class="{compact ? 'text-sm' : 'text-xs sm:text-sm transition-colors'} font-medium truncate text-white group-hover:text-neutral-200">
            {song.title}
          </h4>
          <p class="{compact ? 'text-xs' : 'text-[11px] sm:text-xs'} text-neutral-400 truncate mt-0.5">
            {song.artist}
          </p>
        </div>
        <button
          type="button"
          onclick={(e) => {
            e.stopPropagation();
            player.removeFromUserQueue(qIdx);
          }}
          class="{compact ? 'w-8 h-8 rounded-full text-neutral-500 hover:text-white active:scale-90' : 'w-7 h-7 rounded-lg opacity-0 group-hover:opacity-100 hover:bg-white/10 text-neutral-400 hover:text-white'} flex items-center justify-center transition-all flex-shrink-0 cursor-pointer"
          title="Remove from queue"
          aria-label="Remove from queue"
        >
          <svg class="{compact ? 'w-4 h-4' : 'w-3.5 h-3.5'}" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2">
            <path stroke-linecap="round" stroke-linejoin="round" d="M6 18L18 6M6 6l12 12" />
          </svg>
        </button>
      </div>
    {/each}
    <div class="{compact ? 'h-2.5' : 'my-1.5'} w-full flex-shrink-0"></div>
  {/if}

  {#if mode === 'similar'}
    {#if isLoadingSimilar && similarSongs.length === 0}
      <div class="flex flex-col items-center justify-center py-24 gap-3 text-neutral-500">
        <div class="w-6 h-6 border-2 border-accent border-t-transparent rounded-full animate-spin"></div>
        <span class="text-xs font-mono tracking-wider">TUNING INTO SIMILAR VIBES...</span>
      </div>
    {:else if similarSongs.length > 0}
      {#if compact}
        {@const queueOffsetPx = showUserQueue ? player.userQueue.length * COMPACT_ROW_STRIDE + COMPACT_DIVIDER_STRIDE : 0}
        {@const relTop = Math.max(0, drawerScrollTop.similar - queueOffsetPx)}
        {@const startIdx = Math.max(0, Math.floor(relTop / COMPACT_ROW_STRIDE) - 5)}
        {@const endIdx = Math.min(similarSongs.length, startIdx + Math.ceil(drawerViewportH.similar / COMPACT_ROW_STRIDE) + 12)}
        {@const topSpacerPx = startIdx * COMPACT_ROW_STRIDE}
        {@const bottomSpacerPx = Math.max(0, (similarSongs.length - endIdx) * COMPACT_ROW_STRIDE)}
        {#if topSpacerPx > 0}
          <div style="height: {topSpacerPx}px;" class="w-full flex-shrink-0" aria-hidden="true"></div>
        {/if}
        {#each similarSongs.slice(startIdx, endIdx) as song, offset (`${song?.id || 's'}_${startIdx + offset}`)}
          {@const realIdx = startIdx + offset}
          {@render trackListRow(song, realIdx, player.currentSong?.id === song.id, true, () => playSimilarSong(song, realIdx))}
        {/each}
        {#if bottomSpacerPx > 0}
          <div style="height: {bottomSpacerPx}px;" class="w-full flex-shrink-0" aria-hidden="true"></div>
        {/if}
      {:else}
        {#each similarSongs as song, i (`${song?.id || 's'}_${i}`)}
          {@render trackListRow(song, i, player.currentSong?.id === song.id, false, () => playSimilarSong(song, i))}
        {/each}
      {/if}
      {#if isLoadingMoreSimilar}
        <div class="py-4 flex items-center justify-center w-full">
          <div class="w-4 h-4 border-2 border-white/20 border-t-accent rounded-full animate-spin"></div>
        </div>
      {/if}
    {:else if !showUserQueue}
      <div class="py-20 text-center text-xs font-mono text-neutral-500">
        NO SIMILAR TRACKS FOUND
      </div>
    {/if}
  {:else if collectionSongs.length > 0}
    {#if compact}
      {@const queueOffsetPx = showUserQueue ? player.userQueue.length * COMPACT_ROW_STRIDE + COMPACT_DIVIDER_STRIDE : 0}
      {@const relTop = Math.max(0, drawerScrollTop.collection - queueOffsetPx)}
      {@const startIdx = Math.max(0, Math.floor(relTop / COMPACT_ROW_STRIDE) - 5)}
      {@const endIdx = Math.min(collectionSongs.length, startIdx + Math.ceil(drawerViewportH.collection / COMPACT_ROW_STRIDE) + 12)}
      {@const topSpacerPx = startIdx * COMPACT_ROW_STRIDE}
      {@const bottomSpacerPx = Math.max(0, (collectionSongs.length - endIdx) * COMPACT_ROW_STRIDE)}
      {#if topSpacerPx > 0}
        <div style="height: {topSpacerPx}px;" class="w-full flex-shrink-0" aria-hidden="true"></div>
      {/if}
      {#each collectionSongs.slice(startIdx, endIdx) as song, offset (`${song?.id || 'c'}_${startIdx + offset}`)}
        {@const realIdx = startIdx + offset}
        {@render trackListRow(song, realIdx, player.currentSong?.id === song.id, true, () => playCollectionSong(song, realIdx))}
      {/each}
      {#if bottomSpacerPx > 0}
        <div style="height: {bottomSpacerPx}px;" class="w-full flex-shrink-0" aria-hidden="true"></div>
      {/if}
    {:else}
      {#each collectionSongs as song, i (`${song?.id || 'c'}_${i}`)}
        {@render trackListRow(song, i, player.currentSong?.id === song.id, false, () => playCollectionSong(song, i))}
      {/each}
    {/if}
  {:else if !showUserQueue}
    <div class="py-20 text-center text-xs font-mono text-neutral-500">
      NO TRACKS IN THIS CONTEXT
    </div>
  {/if}
{/snippet}

{#snippet mobileQueueDrawer(mode: RightPanelMode, title: string, count: number)}
  {@const shouldMount = drawerMounted[mode]}
  <div
    use:drawerRef={mode}
    class="absolute inset-0 bg-black z-40 flex flex-col invisible pointer-events-none will-change-transform"
    style="padding-top: env(safe-area-inset-top, 0px); padding-bottom: max(env(safe-area-inset-bottom, 0px), 16px); transform: translate3d(100%, 0, 0); contain: strict; backface-visibility: hidden;"
  >
    <div
      data-drawer-header="true"
      class="h-12 w-full flex items-center justify-between flex-shrink-0 bg-black pr-4 border-none select-none"
    >
      <div class="flex items-center h-full min-w-0">
        <div class="w-12 h-full flex items-center justify-center flex-shrink-0">
          <button
            type="button"
            onclick={() => (mobileDrawer = null)}
            class="w-10 h-10 rounded-full flex items-center justify-center text-neutral-400 hover:text-white active:scale-90 transition-[transform,color] cursor-pointer"
            aria-label="Back to player"
          >
            <BackIcon size={24} strokeWidth={2.2} direction="left" />
          </button>
        </div>
        <div class="pl-3 flex items-center min-w-0 flex-shrink-0">
          <h2 class="text-xl font-bold text-white tracking-tight font-sans select-none leading-none truncate max-w-[200px]">
            {title}
          </h2>
        </div>
      </div>

      <span class="text-xs font-mono text-neutral-500 pr-1 flex-shrink-0">
        {count} {count === 1 ? 'track' : 'tracks'}
      </span>
    </div>

    {#if mode === 'similar'}
      <div
        bind:this={similarScrollEl}
        onscroll={(e) => handleDrawerScroll('similar', e)}
        class="flex-1 overflow-y-auto px-3 py-2 no-scrollbar smooth-scroll-container {isDrawerScrollingBlocked ? 'pointer-events-none' : ''}"
        style="touch-action: pan-y; overscroll-behavior: contain;"
      >
        {#if shouldMount}
          {@render panelTrackList('similar', true)}
        {/if}
      </div>
    {:else}
      <div
        bind:this={collectionScrollEl}
        onscroll={(e) => handleDrawerScroll('collection', e)}
        class="flex-1 overflow-y-auto px-3 py-2 no-scrollbar smooth-scroll-container {isDrawerScrollingBlocked ? 'pointer-events-none' : ''}"
        style="touch-action: pan-y; overscroll-behavior: contain;"
      >
        {#if shouldMount}
          {@render panelTrackList('collection', true)}
        {/if}
      </div>
    {/if}
  </div>
{/snippet}

{#if player.currentSong}
  <!-- Hidden measuring elements to detect exact title & artist overflow in pixels -->
  <span
    bind:this={measureTitleSpanEl}
    class="text-base sm:text-lg md:text-xl font-medium whitespace-nowrap pointer-events-none"
    style="position: fixed; top: -9999px; left: -9999px; visibility: hidden; opacity: 0;"
  >
    {cleanTitle}
  </span>
  <span
    bind:this={measureArtistSpanEl}
    class="text-xs sm:text-sm font-normal whitespace-nowrap pointer-events-none"
    style="position: fixed; top: -9999px; left: -9999px; visibility: hidden; opacity: 0;"
  >
    {cleanArtist}
  </span>
{/if}

{#if isMobileView}
  {#if player.currentSong}
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <div
      bind:this={mobileRootEl}
      ontouchstart={handleMobileTouchStart}
      ontouchmove={handleMobileTouchMove}
      ontouchend={handleMobileTouchEnd}
      ontouchcancel={handleMobileTouchEnd}
      onclickcapture={handleMobileClickCapture}
      class="w-full h-full flex flex-col justify-between items-center select-none font-sans relative overflow-visible"
      style="padding-top: env(safe-area-inset-top, 0px); padding-bottom: max(env(safe-area-inset-bottom, 0px), 12px); touch-action: {mobileDrawer === null && !player.showLyrics ? 'none' : 'pan-y'};"
    >
      <!-- Pure OLED Sheet Surface (transform + opacity only in Experimental; zero clip-path!) -->
      <div
        bind:this={sheetSurfaceEl}
        class="absolute inset-0 bg-black z-0 pointer-events-none overflow-hidden will-change-[transform,opacity]"
      ></div>

      {#if settings.experimentalUi}
        <!-- Static pre-sized capsule replica matching resting BottomPlayer (transform + opacity only!) -->
        <div
          bind:this={morphCapsuleBgEl}
          class="absolute z-[2] rounded-2xl vibes-squircle bg-[#101016] shadow-[0_14px_38px_rgba(0,0,0,0.88),inset_0_1px_0_rgba(255,255,255,0.10)] pointer-events-none opacity-0 invisible will-change-[transform,opacity]"
          aria-hidden="true"
        ></div>

        <!-- Subtle pre-baked radial accent glow behind rising artwork (transform + opacity only!) -->
        <div
          bind:this={morphAuraEl}
          class="absolute top-0 left-0 z-[3] rounded-full pointer-events-none opacity-0 invisible will-change-[transform,opacity]"
          aria-hidden="true"
        ></div>
      {/if}

      <!-- Full-Bleed Softly Dimmed Video Cameo (Mobile Experimental UI) -->
      <AmbientVideoBackdrop
        enabled={mobileVideoEnabled}
        preload={settings.experimentalUi && isVisible}
        highlight={player.videoHighlight}
        songId={player.currentSong.id}
        fallbackThumb={player.currentSong.thumb}
        isLoadingHighlight={player.isLoadingVideoHighlight}
        isPlaying={player.isPlaying}
        onVideoCameoChange={(active) => {
          isMobileVideoCameoActive = active;
        }}
      />

      <!-- Top Action Row: Top-Left Down Chevron, Top-Center Context, Top-Right Similar Songs Arrow -->
      <div bind:this={topChromeEl} class="h-12 w-full flex items-center justify-between flex-shrink-0 relative z-20 will-change-[transform,opacity]">
        <!-- Top Left: Down Chevron / Close Arrow in w-12 column matching TopBar Logo -->
        <div class="w-12 h-full flex items-center justify-center flex-shrink-0">
          <button
            type="button"
            onclick={onClose}
            class="w-10 h-10 rounded-full flex items-center justify-center text-neutral-400 hover:text-white active:scale-90 transition-[transform,color] duration-150 cursor-pointer"
            aria-label="Close bigger player"
          >
            <BackIcon size={24} strokeWidth={2.2} direction="down" />
          </button>
        </div>

        <!-- Top Center: Playing Context -->
        <div class="flex flex-col items-center justify-center min-w-0 px-2 text-center">
          <span class="text-[10px] font-mono tracking-widest uppercase text-neutral-500">PLAYING FROM</span>
          <span class="text-xs font-medium text-neutral-200 truncate max-w-[180px]">
            {player.currentContext.title || 'Vibes'}
          </span>
        </div>

        <!-- Top Right: Classic Similar Songs Arrow (Experimental moves both list arrows to the bottom corners) -->
        <div class="w-12 h-full flex items-center justify-center flex-shrink-0">
          {#if !settings.experimentalUi}
            <button
              type="button"
              onclick={() => openMobileDrawer('similar')}
              class="w-10 h-10 rounded-full flex items-center justify-center text-neutral-400 hover:text-white active:scale-90 transition-[transform,color] duration-150 cursor-pointer"
              aria-label="Open similar songs"
            >
              <svg class="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2.2">
                <path stroke-linecap="round" stroke-linejoin="round" d="M13.5 4.5L21 12m0 0l-7.5 7.5M21 12H3" />
              </svg>
            </button>
          {/if}
        </div>
      </div>

      <!-- Main Art in the Centre (Tap for Synced Lyrics; Morphs seamlessly from BottomPlayer) -->
      <div class="flex-1 w-full px-5 flex flex-col items-center justify-center min-h-0 my-auto py-1 relative z-30 overflow-visible">
        <div
          bind:this={heroArtSlotEl}
          class="relative {settings.experimentalUi ? 'w-[clamp(200px,min(76vw,35dvh),304px)]' : 'w-[min(76vw,300px,38dvh)]'} aspect-square flex-shrink-0 my-1 overflow-visible"
        >
        <div
          bind:this={heroArtTransformEl}
          data-squircle-morph="true"
          role="button"
          tabindex="0"
          onclick={handleArtClick}
          onkeydown={(e) => { if (e.key === 'Enter') toggleLyrics(); }}
          class="relative w-full h-full rounded-2xl overflow-hidden cursor-pointer will-change-transform {settings.experimentalUi && isMobileMorphSettled ? 'transition-[opacity,transform] ease-[cubic-bezier(0.22,1,0.36,1)] ' + (hideMobileHeroArt ? 'duration-1000 opacity-0 scale-[0.94] bg-transparent' : 'duration-700 opacity-100 scale-100 bg-[#0c0c0e]') : 'transition-none opacity-100 bg-[#0c0c0e]'}"
        >
          <!-- Album Art Image -->
          <div class="w-full h-full {!settings.experimentalUi && player.showLyrics ? 'brightness-[0.35] blur-md scale-105 will-change-[filter,transform]' : 'brightness-100 scale-100'} transition-[filter,transform] duration-300 ease-out">
            <TrackImage
              src={player.currentSong.thumb}
              songId={player.currentSong.id}
              alt={player.currentSong.title}
              class="w-full h-full object-cover select-none pointer-events-none"
              iconClass="w-20 h-20 text-neutral-600"
              highQuality={true}
              eager={true}
            />
          </div>

          <!-- Morph Vinyl Groove & Spindle Crossfade Overlay (Matches BottomPlayer disc cleanly at p -> 0) -->
          <div
            bind:this={heroVinylEl}
            class="absolute inset-0 rounded-full pointer-events-none opacity-0 z-10 border border-white/20"
          >
            <div class="absolute inset-0 rounded-full bg-gradient-to-tr from-white/15 via-transparent to-white/20"></div>
            <div class="absolute inset-[12%] rounded-full border border-white/10"></div>
            <div class="absolute inset-[24%] rounded-full border border-white/[0.07]"></div>
            <div class="absolute inset-0 flex items-center justify-center">
              <div class="w-1/4 h-1/4 rounded-full bg-black/95 border border-white/40 flex items-center justify-center shadow-lg">
                <div class="w-[36%] h-[36%] rounded-full bg-neutral-200"></div>
              </div>
            </div>
          </div>

          {#if player.isLoading}
            <div class="absolute inset-0 bg-black/70 flex items-center justify-center z-30">
              <div class="w-10 h-10 border-2 border-white border-t-transparent rounded-full animate-spin"></div>
            </div>
          {/if}

          <!-- Classic In-Artwork Lyrics Overlay (Experimental renders full-screen Spotify Lyrics instead) -->
          {#if !settings.experimentalUi}
            <div
              class="absolute inset-0 z-20 flex flex-col justify-center items-center transition-[opacity,visibility] duration-300 ease-[cubic-bezier(0.16,1,0.3,1)] {player.showLyrics && isVisible ? 'opacity-100 visible pointer-events-auto' : 'opacity-0 invisible pointer-events-none'}"
            >
              <!-- svelte-ignore a11y_no_static_element_interactions -->
              <div
                bind:this={lyricsContainerEl}
                onwheel={onUserLyricsWheel}
                ontouchstart={onUserLyricsTouchStart}
                ontouchmove={onUserLyricsTouchMove}
                class="w-full h-full overflow-y-auto px-6 py-24 flex flex-col items-center text-center gap-3 select-none no-scrollbar cursor-pointer"
                style="-webkit-mask-image: linear-gradient(to bottom, transparent 0%, black 14%, black 86%, transparent 100%); mask-image: linear-gradient(to bottom, transparent 0%, black 14%, black 86%, transparent 100%);"
              >
                {#if player.parsedLyrics.length > 0}
                  {#each player.parsedLyrics as line, i}
                    <!-- svelte-ignore a11y_click_events_have_key_events -->
                    <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
                    <p
                      data-lyric-index={i}
                      onclick={(e) => {
                        e.stopPropagation();
                        handleLyricLineSeek(line.time, i);
                      }}
                      class="w-full px-3 py-1.5 text-center leading-relaxed transition-[color,opacity,transform] duration-300 text-sm font-normal tracking-wide select-none cursor-pointer hover:text-white/90 active:scale-[0.98] {player.activeLyricIndex === i ? 'text-white opacity-100 [text-shadow:0_2px_12px_rgba(255,255,255,0.45)]' : 'text-white/35 opacity-70'}"
                    >
                      {line.text.trim() || '• • •'}
                    </p>
                  {/each}
                {:else if player.lyrics.plain}
                  <div class="whitespace-pre-line text-xs text-neutral-300 max-w-full px-4 leading-relaxed font-normal my-auto select-none pointer-events-none">
                    {player.lyrics.plain}
                  </div>
                {:else if player.isLoadingLyrics}
                  <div class="flex flex-col items-center justify-center my-auto gap-2 text-neutral-400 select-none pointer-events-none">
                    <div class="w-6 h-6 border-2 border-accent border-t-transparent rounded-full animate-spin"></div>
                    <span class="text-xs font-mono">LOADING LYRICS...</span>
                  </div>
                {:else}
                  <div class="flex items-center justify-center my-auto text-neutral-400 select-none pointer-events-none">
                    <p class="text-xs font-mono tracking-wider">NO LYRICS AVAILABLE</p>
                  </div>
                {/if}
              </div>
            </div>
          {/if}
        </div>
        </div>
      </div>

      <!-- Bottom Morphing Chrome Group (Title, Quick Actions, Progress, Controls, Playlist Row) -->
      <div bind:this={bottomChromeEl} class="w-full flex flex-col items-center flex-shrink-0 relative z-20 will-change-[transform,opacity]">
      {#if settings.experimentalUi}
        <!-- Experimental Mobile Layout: Centered Title & Artist + Sleep Timer / Instant Jam / Download -->
        <div class="w-full max-w-sm px-5 flex flex-col items-center text-center min-w-0 flex-shrink-0">
          <div bind:this={fullTitleEl} class="relative w-full overflow-hidden text-xl sm:text-2xl leading-tight">
            {#if isTitleOverflowing}
              <div
                class="flex items-center gap-8 whitespace-nowrap marquee-track"
                style="animation-duration: {marqueeTitleDuration}s; animation-play-state: {isVisible && (mobileDrawer === null || drawerAnimating.similar || drawerAnimating.collection) ? 'running' : 'paused'};"
              >
                <h2 class="text-xl sm:text-2xl font-semibold text-white tracking-tight leading-tight">{cleanTitle}</h2>
                <h2 class="text-xl sm:text-2xl font-semibold text-white tracking-tight leading-tight">{cleanTitle}</h2>
              </div>
            {:else}
              <h2 class="text-xl sm:text-2xl font-semibold text-white tracking-tight truncate w-full text-center leading-tight">
                {cleanTitle}
              </h2>
            {/if}
          </div>

          <div
            bind:this={fullArtistEl}
            role="button"
            tabindex="0"
            onclick={() => player.currentSong && navigationStore.openArtistByName(player.currentSong.artist, player.currentSong.artist_id)}
            onkeydown={(e) => { if (e.key === 'Enter' && player.currentSong) navigationStore.openArtistByName(player.currentSong.artist, player.currentSong.artist_id); }}
            class="relative w-full overflow-hidden mt-1 cursor-pointer group text-sm leading-tight"
            title="Open artist"
          >
            {#if isArtistOverflowing}
              <div
                class="flex items-center gap-8 whitespace-nowrap marquee-track"
                style="animation-duration: {marqueeArtistDuration}s; animation-play-state: {isVisible && (mobileDrawer === null || drawerAnimating.similar || drawerAnimating.collection) ? 'running' : 'paused'};"
              >
                <p class="text-sm font-medium text-neutral-400 group-hover:text-white transition-colors leading-tight">{cleanArtist}</p>
                <p class="text-sm font-medium text-neutral-400 group-hover:text-white transition-colors leading-tight">{cleanArtist}</p>
              </div>
            {:else}
              <p class="text-sm font-medium text-neutral-400 group-hover:text-white transition-colors truncate w-full text-center leading-tight">
                {cleanArtist}
              </p>
            {/if}
          </div>

          <!-- Quick Action Row: 6 Icon-Only Buttons (Sleep · Jam · Save · Playlist · Lyrics · Share) -->
          <div bind:this={quickActionsEl} class="w-full flex items-center justify-between gap-2 mt-[clamp(12px,2.2dvh,20px)] relative will-change-[transform,opacity]">
            <!-- 1. Sleep Timer -->
            <button
              type="button"
              onclick={() => (showSleepTimerMenu = !showSleepTimerMenu)}
              class="relative w-11 h-11 rounded-full vibes-squircle inline-flex items-center justify-center transition-[transform,background-color,color] duration-150 cursor-pointer active:scale-90 {player.sleepTimerMode !== 'off'
                ? 'bg-accent/22 text-accent'
                : 'bg-white/[0.08] hover:bg-white/[0.15] text-neutral-100'}"
              aria-label={player.sleepTimerMode !== 'off' ? `Sleep timer (${sleepTimerLabel})` : 'Sleep timer'}
              title={player.sleepTimerMode !== 'off' ? `Sleep timer: ${sleepTimerLabel}` : 'Sleep timer'}
            >
              <svg class="w-[19px] h-[19px]" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2">
                <path stroke-linecap="round" stroke-linejoin="round" d="M21 12.79A9 9 0 1111.21 3 7 7 0 0021 12.79z" />
              </svg>
              {#if player.sleepTimerMode !== 'off'}
                <span class="absolute top-2 right-2 w-1.5 h-1.5 rounded-full bg-accent"></span>
              {/if}
            </button>

            <!-- 2. Instant Jam -->
            <button
              type="button"
              onclick={() => void handleInstantJam()}
              disabled={isStartingInstantJam}
              class="relative w-11 h-11 rounded-full vibes-squircle inline-flex items-center justify-center transition-[transform,background-color,color] duration-150 cursor-pointer active:scale-90 disabled:opacity-50 {jamStore.status === 'connected'
                ? 'bg-emerald-500/20 text-emerald-300'
                : 'bg-white/[0.08] hover:bg-white/[0.15] text-neutral-100'}"
              aria-label={jamStore.status === 'connected' ? `Live Jam (${jamStore.peerCount})` : 'Start Instant Jam'}
              title={jamStore.status === 'connected' ? `Live Jam (${jamStore.peerCount})` : 'Start Instant Jam & copy link'}
            >
              {#if isStartingInstantJam}
                <div class="w-4 h-4 border-2 border-current border-t-transparent rounded-full animate-spin"></div>
              {:else}
                <svg class="w-[19px] h-[19px]" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2">
                  <path stroke-linecap="round" stroke-linejoin="round" d="M8.5 16.5a5 5 0 010-7m7 7a5 5 0 000-7M5 20a10 10 0 010-14m14 14a10 10 0 000-14" />
                  <circle cx="12" cy="12" r="1.6" fill="currentColor" />
                </svg>
                {#if jamStore.status === 'connected'}
                  <span class="absolute top-2 right-2 w-1.5 h-1.5 rounded-full bg-emerald-400"></span>
                {/if}
              {/if}
            </button>

            <!-- 3. Save / Download -->
            <button
              type="button"
              onclick={() => player.toggleDownload()}
              disabled={player.isDownloading}
              class="w-11 h-11 rounded-full vibes-squircle inline-flex items-center justify-center transition-[transform,background-color,color] duration-150 cursor-pointer active:scale-90 disabled:opacity-50 {player.isCached
                ? 'bg-accent/22 text-accent'
                : 'bg-white/[0.08] hover:bg-white/[0.15] text-neutral-100'}"
              aria-label={player.isCached ? 'Saved offline' : 'Download song'}
              title={player.isCached ? 'Saved offline' : 'Download offline'}
            >
              <DownloadIcon isDownloading={player.isDownloading} isSaved={player.isCached} size={19} strokeWidth={2.1} />
            </button>

            <!-- 4. Playlist -->
            <button
              type="button"
              onclick={() => (showMobilePlaylistMenu = true)}
              class="w-11 h-11 rounded-full vibes-squircle inline-flex items-center justify-center transition-[transform,background-color,color] duration-150 cursor-pointer active:scale-90 {isCurrentSongInAnyPlaylist
                ? 'bg-accent/22 text-accent'
                : 'bg-white/[0.08] hover:bg-white/[0.15] text-neutral-100'}"
              aria-label="Add to playlist"
              title="Add to playlist"
            >
              <svg class="w-[19px] h-[19px]" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2">
                <path stroke-linecap="round" stroke-linejoin="round" d="M4 6h12M4 12h12M4 18h7M18 13v6m-3-3h6" />
              </svg>
            </button>

            <!-- 5. Lyrics -->
            <button
              type="button"
              onclick={toggleLyrics}
              class="w-11 h-11 rounded-full vibes-squircle inline-flex items-center justify-center transition-[transform,background-color,color] duration-150 cursor-pointer active:scale-90 {player.showLyrics
                ? 'bg-white text-black'
                : 'bg-white/[0.08] hover:bg-white/[0.15] text-neutral-100'}"
              aria-label={player.showLyrics ? 'Close lyrics' : 'Show lyrics'}
              title={player.showLyrics ? 'Close lyrics' : 'Lyrics'}
            >
              <svg class="w-[19px] h-[19px]" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2">
                <path stroke-linecap="round" stroke-linejoin="round" d="M7.5 8.25h9m-9 3.75h5.25M5.25 19.5l1.5-3.75H5.25A2.25 2.25 0 013 13.5v-6A2.25 2.25 0 015.25 5.25h13.5A2.25 2.25 0 0121 7.5v6a2.25 2.25 0 01-2.25 2.25H10.5l-5.25 3.75z" />
              </svg>
            </button>

            <!-- 6. Share Story Card -->
            <button
              type="button"
              onclick={handleShareButton}
              class="w-11 h-11 rounded-full vibes-squircle inline-flex items-center justify-center transition-[transform,background-color,color] duration-150 cursor-pointer active:scale-90 bg-white/[0.08] hover:bg-white/[0.15] text-neutral-100"
              aria-label="Share song card"
              title="Share story card"
            >
              <svg class="w-[19px] h-[19px]" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2">
                <path stroke-linecap="round" stroke-linejoin="round" d="M4 12v7a2 2 0 002 2h12a2 2 0 002-2v-7M16 6l-4-4-4 4M12 2v13" />
              </svg>
            </button>
          </div>
        </div>
      {:else}
        <!-- Classic Mobile Layout: Song Name & Artist on Left, Download Button on Right Edge -->
        <div class="w-full max-w-sm px-4 flex items-center justify-between min-w-0 flex-shrink-0">
          <!-- Title & Artist -->
          <div class="flex-1 min-w-0 pr-3 flex flex-col items-start">
            <!-- Song Name -->
            <div class="relative w-full overflow-hidden">
              {#if isTitleOverflowing}
                <div
                  class="flex items-center gap-8 whitespace-nowrap marquee-track"
                  style="animation-duration: {marqueeTitleDuration}s; animation-play-state: {isVisible && (mobileDrawer === null || drawerAnimating.similar || drawerAnimating.collection) ? 'running' : 'paused'};"
                >
                  <h2 class="text-xl sm:text-2xl font-bold text-white tracking-tight leading-tight">{cleanTitle}</h2>
                  <h2 class="text-xl sm:text-2xl font-bold text-white tracking-tight leading-tight">{cleanTitle}</h2>
                </div>
              {:else}
                <h2 class="text-xl sm:text-2xl font-bold text-white tracking-tight truncate w-full leading-tight">
                  {cleanTitle}
                </h2>
              {/if}
            </div>

            <!-- Clickable Artist Name -->
            <div
              role="button"
              tabindex="0"
              onclick={() => player.currentSong && navigationStore.openArtistByName(player.currentSong.artist, player.currentSong.artist_id)}
              onkeydown={(e) => { if (e.key === 'Enter' && player.currentSong) navigationStore.openArtistByName(player.currentSong.artist, player.currentSong.artist_id); }}
              class="relative w-full overflow-hidden mt-1 cursor-pointer group"
              title="Open artist"
            >
              {#if isArtistOverflowing}
                <div
                  class="flex items-center gap-8 whitespace-nowrap marquee-track"
                  style="animation-duration: {marqueeArtistDuration}s; animation-play-state: {isVisible && (mobileDrawer === null || drawerAnimating.similar || drawerAnimating.collection) ? 'running' : 'paused'};"
                >
                  <p class="text-sm font-medium text-neutral-400 group-hover:text-white transition-colors leading-tight">{cleanArtist}</p>
                  <p class="text-sm font-medium text-neutral-400 group-hover:text-white transition-colors leading-tight">{cleanArtist}</p>
                </div>
              {:else}
                <p class="text-sm font-medium text-neutral-400 group-hover:text-white transition-colors truncate w-full leading-tight">
                  {cleanArtist}
                </p>
              {/if}
            </div>
          </div>

          <!-- Download Button on the Right Edge -->
          <button
            type="button"
            onclick={() => player.toggleDownload()}
            disabled={player.isDownloading}
            class="w-11 h-11 rounded-full flex items-center justify-center flex-shrink-0 transition-[transform,color] duration-150 cursor-pointer active:scale-90 {player.isCached ? 'text-accent' : 'text-neutral-400 hover:text-white'}"
            aria-label="Download song"
          >
            <DownloadIcon isDownloading={player.isDownloading} isSaved={player.isCached} size={24} strokeWidth={2} />
          </button>
        </div>
      {/if}

      <!-- Below Artist: Animated Wave Progress Bar & Time Stamps -->
      <div bind:this={progressGroupEl} class="w-full max-w-sm px-4 mt-[clamp(10px,1.8dvh,16px)] flex flex-col gap-1.5 flex-shrink-0">
        <div bind:this={fullWaveEl} class="w-full">
          <WaveProgressBar
            height={24}
            class="w-full"
            active={isVisible && (!settings.experimentalUi || isMobileMorphSettled) && (mobileDrawer === null || drawerAnimating.similar || drawerAnimating.collection)}
          />
        </div>

        <!-- Below Progress Line: Time Stamps -->
        <div bind:this={fullWaveTimestampsEl} class="flex items-center justify-between text-xs font-mono text-neutral-400 select-none px-0.5 will-change-[transform,opacity]">
          <span>{formatTime(player.currentTime)}</span>
          <span>{formatTime(player.duration)}</span>
        </div>
      </div>

      <!-- Below Time Stamps: Main 5 Controls -->
      <div class="w-full max-w-sm px-4 mt-[clamp(6px,1.4dvh,12px)] flex items-center justify-between select-none flex-shrink-0">
        <!-- 1. Heart / Like -->
        <button
          bind:this={likeBtnEl}
          onclick={() => player.toggleLike()}
          class="w-11 h-11 rounded-full flex items-center justify-center text-neutral-400 active:scale-90 transition-[transform,color] duration-150 cursor-pointer will-change-[transform,opacity] {player.isLiked ? 'text-accent' : ''}"
          aria-label={player.isLiked ? 'Unlike' : 'Like'}
        >
          <HeartIcon isLiked={player.isLiked} size={24} strokeWidth={2} />
        </button>

        <!-- 2. Previous Track -->
        <button
          bind:this={prevBtnEl}
          onclick={() => player.prev()}
          class="w-12 h-12 rounded-full flex items-center justify-center text-white active:scale-90 transition-transform duration-150 cursor-pointer will-change-[transform,opacity]"
          aria-label="Previous track"
        >
          <PrevIcon size={28} />
        </button>

        <!-- 3. Play / Pause (Large Center Button, Outer Circle Removed, Bigger Icon) -->
        <button
          onclick={() => player.togglePlay()}
          class="text-white hover:scale-105 active:scale-90 transition-transform duration-150 cursor-pointer flex items-center justify-center flex-shrink-0 p-2 mx-2"
          aria-label={player.isPlaying ? 'Pause' : 'Play'}
        >
          <div bind:this={fullPlayBtnEl} class="inline-flex items-center justify-center w-16 h-16 flex-shrink-0">
            <PlayPauseIcon
              isPlaying={player.isPlaying}
              isLoading={player.isLoading}
              size={64}
            />
          </div>
        </button>

        <!-- 4. Next Track -->
        <button
          bind:this={nextBtnEl}
          onclick={() => player.next()}
          class="w-12 h-12 rounded-full flex items-center justify-center text-white active:scale-90 transition-transform duration-150 cursor-pointer will-change-[transform,opacity]"
          aria-label="Next track"
        >
          <NextIcon size={28} />
        </button>

        <!-- 5. Repeat / Shuffle Mode -->
        <button
          bind:this={repeatBtnEl}
          onclick={() => player.toggleRepeat()}
          class="w-11 h-11 rounded-full flex items-center justify-center text-neutral-400 active:scale-90 transition-[transform,color] duration-150 cursor-pointer will-change-[transform,opacity] {player.repeatMode !== 'off' ? 'text-accent' : ''}"
          aria-label="Toggle repeat or shuffle mode"
        >
          <RepeatIcon mode={player.repeatMode} size={33} />
        </button>
      </div>

      <!-- Bottom Row: Experimental = Bottom-Left Similar Songs & Bottom-Right Collection Arrows; Classic = Center Playlist + Bottom-Right Arrow -->
      <div bind:this={bottomActionsEl} class="w-full h-12 mt-2 px-1 flex items-center justify-between select-none flex-shrink-0 z-20 will-change-[transform,opacity]">
        {#if settings.experimentalUi}
          <div class="w-12 h-full flex items-center justify-center flex-shrink-0">
            <button
              type="button"
              onclick={() => openMobileDrawer('similar')}
              class="w-10 h-10 rounded-full flex items-center justify-center text-neutral-400 hover:text-white active:scale-90 transition-[transform,color] duration-150 cursor-pointer"
              aria-label="Open similar songs"
              title="Similar songs"
            >
              <svg class="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2.2">
                <path stroke-linecap="round" stroke-linejoin="round" d="M10.5 19.5L3 12m0 0l7.5-7.5M3 12h18" />
              </svg>
            </button>
          </div>

          <div class="flex-1"></div>

          <div class="w-12 h-full flex items-center justify-center flex-shrink-0">
            {#if hasCollectionContext}
              <button
                type="button"
                onclick={() => openMobileDrawer('collection')}
                class="w-10 h-10 rounded-full flex items-center justify-center text-neutral-400 hover:text-white active:scale-90 transition-[transform,color] duration-150 cursor-pointer"
                aria-label="Open {collectionTitle}"
                title={collectionTitle}
              >
                <svg class="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2.2">
                  <path stroke-linecap="round" stroke-linejoin="round" d="M13.5 4.5L21 12m0 0l-7.5 7.5M21 12H3" />
                </svg>
              </button>
            {/if}
          </div>
        {:else}
          <div class="w-12 h-full flex-shrink-0"></div>

          <button
            type="button"
            onclick={() => (showMobilePlaylistMenu = true)}
            class="w-12 h-12 rounded-full flex items-center justify-center transition-[transform,color] duration-150 cursor-pointer active:scale-90 {isCurrentSongInAnyPlaylist ? 'text-accent' : 'text-neutral-400 hover:text-white'}"
            aria-label="Add to playlist"
          >
            <svg class="w-6 h-6" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2">
              <path stroke-linecap="round" stroke-linejoin="round" d="M4 6h16M4 12h16M4 18h10" />
            </svg>
          </button>

          <div class="w-12 h-full flex items-center justify-center flex-shrink-0">
            {#if hasCollectionContext}
              <button
                type="button"
                onclick={() => openMobileDrawer('collection')}
                class="w-10 h-10 rounded-full flex items-center justify-center text-neutral-400 hover:text-white active:scale-90 transition-[transform,color] duration-150 cursor-pointer"
                aria-label="Open {collectionTitle}"
              >
                <svg class="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2.2">
                  <path stroke-linecap="round" stroke-linejoin="round" d="M13.5 4.5L21 12m0 0l-7.5 7.5M21 12H3" />
                </svg>
              </button>
            {/if}
          </div>
        {/if}
      </div>
      </div>

      {#if settings.experimentalUi}
        <!-- Shared-Element Flight Clones (1:1 from miniplayer: Title, Artist, Play/Pause, WaveProgressBar) -->
        <div
          bind:this={morphSharedLayerEl}
          class="absolute inset-0 z-[35] pointer-events-none overflow-hidden invisible opacity-0"
          aria-hidden="true"
        >
          <div
            bind:this={morphTitleEl}
            class="absolute top-0 left-0 inline-block max-w-[min(calc(100vw-2.5rem),21.5rem)] text-xl sm:text-2xl font-semibold text-white tracking-tight leading-tight whitespace-nowrap truncate origin-center will-change-[transform,opacity]"
          >
            {cleanTitle}
          </div>
          <div
            bind:this={morphArtistEl}
            class="absolute top-0 left-0 inline-block max-w-[min(calc(100vw-2.5rem),21.5rem)] text-sm font-medium text-neutral-400 leading-tight whitespace-nowrap truncate origin-center will-change-[transform,opacity]"
          >
            {cleanArtist}
          </div>
          <canvas
            bind:this={morphWaveCanvasEl}
            data-morph-wave="true"
            class="absolute top-0 left-0 block pointer-events-none origin-top-left will-change-transform"
          ></canvas>
          <div
            bind:this={morphPlayEl}
            class="absolute top-0 left-0 w-16 h-16 flex items-center justify-center text-white origin-center will-change-[transform,opacity]"
          >
            <div
              bind:this={morphPlayHaloEl}
              class="absolute inset-[-10px] rounded-full pointer-events-none opacity-0 will-change-[transform,opacity]"
            ></div>
            <PlayPauseIcon
              isPlaying={player.isPlaying}
              isLoading={player.isLoading}
              size={64}
              paused={!isVisible && !isMobileMorphSettled}
            />
          </div>
        </div>
      {/if}

      <!-- Fullscreen Spotify-Style Solid Dominant-Color Lyrics (Mobile Experimental UI) -->
      {#if settings.experimentalUi}
        <div
          class="absolute inset-0 z-[45] flex flex-col justify-between transition-[opacity,transform,visibility,background-color] duration-300 ease-[cubic-bezier(0.16,1,0.3,1)] will-change-[transform,opacity] {spotifyLyricsOpen ? 'opacity-100 translate-y-0 visible pointer-events-auto' : 'opacity-0 translate-y-6 invisible pointer-events-none'}"
          style="background-color: {lyricsBgColor}; padding-top: env(safe-area-inset-top, 0px); padding-bottom: max(env(safe-area-inset-bottom, 0px), 16px);"
          aria-hidden={!spotifyLyricsOpen}
        >
          <!-- Minimal Spotify Lyrics Header -->
          <div class="flex items-center justify-between gap-3 px-5 pt-3 pb-3 flex-shrink-0">
            <div class="flex items-center gap-3 min-w-0 flex-1">
              <div class="w-11 h-11 rounded-xl vibes-squircle overflow-hidden bg-black/25 flex-shrink-0 shadow-[0_8px_22px_rgba(0,0,0,0.28)]">
                <TrackImage
                  src={player.currentSong.thumb}
                  songId={player.currentSong.id}
                  alt={player.currentSong.title}
                  class="w-full h-full object-cover"
                  highQuality={true}
                  eager={spotifyLyricsOpen}
                />
              </div>
              <div class="flex flex-col min-w-0 flex-1">
                <span class="text-[15px] font-bold text-white leading-tight truncate">{cleanTitle}</span>
                <span class="text-xs font-medium text-white/75 leading-tight truncate mt-0.5">{cleanArtist}</span>
              </div>
            </div>

            <button
              type="button"
              onclick={() => (player.showLyrics = false)}
              class="w-10 h-10 rounded-full bg-black/22 hover:bg-black/35 text-white flex items-center justify-center active:scale-90 transition-[transform,background-color] duration-150 cursor-pointer flex-shrink-0"
              aria-label="Close lyrics"
              title="Close lyrics"
            >
              <BackIcon size={22} strokeWidth={2.3} direction="down" />
            </button>
          </div>

          <!-- Huge Bold Left-Aligned Scrollable Lyrics Canvas -->
          <!-- svelte-ignore a11y_no_static_element_interactions -->
          <div
            bind:this={lyricsContainerEl}
            onwheel={onUserLyricsWheel}
            ontouchstart={onUserLyricsTouchStart}
            ontouchmove={onUserLyricsTouchMove}
            class="flex-1 w-full overflow-y-auto px-6 pt-8 pb-28 flex flex-col gap-4 select-none no-scrollbar"
            style="-webkit-mask-image: linear-gradient(to bottom, transparent 0%, black 7%, black 90%, transparent 100%); mask-image: linear-gradient(to bottom, transparent 0%, black 7%, black 90%, transparent 100%); touch-action: pan-y;"
          >
            {#if player.parsedLyrics.length > 0}
              {#each player.parsedLyrics as line, i}
                {@const isActive = player.activeLyricIndex === i}
                {@const isPast = player.activeLyricIndex > i}
                {@const text = line.text.trim()}
                <!-- svelte-ignore a11y_click_events_have_key_events -->
                <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
                <p
                  data-lyric-index={i}
                  onclick={() => handleLyricLineSeek(line.time, i)}
                  class="w-full text-left font-bold text-[25px] sm:text-[30px] leading-[1.28] tracking-[-0.02em] origin-left transition-[color,opacity,transform] duration-250 ease-out cursor-pointer active:opacity-85 {isActive ? 'text-white opacity-100 scale-[1.015]' : isPast ? 'text-white/58 opacity-95 scale-100' : 'text-white/40 opacity-90 scale-100'}"
                >
                  {#if text}
                    {text}
                  {:else}
                    <span class="inline-flex items-center gap-2 py-1">
                      <span class="w-2.5 h-2.5 rounded-full bg-current {isActive && player.isPlaying ? 'animate-pulse' : ''}"></span>
                      <span class="w-2.5 h-2.5 rounded-full bg-current {isActive && player.isPlaying ? 'animate-pulse [animation-delay:180ms]' : ''}"></span>
                      <span class="w-2.5 h-2.5 rounded-full bg-current {isActive && player.isPlaying ? 'animate-pulse [animation-delay:360ms]' : ''}"></span>
                    </span>
                  {/if}
                </p>
              {/each}
            {:else if player.lyrics.plain}
              <div class="whitespace-pre-line text-left text-[24px] font-bold leading-[1.34] tracking-[-0.02em] text-white/94 pb-8 select-none">
                {player.lyrics.plain}
              </div>
            {:else if player.isLoadingLyrics}
              <div class="flex flex-col items-start justify-center my-auto gap-3 text-white/85">
                <div class="w-7 h-7 border-[3px] border-white border-t-transparent rounded-full animate-spin"></div>
                <span class="text-xl font-extrabold tracking-tight">Loading lyrics…</span>
              </div>
            {:else}
              <div class="flex flex-col items-start justify-center my-auto gap-1.5 text-white/85">
                <p class="text-2xl font-extrabold tracking-tight leading-tight">No lyrics yet for this track.</p>
                <p class="text-sm font-medium text-white/60">Tap below to head back to the player.</p>
              </div>
            {/if}
          </div>

          <!-- Compact Spotify Playback Footer on Same Solid Dominant Color -->
          <div class="w-full px-6 pt-3 pb-1 flex flex-col gap-2.5 flex-shrink-0">
            <div class="flex flex-col gap-1">
              <WaveProgressBar
                height={20}
                amplitude={2.2}
                wavelength={22}
                thumbRadius={5}
                trackThickness={3}
                colorOverride="#ffffff"
                trackColorOverride="rgba(255,255,255,0.28)"
                class="w-full"
                active={spotifyLyricsOpen}
              />
              <div class="flex items-center justify-between text-[11px] font-mono text-white/75 select-none px-0.5">
                <span>{formatTime(player.currentTime)}</span>
                <span>{formatTime(player.duration)}</span>
              </div>
            </div>

            <div class="flex items-center justify-center gap-8 pt-0.5">
              <button
                type="button"
                onclick={() => player.prev()}
                class="w-11 h-11 rounded-full flex items-center justify-center text-white/90 hover:text-white active:scale-90 transition-transform cursor-pointer"
                aria-label="Previous track"
              >
                <PrevIcon size={26} />
              </button>

              <button
                type="button"
                onclick={() => player.togglePlay()}
                class="w-14 h-14 rounded-full bg-white text-black shadow-[0_10px_28px_rgba(0,0,0,0.28)] flex items-center justify-center active:scale-92 transition-transform cursor-pointer"
                aria-label={player.isPlaying ? 'Pause' : 'Play'}
              >
                <PlayPauseIcon isPlaying={player.isPlaying} isLoading={player.isLoading} size={28} />
              </button>

              <button
                type="button"
                onclick={() => player.next()}
                class="w-11 h-11 rounded-full flex items-center justify-center text-white/90 hover:text-white active:scale-90 transition-transform cursor-pointer"
                aria-label="Next track"
              >
                <NextIcon size={26} />
              </button>
            </div>
          </div>
        </div>
      {/if}

      <!-- Clipped Horizontal Drawer Layer (Similar Songs & Collection Queue) -->
      <div class="absolute inset-0 z-40 overflow-hidden pointer-events-none">
        <!-- Slide-over Similar Songs Drawer (Always available from Top-Right) -->
        {@render mobileQueueDrawer('similar', 'Similar Songs', similarTotalTracks)}

        <!-- Slide-over Playlist / Liked / Saved Drawer (Shown for collection contexts from Bottom-Right) -->
        {#if hasCollectionContext}
          {@render mobileQueueDrawer('collection', collectionTitle, collectionTotalTracks)}
        {/if}
      </div>

      <!-- Mobile Playlist Bottom Sheet (Smooth Slide-Up Card with Pure Black Background) -->
      <!-- svelte-ignore a11y_click_events_have_key_events -->
      <!-- svelte-ignore a11y_no_static_element_interactions -->
      <div
        class="fixed inset-0 z-50 bg-black/80 flex items-end justify-center transition-[opacity,visibility] duration-300 {showMobilePlaylistMenu && isVisible ? 'opacity-100 visible pointer-events-auto' : 'opacity-0 invisible pointer-events-none'}"
        onclick={() => { showMobilePlaylistMenu = false; isCreatingPlaylist = false; }}
      >
        <div
          class="w-full max-w-md bg-[#0b0b0f] rounded-t-3xl p-5 pb-8 flex flex-col gap-3 max-h-[70vh] shadow-[0_-16px_48px_rgba(0,0,0,0.95)] transform will-change-transform transition-transform duration-300 ease-[cubic-bezier(0.16,1,0.3,1)] {showMobilePlaylistMenu && isVisible ? 'translate-y-0' : 'translate-y-full'}"
          onclick={(e) => e.stopPropagation()}
        >
          <!-- Minimalist Top Bar: Just the Plus Button to add a new playlist -->
          <div class="flex items-center justify-end w-full">
            <button
              type="button"
              onclick={() => (isCreatingPlaylist = !isCreatingPlaylist)}
              class="w-9 h-9 rounded-full bg-white/10 hover:bg-white/20 active:scale-90 flex items-center justify-center text-white transition-[transform,background-color] cursor-pointer"
              aria-label="Add new playlist"
            >
              <svg class="w-5 h-5 transition-transform duration-200 {isCreatingPlaylist ? 'rotate-45' : ''}" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2.2">
                <path stroke-linecap="round" stroke-linejoin="round" d="M12 4.5v15m7.5-7.5h-15" />
              </svg>
            </button>
          </div>

          {#if isCreatingPlaylist}
            <form
              onsubmit={(e) => { e.preventDefault(); handleCreatePlaylistMobile(); }}
              class="flex items-center gap-2"
            >
              <input
                type="text"
                maxlength={MAX_PLAYLIST_NAME_LENGTH}
                bind:value={newPlaylistInput}
                oninput={(e) => { newPlaylistInput = playlistStore.sanitizeNameInput((e.currentTarget as HTMLInputElement).value); }}
                onpaste={(e) => { const el = e.currentTarget as HTMLInputElement; playlistStore.notifyIfOversizedPaste(e, newPlaylistInput.length, (el.selectionEnd ?? 0) - (el.selectionStart ?? 0)); }}
                placeholder="Playlist name..."
                class="flex-1 bg-white/[0.07] focus:bg-white/[0.11] rounded-xl px-3.5 py-2.5 text-xs text-white placeholder-neutral-500 focus:outline-none transition-colors font-sans"
              />
              <button
                type="submit"
                disabled={!newPlaylistInput.trim()}
                class="px-4 py-2.5 rounded-xl bg-white text-black font-semibold text-xs active:scale-95 disabled:opacity-30 disabled:pointer-events-none transition-all cursor-pointer font-sans"
              >
                Add
              </button>
            </form>
          {/if}

          <!-- Playlists List -->
          <div class="flex-1 overflow-y-auto flex flex-col gap-1 max-h-60 no-scrollbar">
            {#if playlistStore.playlists.length === 0}
              <p class="text-center py-6 text-xs font-mono text-neutral-600">NO PLAYLISTS YET</p>
            {:else}
              {#each playlistStore.playlists as pl}
                {@const inPl = player.currentSong ? playlistStore.isSongInPlaylist(pl.id, player.currentSong.id) : false}
                <button
                  type="button"
                  onclick={() => player.currentSong && playlistStore.toggleSong(pl.id, player.currentSong)}
                  class="flex items-center justify-between w-full px-3.5 py-3 rounded-2xl hover:bg-white/[0.04] active:bg-white/[0.08] transition-colors cursor-pointer text-left {inPl ? 'bg-white/[0.06]' : ''}"
                >
                  <div class="flex-1 min-w-0 pr-3">
                    <p class="text-sm font-medium {inPl ? 'text-accent' : 'text-white'} truncate">{pl.name}</p>
                    <p class="text-[11px] font-mono text-neutral-500 mt-0.5">{pl.songs.length} tracks</p>
                  </div>
                  {#if inPl}
                    <svg class="w-5 h-5 text-accent flex-shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2.5">
                      <path stroke-linecap="round" stroke-linejoin="round" d="M5 13l4 4L19 7" />
                    </svg>
                  {/if}
                </button>
              {/each}
            {/if}
          </div>
        </div>
      </div>
    </div>
  {:else}
    <div class="my-auto flex flex-col items-center justify-center text-center gap-2">
      <p class="text-xs font-mono text-neutral-500">NO TRACK SELECTED</p>
    </div>
  {/if}
{:else}
  <!-- Desktop Windows Layout -->
  <div class="flex-1 h-full overflow-hidden px-4 sm:px-6 md:px-8 pt-2 pb-[88px] flex flex-col justify-between items-center select-none w-full font-sans bg-black relative">
  {#if player.currentSong}
    <!-- Full-Bleed Softly Dimmed Video Cameo (Desktop Experimental UI) -->
    <AmbientVideoBackdrop
      enabled={desktopVideoEnabled}
      highlight={player.videoHighlight}
      songId={player.currentSong.id}
      fallbackThumb={player.currentSong.thumb}
      isLoadingHighlight={player.isLoadingVideoHighlight}
      isPlaying={player.isPlaying}
      onVideoCameoChange={(active) => {
        isDesktopVideoCameoActive = active;
      }}
    />

    <!-- Top Bar Action Row: Now Playing Context Indicator on Left, Similar Songs Arrow on Right -->
    <div class="w-full flex items-center justify-between px-2 pt-1 flex-shrink-0 z-30">
      <!-- Now Playing Context Indicator -->
      <div class="flex items-center gap-2 text-xs font-mono text-neutral-400 select-none min-w-0 pr-4">
        {#if onClose}
          <button
            type="button"
            onclick={onClose}
            class="w-7 h-7 rounded-full flex items-center justify-center text-neutral-400 hover:text-white hover:bg-white/10 active:scale-90 transition-all cursor-pointer flex-shrink-0 -ml-1"
            title="Minimize (Esc)"
            aria-label="Minimize player"
          >
            <BackIcon size={18} strokeWidth={2.2} direction="down" />
          </button>
        {/if}
        <div class="flex items-center gap-1.5 min-w-0">
          <span class="text-neutral-500 uppercase tracking-wider text-[10px] sm:text-xs flex-shrink-0">PLAYING FROM</span>
          <span class="text-white font-medium truncate text-xs sm:text-sm">
            {player.currentContext.title}
          </span>
        </div>
      </div>

      <button
        type="button"
        onclick={() => toggleDesktopPanel('similar')}
        class="p-2 text-neutral-500 hover:text-white transition-colors cursor-pointer flex-shrink-0"
        title={desktopPanel === 'similar' ? 'Hide similar songs' : 'Show similar songs'}
        aria-label="Toggle similar songs"
      >
        <svg
          class="w-5 h-5 transition-transform duration-500 ease-[cubic-bezier(0.16,1,0.3,1)] {desktopPanel === 'similar' ? 'rotate-180 text-white' : 'text-neutral-500 hover:text-white'}"
          fill="none"
          viewBox="0 0 24 24"
          stroke="currentColor"
          stroke-width="2"
        >
          <path stroke-linecap="round" stroke-linejoin="round" d="M13.5 4.5L21 12m0 0l-7.5 7.5M21 12H3" />
        </svg>
      </button>
    </div>

    <!-- Main Content Area: Slides Art to Left, Reveals Similar Songs or Collection on Right -->
    <div class="flex-1 w-full flex items-center justify-center overflow-hidden py-1 sm:py-2 min-h-0 gap-6 md:gap-10 lg:gap-16 relative z-20">
      <!-- Left Column: Album Art + Lyrics + Info (Smoothly glides left on toggle) -->
      <div
        class="flex flex-col items-center justify-center transition-all duration-500 ease-[cubic-bezier(0.16,1,0.3,1)] gap-3 sm:gap-4 md:gap-5 min-h-0 {showDesktopPanel ? 'max-w-[48%] -translate-x-2' : 'w-full max-w-lg translate-x-0'}"
      >
        <!-- Album Artwork / ViMusic-style Synced Lyrics (Click to toggle smoothly) -->
        <div
          role="button"
          tabindex="0"
          onclick={handleArtClick}
          onkeydown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleLyrics(); } }}
          class="relative aspect-square rounded-2xl overflow-hidden cursor-pointer transition-[opacity,transform,width,height,max-width,max-height,box-shadow] ease-[cubic-bezier(0.22,1,0.36,1)] min-h-[160px] {hideDesktopHeroArt ? 'duration-1000 opacity-0 scale-[0.94] bg-transparent shadow-none' : 'duration-700 opacity-100 scale-100 bg-[#0c0c0e] shadow-2xl'}"
          style={showDesktopPanel
            ? 'width: min(320px, calc(100vh - 300px), 100%); height: min(320px, calc(100vh - 300px), 100%); max-width: min(100%, 320px); max-height: calc(100vh - 300px);'
            : 'width: min(420px, calc(100vh - 300px), 100%); height: min(420px, calc(100vh - 300px), 100%); max-width: min(100%, 420px); max-height: calc(100vh - 300px);'}
        >
          <!-- Album Art Image (Pure smooth GPU blur & subtle darkening) -->
          <div
            class="w-full h-full transition-[filter,transform] duration-500 ease-[cubic-bezier(0.16,1,0.3,1)] {player.showLyrics ? 'brightness-[0.38] blur-md scale-[1.04] will-change-[filter,transform]' : 'brightness-100 scale-100'}"
          >
            <TrackImage
              src={player.currentSong.thumb}
              songId={player.currentSong.id}
              alt={player.currentSong.title}
              class="w-full h-full object-cover select-none pointer-events-none"
              iconClass="w-24 h-24 text-neutral-600"
              highQuality={true}
            />
          </div>

          {#if player.isLoading}
            <div class="absolute inset-0 bg-black/70 flex items-center justify-center z-30">
              <div class="w-10 h-10 border-2 border-white border-t-transparent rounded-full animate-spin"></div>
            </div>
          {/if}

          <!-- Synchronized Lyrics Overlay (Smoothly fades in with NO badges, NO icons, NO headers) -->
          <div
            class="absolute inset-0 z-20 flex flex-col justify-center items-center transition-[opacity,visibility] duration-400 ease-[cubic-bezier(0.16,1,0.3,1)] {player.showLyrics ? 'opacity-100 visible pointer-events-auto' : 'opacity-0 invisible pointer-events-none'}"
          >
            <!-- Scrollable Lyrics Container with smooth vertical gradient mask -->
            <div
              bind:this={lyricsContainerEl}
              onwheel={onUserLyricsWheel}
              class="w-full h-full overflow-y-auto px-6 py-16 sm:py-20 flex flex-col items-center text-center gap-3 select-none no-scrollbar cursor-pointer"
              style="-webkit-mask-image: linear-gradient(to bottom, transparent 0%, black 14%, black 86%, transparent 100%); mask-image: linear-gradient(to bottom, transparent 0%, black 14%, black 86%, transparent 100%);"
            >
              {#if player.parsedLyrics.length > 0}
                {#each player.parsedLyrics as line, i}
                  <!-- svelte-ignore a11y_click_events_have_key_events -->
                  <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
                  <p
                    data-lyric-index={i}
                    onclick={(e) => {
                      e.stopPropagation();
                      handleLyricLineSeek(line.time, i);
                    }}
                    class="w-full max-w-sm sm:max-w-md px-3 py-1.5 text-center leading-relaxed transition-[color,opacity,transform] duration-300 text-sm sm:text-base font-normal tracking-wide select-none cursor-pointer hover:text-white/90 active:scale-[0.98] {player.activeLyricIndex === i ? 'text-white opacity-100 [text-shadow:0_2px_12px_rgba(255,255,255,0.45)]' : 'text-white/35 opacity-70'}"
                  >
                    {line.text.trim() || '• • •'}
                  </p>
                {/each}
              {:else if player.lyrics.plain}
                <div class="whitespace-pre-line text-xs sm:text-sm text-neutral-300 max-w-full px-4 leading-relaxed font-normal my-auto select-none pointer-events-none">
                  {player.lyrics.plain}
                </div>
              {:else if player.isLoadingLyrics}
                <div class="flex flex-col items-center justify-center my-auto gap-2 text-neutral-400 select-none pointer-events-none">
                  <div class="w-6 h-6 border-2 border-accent border-t-transparent rounded-full animate-spin"></div>
                  <span class="text-xs font-mono">LOADING LYRICS...</span>
                </div>
              {:else}
                <div class="flex items-center justify-center my-auto text-neutral-400 select-none pointer-events-none">
                  <p class="text-xs font-mono tracking-wider">NO LYRICS AVAILABLE</p>
                </div>
              {/if}
            </div>
          </div>
        </div>

        <!-- Title, Artist & Like (Directly below art with Highest Refresh Rate Smooth Marquee) -->
        <div
          class="flex items-center justify-between w-full px-2 gap-4 flex-shrink-0"
          style={showDesktopPanel
            ? 'max-width: min(320px, calc(100vh - 300px), 100%);'
            : 'max-width: min(420px, calc(100vh - 300px), 100%);'}
        >
          <div class="flex flex-col min-w-0 flex-1 overflow-hidden">
            <div class="flex items-center gap-2 w-full">
              <div
                bind:this={titleContainerEl}
                class="relative w-full overflow-hidden"
                style={isTitleOverflowing ? "-webkit-mask-image: linear-gradient(90deg, black 0%, black 85%, transparent 100%); mask-image: linear-gradient(90deg, black 0%, black 85%, transparent 100%);" : ""}
              >
                {#if isTitleOverflowing}
                  <div
                    class="flex items-center gap-8 whitespace-nowrap marquee-track"
                    style="animation-duration: {marqueeTitleDuration}s;"
                  >
                    <h2 class="text-base sm:text-lg md:text-xl font-medium text-white">{cleanTitle}</h2>
                    <h2 class="text-base sm:text-lg md:text-xl font-medium text-white">{cleanTitle}</h2>
                  </div>
                {:else}
                  <h2 class="text-base sm:text-lg md:text-xl font-medium text-white truncate block leading-tight" title={cleanTitle}>
                    {cleanTitle}
                  </h2>
                {/if}
              </div>
            </div>

            <div
              role="button"
              tabindex="0"
              bind:this={artistContainerEl}
              onclick={() => player.currentSong && navigationStore.openArtistByName(player.currentSong.artist, player.currentSong.artist_id)}
              onkeydown={(e) => { if (e.key === 'Enter' && player.currentSong) navigationStore.openArtistByName(player.currentSong.artist, player.currentSong.artist_id); }}
              class="relative w-full overflow-hidden mt-0.5 cursor-pointer group"
              style={isArtistOverflowing ? "-webkit-mask-image: linear-gradient(90deg, black 0%, black 85%, transparent 100%); mask-image: linear-gradient(90deg, black 0%, black 85%, transparent 100%);" : ""}
              title={`Open artist: ${cleanArtist}`}
            >
              {#if isArtistOverflowing}
                <div
                  class="flex items-center gap-8 whitespace-nowrap marquee-track"
                  style="animation-duration: {marqueeArtistDuration}s;"
                >
                  <p class="text-xs sm:text-sm text-neutral-400 group-hover:text-white group-hover:underline font-normal">{cleanArtist}</p>
                  <p class="text-xs sm:text-sm text-neutral-400 group-hover:text-white group-hover:underline font-normal">{cleanArtist}</p>
                </div>
              {:else}
                <p class="text-xs sm:text-sm text-neutral-400 group-hover:text-white group-hover:underline font-normal truncate block leading-tight" title={cleanArtist}>
                  {cleanArtist}
                </p>
              {/if}
            </div>
          </div>

          <!-- Like Action -->
          <button
            onclick={() => player.toggleLike()}
            class="p-2 transition-colors flex-shrink-0 cursor-pointer {player.isLiked ? 'text-accent' : 'text-neutral-500 hover:text-white'}"
            title={player.isLiked ? 'Unlike' : 'Like'}
            aria-label="Like track"
          >
            <HeartIcon isLiked={player.isLiked} size={18} strokeWidth={2} />
          </button>
        </div>
      </div>

      <!-- Right Column: Similar Songs or Playlist Collection (Sliding seamlessly from right) -->
      <div
        class="flex flex-col justify-center h-full transition-all duration-500 ease-[cubic-bezier(0.16,1,0.3,1)] overflow-hidden {showDesktopPanel ? 'flex-1 max-w-md lg:max-w-lg opacity-100 translate-x-0' : 'w-0 max-w-0 opacity-0 translate-x-12 pointer-events-none'}"
        style="max-height: calc(100vh - 260px);"
      >
        <div class="flex items-center justify-between px-3 pb-2.5 flex-shrink-0 select-none">
          <span class="text-xs font-semibold text-neutral-300 truncate pr-3">
            {activeDesktopPanel === 'collection' ? collectionTitle : 'Similar Songs'}
          </span>
          <span class="text-[11px] font-mono text-neutral-500 flex-shrink-0">
            {#if activeDesktopPanel === 'collection'}
              {collectionTotalTracks} {collectionTotalTracks === 1 ? 'track' : 'tracks'}
            {:else}
              {similarTotalTracks} {similarTotalTracks === 1 ? 'track' : 'tracks'}
            {/if}
          </span>
        </div>

        {#if activeDesktopPanel === 'similar'}
          <div
            bind:this={similarScrollEl}
            onscroll={handleSimilarScroll}
            class="flex-1 overflow-y-auto pr-1 flex flex-col gap-1 select-none border-none no-scrollbar smooth-scroll-container"
          >
            {@render panelTrackList('similar', false)}
          </div>
        {:else}
          <div
            bind:this={collectionScrollEl}
            class="flex-1 overflow-y-auto pr-1 flex flex-col gap-1 select-none border-none no-scrollbar smooth-scroll-container"
          >
            {@render panelTrackList('collection', false)}
          </div>
        {/if}
      </div>
    </div>

    <!-- Bottom Bar Action Row: Collection / Playlist Songs Arrow on Bottom-Right -->
    <div class="w-full h-9 flex items-center justify-end px-2 flex-shrink-0 z-30">
      {#if hasCollectionContext}
        <button
          type="button"
          onclick={() => toggleDesktopPanel('collection')}
          class="p-2 text-neutral-500 hover:text-white transition-colors cursor-pointer flex-shrink-0"
          title={desktopPanel === 'collection' ? `Hide ${collectionTitle}` : `Show ${collectionTitle}`}
          aria-label="Toggle {collectionTitle}"
        >
          <svg
            class="w-5 h-5 transition-transform duration-500 ease-[cubic-bezier(0.16,1,0.3,1)] {desktopPanel === 'collection' ? 'rotate-180 text-white' : 'text-neutral-500 hover:text-white'}"
            fill="none"
            viewBox="0 0 24 24"
            stroke="currentColor"
            stroke-width="2"
          >
            <path stroke-linecap="round" stroke-linejoin="round" d="M13.5 4.5L21 12m0 0l-7.5 7.5M21 12H3" />
          </svg>
        </button>
      {/if}
    </div>
  {:else}
    <div class="my-auto flex flex-col items-center justify-center text-center gap-2">
      <p class="text-xs font-mono text-neutral-500">NO TRACK SELECTED</p>
    </div>
  {/if}
</div>
{/if}

<ShareCardModal
  open={lyricShareOpen}
  title={player.currentSong?.title ? `Lyric · ${player.currentSong.title}` : 'Lyric Card'}
  filename="vibes-lyric-card.png"
  blob={lyricShareBlob}
  isGenerating={lyricShareGenerating}
  onClose={() => {
    lyricShareOpen = false;
  }}
/>

{#if showSleepTimerMenu}
  <!-- svelte-ignore a11y_click_events_have_key_events -->
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div
    class="fixed inset-0 z-[115] bg-black/82 flex items-end sm:items-center justify-center p-4"
    onclick={() => (showSleepTimerMenu = false)}
  >
    <div
      class="w-full max-w-xs rounded-3xl vibes-squircle bg-[#111116] p-4 flex flex-col gap-2 shadow-[0_28px_80px_rgba(0,0,0,0.8)]"
      onclick={(e) => e.stopPropagation()}
    >
      <div class="flex items-center justify-between px-1 pb-1">
        <span class="text-sm font-semibold text-white">Sleep Timer</span>
        <button
          type="button"
          onclick={() => (showSleepTimerMenu = false)}
          class="w-7 h-7 rounded-full bg-white/[0.08] text-neutral-300 hover:text-white flex items-center justify-center cursor-pointer active:scale-95"
          aria-label="Close sleep timer"
        >
          <svg class="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2.4">
            <path stroke-linecap="round" stroke-linejoin="round" d="M6 18L18 6M6 6l12 12" />
          </svg>
        </button>
      </div>
      {#each [10, 15, 30, 45, 60] as mins (mins)}
        <button
          type="button"
          onclick={() => {
            player.setSleepTimerMinutes(mins);
            showSleepTimerMenu = false;
          }}
          class="h-10 px-4 rounded-xl vibes-squircle text-left text-sm font-medium bg-white/[0.05] hover:bg-white/[0.11] text-white transition-colors cursor-pointer active:scale-[0.98] flex items-center justify-between"
        >
          <span>{mins} minutes</span>
        </button>
      {/each}
      <button
        type="button"
        onclick={() => {
          player.setSleepTimerEndOfTrack();
          showSleepTimerMenu = false;
        }}
        class="h-10 px-4 rounded-xl vibes-squircle text-left text-sm font-medium transition-colors cursor-pointer active:scale-[0.98] {player.sleepTimerMode === 'end_of_track' ? 'bg-accent/22 text-accent' : 'bg-white/[0.05] hover:bg-white/[0.11] text-white'}"
      >
        End of current track
      </button>
      {#if player.sleepTimerMode !== 'off'}
        <button
          type="button"
          onclick={() => {
            player.clearSleepTimer(true);
            navigationStore.showToastNotification('Sleep timer off', 1300, 'neutral');
            showSleepTimerMenu = false;
          }}
          class="h-10 px-4 rounded-xl vibes-squircle text-left text-sm font-medium bg-red-500/15 hover:bg-red-500/25 text-red-300 transition-colors cursor-pointer active:scale-[0.98]"
        >
          Turn off timer
        </button>
      {/if}
    </div>
  </div>
{/if}

<style>
  @keyframes marquee {
    0% {
      transform: translate3d(0, 0, 0);
    }
    100% {
      transform: translate3d(-50%, 0, 0);
    }
  }

  .marquee-track {
    animation: marquee 10s linear infinite;
    will-change: transform;
  }
</style>
