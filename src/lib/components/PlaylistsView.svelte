<script lang="ts">
  import { onMount } from 'svelte';
  import { invoke } from '@tauri-apps/api/core';
  import { isMobile } from '../platform';
  import { playlistStore } from '../playlistStore.svelte';
  import { player } from '../player.svelte';
  import { savedStore } from '../savedStore.svelte';
  import { likedStore } from '../likedStore.svelte';
  import { settings } from '../settings.svelte';
  import { googleAuthStore } from '../googleAuthStore.svelte';
  import { spotifyStore } from '../spotifyStore.svelte';
  import { getStoredRegionPreference, resolveEffectiveCountryCode } from '../recommendation/location';
  import { formatSongSize, formatToastLabel, MAX_PLAYLIST_NAME_LENGTH, splitHighlightParts } from '../utils';
  import { navigationStore } from '../navigationStore.svelte';
  import { artistStore } from '../artistStore.svelte';
  import { songContextMenu } from '../songContextMenuStore.svelte';
  import { popItem } from '../popAction';
  import TrackImage from './TrackImage.svelte';
  import PlayingEqualizer from './PlayingEqualizer.svelte';
  import BackIcon from './BackIcon.svelte';
  import HeartIcon from './HeartIcon.svelte';
  import GhostSkeletons from './GhostSkeletons.svelte';
  import type {
    CuratedPlaylistsPage,
    CuratedPlaylistsShelf,
    Playlist,
    PlaylistPreview,
    RichSearchResult,
    Song
  } from '../types';

  interface Props {
    isVisible?: boolean;
  }

  let { isVisible = true }: Props = $props();

  let isCreating = $state<boolean>(false);
  let newName = $state<string>('');
  let createInputEl = $state<HTMLInputElement | null>(null);

  let isRenaming = $state<boolean>(false);
  let renameValue = $state<string>('');
  let renameInputEl = $state<HTMLInputElement | null>(null);
  let isMobileView = $state(isMobile());
  let useExpMobile = $derived(isMobileView && settings.experimentalUi);
  let scrollContainerEl = $state<HTMLDivElement | null>(null);
  let detailDisplayLimit = $state<number>(100);
  let libraryDisplayLimit = $state<number>(60);

  // Universal Playlist Import Modal State
  let showImportModal = $state<boolean>(false);
  let importUrl = $state<string>('');
  let isImporting = $state<boolean>(false);
  let importError = $state<string | null>(null);
  let importInputEl = $state<HTMLInputElement | null>(null);

  // In-Playlist Real-Time Search Filter
  let filterQuery = $state<string>('');

  // 1-Click "Cache All / Download All" Offline State
  let isCachingAll = $state<boolean>(false);
  let cachingProgress = $state<{ current: number; total: number }>({ current: 0, total: 0 });

  // Playlist Card Desktop Context Menu State
  let contextPlaylist = $state<Playlist | null>(null);
  let contextMenuPos = $state<{ x: number; y: number }>({ x: 0, y: 0 });
  let isContextOpen = $state<boolean>(false);

  // Curated & Already-Made Playlists Section State (with True Infinite Horizontal + Vertical Pagination)
  let curatedPage = $state<CuratedPlaylistsPage | null>(null);
  let selectedMoodParams = $state<string>('');
  let isLoadingCurated = $state<boolean>(false);
  let curatedError = $state<string | null>(null);
  const curatedCache = new Map<string, CuratedPlaylistsPage>();
  let extraCuratedShelves = $state<CuratedPlaylistsShelf[]>([]);
  let isLoadingMoreShelves = $state<boolean>(false);
  let loadingShelfMap = $state<Record<string, boolean>>({});
  let curatedMoodCursor = 0;
  let curatedQueryCursor = 0;
  const curatedShelfContinuations = new Map<string, string | null>();
  const curatedVerticalContinuations = new Map<string, string | null>();
  let curatedRequestEpoch = 0;

  const FALLBACK_MOOD_COLORS = [
    '#1DB954',
    '#E8115B',
    '#8D67AB',
    '#E13300',
    '#1E3264',
    '#006450',
    '#BA5D07',
    '#477D95',
    '#7358FF',
    '#509BF5'
  ];

  function getMoodBgHex(colorHex: string | null | undefined, idx: number): string {
    const raw = (colorHex || '').trim();
    if (/^#[0-9a-fA-F]{6}$/.test(raw)) return raw;
    return FALLBACK_MOOD_COLORS[idx % FALLBACK_MOOD_COLORS.length];
  }

  function getContrastTextColor(hex: string): string {
    const clean = hex.replace('#', '');
    if (clean.length !== 6) return '#ffffff';
    const r = parseInt(clean.slice(0, 2), 16) / 255;
    const g = parseInt(clean.slice(2, 4), 16) / 255;
    const b = parseInt(clean.slice(4, 6), 16) / 255;
    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    return lum > 0.56 ? '#0a0a0d' : '#ffffff';
  }

  let allCuratedShelves = $derived<CuratedPlaylistsShelf[]>([
    ...(curatedPage?.shelves || []),
    ...extraCuratedShelves
  ]);

  let visiblePlaylists = $derived<Playlist[]>(
    playlistStore.playlists.slice(0, libraryDisplayLimit)
  );

  async function loadCuratedPlaylists(moodParams = '') {
    selectedMoodParams = moodParams;
    curatedRequestEpoch += 1;
    const myEpoch = curatedRequestEpoch;
    extraCuratedShelves = [];
    curatedMoodCursor = 0;
    curatedQueryCursor = 0;
    isLoadingMoreShelves = false;
    loadingShelfMap = {};
    curatedShelfContinuations.clear();
    curatedVerticalContinuations.clear();

    const countryCode = resolveEffectiveCountryCode(getStoredRegionPreference());
    const cacheKey = `${countryCode}::${moodParams}`;
    const cached = curatedCache.get(cacheKey);
    if (cached) {
      curatedPage = cached;
      curatedError = null;
      return;
    }

    isLoadingCurated = true;
    curatedError = null;
    try {
      const page = await invoke<CuratedPlaylistsPage>('get_curated_playlists', {
        countryCode,
        params: moodParams || null
      });
      curatedCache.set(cacheKey, page);
      if (selectedMoodParams === moodParams && curatedRequestEpoch === myEpoch) {
        curatedPage = page;
      }
    } catch (e) {
      console.error('[PlaylistsView] Failed loading curated playlists:', e);
      if (!curatedPage && curatedRequestEpoch === myEpoch) {
        curatedError = 'Unable to load curated playlists right now.';
      }
    } finally {
      if (curatedRequestEpoch === myEpoch) {
        isLoadingCurated = false;
      }
    }
  }

  async function loadMoreCuratedShelves() {
    if (isLoadingMoreShelves || isLoadingCurated || activeDetail || !curatedPage) return;
    const myEpoch = curatedRequestEpoch;
    isLoadingMoreShelves = true;
    const countryCode = resolveEffectiveCountryCode(getStoredRegionPreference());
    const existingShelfTitles = new Set(allCuratedShelves.map((s) => s.title.toLowerCase()));
    const existingBrowseIds = new Set<string>();
    for (const s of allCuratedShelves) {
      for (const p of s.playlists) existingBrowseIds.add(p.browse_id);
    }

    try {
      const additions: CuratedPlaylistsShelf[] = [];

      // Phase 1 on Featured: walk remaining official Mood/Genre category pages
      if (selectedMoodParams === '' && curatedPage.moods.length > 0) {
        const moods = curatedPage.moods;
        while (additions.length < 2 && curatedMoodCursor < moods.length) {
          const mood = moods[curatedMoodCursor++];
          if (!mood?.params) continue;
          const titleLower = mood.title.toLowerCase();
          if (titleLower === 'feel good' || titleLower === 'chill') continue;

          try {
            const cacheKey = `${countryCode}::${mood.params}`;
            let page = curatedCache.get(cacheKey);
            if (!page) {
              page = await invoke<CuratedPlaylistsPage>('get_curated_playlists', {
                countryCode,
                params: mood.params
              });
              curatedCache.set(cacheKey, page);
            }
            if (myEpoch !== curatedRequestEpoch) return;

            for (const shelf of page.shelves || []) {
              const uniquePls = (shelf.playlists || []).filter((pl) => {
                if (!pl?.browse_id || existingBrowseIds.has(pl.browse_id)) return false;
                existingBrowseIds.add(pl.browse_id);
                return true;
              });
              if (uniquePls.length === 0) continue;
              const label = existingShelfTitles.has(shelf.title.toLowerCase())
                ? `${mood.title} • ${shelf.title}`
                : shelf.title;
              existingShelfTitles.add(label.toLowerCase());
              additions.push({ title: label, playlists: uniquePls });
            }
          } catch {
            // continue to next mood category
          }
        }
      }

      // Phase 2: Endless search-derived curated playlist shelves when mood categories finish
      if (additions.length === 0) {
        const activeMoodTitle =
          curatedPage.moods.find((m) => m.params === selectedMoodParams)?.title || '';
        const seedLabels = activeMoodTitle
          ? [
              `${activeMoodTitle} Mix`,
              `Best ${activeMoodTitle} Playlists`,
              `${activeMoodTitle} Vibes`,
              `Deep ${activeMoodTitle}`,
              `${activeMoodTitle} Classics`
            ]
          : [
              'Late Night Drive Mix',
              'Indie Chill Essentials',
              'Workout Energy Beats',
              'Global Pop Rising',
              'Study & Deep Focus',
              'Acoustic Coffeehouse',
              'Electronic Club Nights',
              'Throwback Anthems Mix',
              'R&B Slow Jams',
              'Hip Hop Heavy Hitters'
            ];

        for (let attempt = 0; attempt < 3 && additions.length === 0; attempt++) {
          const label = seedLabels[curatedQueryCursor % seedLabels.length];
          curatedQueryCursor++;
          try {
            let res: RichSearchResult | null = null;
            if (curatedVerticalContinuations.has(label)) {
              const tok = curatedVerticalContinuations.get(label);
              if (!tok) continue;
              res = await invoke<RichSearchResult>('search_music_rich_scope_more', {
                continuationToken: tok,
                scope: 'playlists'
              });
            } else {
              res = await invoke<RichSearchResult>('search_music_rich', {
                query: label,
                scope: 'playlists'
              });
            }
            if (myEpoch !== curatedRequestEpoch) return;
            curatedVerticalContinuations.set(label, res?.playlists_continuation ?? null);

            const uniquePls = (res?.playlists || []).filter((pl) => {
              if (!pl?.browse_id || existingBrowseIds.has(pl.browse_id)) return false;
              existingBrowseIds.add(pl.browse_id);
              return true;
            });
            if (uniquePls.length > 0) {
              const finalTitle = existingShelfTitles.has(label.toLowerCase())
                ? `More ${label}`
                : label;
              existingShelfTitles.add(finalTitle.toLowerCase());
              additions.push({ title: finalTitle, playlists: uniquePls });
            }
          } catch {
            // continue cleanly
          }
        }
      }

      if (myEpoch === curatedRequestEpoch && additions.length > 0) {
        extraCuratedShelves = [...extraCuratedShelves, ...additions];
      }
    } finally {
      if (myEpoch === curatedRequestEpoch) {
        isLoadingMoreShelves = false;
      }
    }
  }

  async function loadMoreShelfPlaylists(shelfTitle: string) {
    if (loadingShelfMap[shelfTitle] || isLoadingCurated) return;
    const myEpoch = curatedRequestEpoch;
    loadingShelfMap = { ...loadingShelfMap, [shelfTitle]: true };

    try {
      const selectedMoodTitle =
        curatedPage?.moods.find((m) => m.params === selectedMoodParams)?.title || '';
      const query = selectedMoodTitle && !shelfTitle.toLowerCase().includes(selectedMoodTitle.toLowerCase())
        ? `${shelfTitle} ${selectedMoodTitle}`
        : shelfTitle;

      let res: RichSearchResult | null = null;
      if (curatedShelfContinuations.has(shelfTitle)) {
        const tok = curatedShelfContinuations.get(shelfTitle);
        if (!tok) return;
        res = await invoke<RichSearchResult>('search_music_rich_scope_more', {
          continuationToken: tok,
          scope: 'playlists'
        });
      } else {
        res = await invoke<RichSearchResult>('search_music_rich', {
          query,
          scope: 'playlists'
        });
      }

      if (myEpoch !== curatedRequestEpoch) return;
      curatedShelfContinuations.set(shelfTitle, res?.playlists_continuation ?? null);
      const rawAdditions = res?.playlists || [];
      if (rawAdditions.length === 0) return;

      const appendUnique = (shelf: CuratedPlaylistsShelf): CuratedPlaylistsShelf => {
        if (shelf.title !== shelfTitle) return shelf;
        const seen = new Set(shelf.playlists.map((p) => p.browse_id));
        const unique: PlaylistPreview[] = [];
        for (const p of rawAdditions) {
          if (p?.browse_id && !seen.has(p.browse_id)) {
            seen.add(p.browse_id);
            unique.push(p);
          }
        }
        return unique.length > 0
          ? { ...shelf, playlists: [...shelf.playlists, ...unique] }
          : shelf;
      };

      if (curatedPage?.shelves.some((s) => s.title === shelfTitle)) {
        curatedPage = {
          ...curatedPage,
          shelves: curatedPage.shelves.map(appendUnique)
        };
      } else if (extraCuratedShelves.some((s) => s.title === shelfTitle)) {
        extraCuratedShelves = extraCuratedShelves.map(appendUnique);
      }
    } catch {
      // ignore transient horizontal load failures
    } finally {
      if (myEpoch === curatedRequestEpoch) {
        loadingShelfMap = { ...loadingShelfMap, [shelfTitle]: false };
      }
    }
  }

  function handleShelfHorizontalScroll(shelfTitle: string, e: Event) {
    const el = e.currentTarget as HTMLElement;
    if (!el) return;
    if (el.scrollWidth - el.scrollLeft - el.clientWidth <= 800) {
      void loadMoreShelfPlaylists(shelfTitle);
    }
  }

  function handleViewScroll(e: Event) {
    const el = e.currentTarget as HTMLElement;
    if (!el) return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= 800;
    if (!nearBottom) return;

    if (activeDetail) {
      if (detailDisplayLimit < filteredSongs.length) {
        detailDisplayLimit += 80;
      }
    } else {
      if (libraryDisplayLimit < playlistStore.playlists.length) {
        libraryDisplayLimit += 50;
      }
      void loadMoreCuratedShelves();
    }
  }

  $effect(() => {
    if (isVisible && !curatedPage && !isLoadingCurated && !curatedError) {
      void loadCuratedPlaylists('');
    }
  });

  onMount(() => {
    isMobileView = isMobile();
  });

  let lastCreateToggleSeq = playlistStore.createToggleSeq;
  $effect(() => {
    const seq = playlistStore.createToggleSeq;
    if (seq !== lastCreateToggleSeq) {
      lastCreateToggleSeq = seq;
      if (isCreating) {
        isCreating = false;
      } else {
        startCreate();
      }
    }
  });

  let lastImportOpenSeq = playlistStore.importOpenSeq;
  $effect(() => {
    const seq = playlistStore.importOpenSeq;
    if (seq !== lastImportOpenSeq) {
      lastImportOpenSeq = seq;
      openImportModal();
    }
  });

  $effect(() => {
    playlistStore.setCreatingUi(isCreating);
  });

  $effect(() => {
    const key = activeDetail ? `${activeDetail.kind}:${activeDetail.playlistId || activeDetail.title}` : '';
    if (key) {
      detailDisplayLimit = 100;
      if (scrollContainerEl) scrollContainerEl.scrollTop = 0;
    }
  });

  let showBuiltInPlaylists = $derived(settings.experimentalUi);

  $effect(() => {
    if (!showBuiltInPlaylists && playlistStore.selectedSystemId !== null) {
      playlistStore.selectedSystemId = null;
      filterQuery = '';
    }
  });

  let savedSongsList = $derived<Song[]>(
    savedStore.items.map((i) => ({
      id: i.id,
      title: i.title,
      artist: i.artist,
      album: i.album,
      duration: i.duration,
      thumb: i.thumb,
    }))
  );

  let savedTotalMb = $derived(
    (
      savedStore.items.reduce((sum, item) => sum + (item.file_size_bytes || 0), 0) /
      (1024 * 1024)
    ).toFixed(1)
  );

  let selectedSystem = $derived<'liked' | 'saved' | null>(
    showBuiltInPlaylists ? playlistStore.selectedSystemId : null
  );

  let selectedPlaylist = $derived<Playlist | null>(
    selectedSystem
      ? null
      : (playlistStore.playlists.find((p) => p.id === playlistStore.selectedPlaylistId) ?? null)
  );

  let activeDetail = $derived.by(() => {
    if (selectedSystem === 'liked') {
      return {
        kind: 'liked' as const,
        title: 'Liked Songs',
        playbackType: 'liked' as const,
        playbackTitle: 'Liked Songs',
        playlistId: undefined,
        songs: likedStore.songs,
      };
    }
    if (selectedSystem === 'saved') {
      return {
        kind: 'saved' as const,
        title: 'Downloads',
        playbackType: 'saved' as const,
        playbackTitle: 'Saved Tracks',
        playlistId: undefined,
        songs: savedSongsList,
      };
    }
    if (selectedPlaylist) {
      return {
        kind: 'playlist' as const,
        title: selectedPlaylist.name,
        playbackType: 'playlist' as const,
        playbackTitle: selectedPlaylist.name,
        playlistId: selectedPlaylist.id,
        songs: selectedPlaylist.songs,
      };
    }
    return null;
  });

  let filteredSongs = $derived.by<Song[]>(() => {
    if (!activeDetail) return [];
    const q = filterQuery.trim().toLowerCase();
    if (!q) return activeDetail.songs;
    return activeDetail.songs.filter(
      (s) =>
        s.title.toLowerCase().includes(q) ||
        s.artist.toLowerCase().includes(q) ||
        s.album.toLowerCase().includes(q)
    );
  });

  let cachedSongsCount = $derived(
    activeDetail
      ? activeDetail.songs.filter((s) => savedStore.isSaved(s.id)).length
      : 0
  );

  let isAllCached = $derived(
    activeDetail &&
      activeDetail.songs.length > 0 &&
      cachedSongsCount === activeDetail.songs.length
  );

  $effect(() => {
    if (isVisible && showImportModal) {
      return navigationStore.register('pl_import_modal', 70, () => {
        if (!isImporting) {
          showImportModal = false;
          importError = null;
        }
        return true;
      });
    }
  });

  $effect(() => {
    if (isVisible && isContextOpen) {
      return navigationStore.register('pl_card_context', 55, () => {
        isContextOpen = false;
        contextPlaylist = null;
        return true;
      });
    }
  });

  $effect(() => {
    if (isVisible && isCreating) {
      return navigationStore.register('pl_creating', 60, () => {
        isCreating = false;
        return true;
      });
    }
  });

  $effect(() => {
    if (isVisible && isRenaming) {
      return navigationStore.register('pl_renaming', 60, () => {
        isRenaming = false;
        return true;
      });
    }
  });

  $effect(() => {
    if (isVisible && activeDetail) {
      return navigationStore.register('pl_detail', 20, () => {
        playlistStore.clearSelection();
        isRenaming = false;
        filterQuery = '';
        return true;
      });
    }
  });

  function closeDetailView() {
    playlistStore.clearSelection();
    isRenaming = false;
    filterQuery = '';
  }

  function openSystemPlaylist(kind: 'liked' | 'saved') {
    isRenaming = false;
    filterQuery = '';
    if (kind === 'saved') {
      void savedStore.refresh();
    }
    playlistStore.selectSystem(kind);
  }

  function startCreate() {
    isCreating = true;
    newName = '';
    requestAnimationFrame(() => {
      createInputEl?.focus();
    });
  }

  async function submitCreate() {
    const clean = await playlistStore.create(newName);
    if (!clean) return;
    isCreating = false;
    newName = '';
    playlistStore.selectPlaylist(clean.id);
  }

  function openImportModal() {
    showImportModal = true;
    importUrl = '';
    importError = null;
    isImporting = false;
    requestAnimationFrame(() => {
      importInputEl?.focus();
    });
  }

  async function handleImportSubmit() {
    const trimmed = importUrl.trim();
    if (!trimmed || isImporting) return;
    isImporting = true;
    importError = null;
    try {
      const pl = await playlistStore.importFromUrl(trimmed);
      if (pl) {
        showImportModal = false;
        importUrl = '';
        playlistStore.selectPlaylist(pl.id);
      }
    } catch (e: any) {
      importError = typeof e === 'string' ? e : e?.message || 'Failed to import playlist. Please check the URL and try again.';
    } finally {
      isImporting = false;
    }
  }

  function startRename() {
    if (!selectedPlaylist) return;
    isRenaming = true;
    renameValue = selectedPlaylist.name;
    requestAnimationFrame(() => {
      renameInputEl?.focus();
      renameInputEl?.select();
    });
  }

  async function submitRename(fromBlur = false) {
    if (!selectedPlaylist) return;
    const trimmed = renameValue.trim().replace(/\s+/g, ' ');
    if (!trimmed) {
      if (fromBlur) {
        isRenaming = false;
      } else {
        navigationStore.showToastNotification('Enter a name', 1500, 'error');
      }
      return;
    }
    if (trimmed !== selectedPlaylist.name) {
      await playlistStore.rename(selectedPlaylist.id, trimmed);
    }
    isRenaming = false;
  }

  async function deleteCurrentPlaylist() {
    if (!selectedPlaylist) return;
    const id = selectedPlaylist.id;
    playlistStore.selectedPlaylistId = null;
    await playlistStore.delete(id);
  }

  function playPlaylist(pl: Playlist, startIndex = 0) {
    if (!pl.songs || pl.songs.length === 0) return;
    player.play(
      pl.songs[startIndex],
      { type: 'playlist', title: pl.name, playlistId: pl.id, songs: pl.songs },
      startIndex
    );
    navigationStore.showToastNotification(`Playing "${formatToastLabel(pl.name)}"`, 1300, 'accent');
  }

  function shufflePlaylist(pl: Playlist) {
    if (!pl.songs || pl.songs.length === 0) return;
    const shuffled = [...pl.songs].sort(() => Math.random() - 0.5);
    player.play(
      shuffled[0],
      { type: 'playlist', title: pl.name, playlistId: pl.id, songs: shuffled },
      0
    );
    navigationStore.showToastNotification(`Shuffled "${formatToastLabel(pl.name)}"`, 1300, 'accent');
  }

  async function cacheAllPlaylistSongs(targetPl?: Playlist) {
    const songs = targetPl ? targetPl.songs : activeDetail?.songs ?? [];
    if (songs.length === 0 || isCachingAll) return;
    const uncachedSongs = songs.filter((s) => !savedStore.isSaved(s.id));
    if (uncachedSongs.length === 0) {
      navigationStore.showToastNotification('Already saved', 1400, 'neutral');
      return;
    }

    isCachingAll = true;
    cachingProgress = { current: 0, total: uncachedSongs.length };

    let successCount = 0;
    for (let i = 0; i < uncachedSongs.length; i++) {
      const s = uncachedSongs[i];
      try {
        await invoke('download_song', { song: s });
        successCount++;
      } catch (e) {
        console.error('Failed to download song:', s.title, e);
      }
      cachingProgress = { current: i + 1, total: uncachedSongs.length };
    }

    isCachingAll = false;
    navigationStore.showToastNotification(
      successCount > 0 ? `Saved ${successCount} ${successCount === 1 ? 'track' : 'tracks'}` : 'Download failed',
      1800,
      successCount > 0 ? 'accent' : 'error'
    );
    await savedStore.refresh();
  }

  function playActiveCollection(startIndex = 0) {
    if (!activeDetail || activeDetail.songs.length === 0) return;
    const idx = Math.max(0, Math.min(startIndex, activeDetail.songs.length - 1));
    player.play(
      activeDetail.songs[idx],
      {
        type: activeDetail.playbackType,
        title: activeDetail.playbackTitle,
        playlistId: activeDetail.playlistId,
        songs: activeDetail.songs,
      },
      idx
    );
  }

  function shuffleActiveCollection() {
    if (!activeDetail || activeDetail.songs.length === 0) return;
    const shuffled = [...activeDetail.songs].sort(() => Math.random() - 0.5);
    player.play(
      shuffled[0],
      {
        type: activeDetail.playbackType,
        title: activeDetail.playbackTitle,
        playlistId: activeDetail.playlistId,
        songs: shuffled,
      },
      0
    );
    navigationStore.showToastNotification(`Shuffled "${formatToastLabel(activeDetail.title)}"`, 1300, 'accent');
  }

  async function removeDetailSong(song: Song, e: MouseEvent) {
    e.stopPropagation();
    if (!activeDetail) return;
    if (activeDetail.kind === 'playlist' && activeDetail.playlistId) {
      await playlistStore.removeSong(activeDetail.playlistId, song.id);
    } else if (activeDetail.kind === 'liked') {
      try {
        await likedStore.toggleLike(song);
        if (player.currentSong?.id === song.id) {
          player.isLiked = false;
        }
      } catch (err) {
        console.error(err);
      }
    } else if (activeDetail.kind === 'saved') {
      try {
        await invoke('delete_cache', { id: song.id });
        await savedStore.refresh();
        navigationStore.showToastNotification('Removed download', 1300, 'neutral');
      } catch (err) {
        console.error(err);
        navigationStore.showToastNotification('Remove failed', 1500, 'error');
      }
    }
  }

  function handleCardContextMenu(e: MouseEvent, pl: Playlist) {
    e.preventDefault();
    e.stopPropagation();
    contextPlaylist = pl;

    const menuWidth = 200;
    const menuHeight = 220;
    const maxX = Math.max(12, (window.innerWidth || 800) - menuWidth - 16);
    const maxY = Math.max(12, (window.innerHeight || 600) - menuHeight - 16);

    contextMenuPos = {
      x: Math.min(Math.max(12, e.clientX), maxX),
      y: Math.min(Math.max(12, e.clientY), maxY)
    };
    isContextOpen = true;
  }

  function handleCardRenameFromContext(pl: Playlist) {
    isContextOpen = false;
    playlistStore.selectedPlaylistId = pl.id;
    startRename();
  }

  async function handleCardDeleteFromContext(pl: Playlist) {
    isContextOpen = false;
    await playlistStore.delete(pl.id);
  }

  function computeTotalDuration(songs: Song[]): string {
    let totalSecs = 0;
    for (const s of songs) {
      if (!s.duration) continue;
      const parts = s.duration.split(':').map((p) => parseInt(p, 10));
      if (parts.length === 2 && !isNaN(parts[0]) && !isNaN(parts[1])) {
        totalSecs += parts[0] * 60 + parts[1];
      } else if (parts.length === 3 && !isNaN(parts[0]) && !isNaN(parts[1]) && !isNaN(parts[2])) {
        totalSecs += parts[0] * 3600 + parts[1] * 60 + parts[2];
      }
    }
    const hrs = Math.floor(totalSecs / 3600);
    const mins = Math.floor((totalSecs % 3600) / 60);
    if (hrs > 0) {
      return `${hrs} hr ${mins} min`;
    }
    return `${mins} min`;
  }
</script>

<div
  bind:this={scrollContainerEl}
  onscroll={handleViewScroll}
  class="flex-1 h-full overflow-y-auto px-3 sm:px-6 pt-2 sm:pt-3 pb-28 exp-scroll-pb flex flex-col gap-5 select-none font-sans bg-black w-full smooth-scroll-container"
>
  {#if activeDetail}
    <!-- Detail View: Liked Songs / Downloads / Custom Playlist -->
    <div class="flex flex-col gap-6 w-full">
      <!-- Back Navigation Bar -->
      <div class="flex items-center justify-between min-h-10 w-full">
        <button
          onclick={closeDetailView}
          class="flex items-center gap-2 text-xs text-neutral-400 hover:text-white transition-colors cursor-pointer"
        >
          <BackIcon size={16} strokeWidth={2.2} direction="left" />
          <span class="font-mono text-neutral-400">PLAYLISTS</span>
        </button>

        {#if activeDetail.kind === 'playlist'}
          <button
            onclick={deleteCurrentPlaylist}
            class="text-xs text-neutral-500 hover:text-red-400 transition-colors cursor-pointer font-mono"
            title="Delete playlist"
          >
            DELETE PLAYLIST
          </button>
        {/if}
      </div>

      <!-- Playlist Header / Banner -->
      <div class="flex flex-col sm:flex-row items-start sm:items-end gap-5">
        <!-- Cover Art or Smart System Cover -->
        <div class="w-36 h-36 sm:w-44 sm:h-44 rounded-2xl bg-neutral-900 overflow-hidden flex-shrink-0 shadow-2xl relative">
          {#if activeDetail.kind === 'liked'}
            <div class="w-full h-full bg-gradient-to-br from-neutral-900 via-[#151019] to-black flex items-center justify-center relative">
              <div class="absolute inset-0 bg-[radial-gradient(circle_at_center,var(--accent-muted),transparent_70%)] opacity-70"></div>
              <div class="text-accent relative z-10">
                <HeartIcon isLiked={true} size={46} strokeWidth={1.8} />
              </div>
            </div>
          {:else if activeDetail.kind === 'saved'}
            <div class="w-full h-full bg-gradient-to-br from-neutral-900 via-[#101518] to-black flex items-center justify-center relative">
              <div class="absolute inset-0 bg-[radial-gradient(circle_at_center,var(--accent-subtle),transparent_70%)]"></div>
              <svg class="w-12 h-12 text-accent relative z-10" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.8">
                <path stroke-linecap="round" stroke-linejoin="round" d="M5 8h14M5 8a2 2 0 110-4h14a2 2 0 110 4M5 8v10a2 2 0 002 2h10a2 2 0 002-2V8m-9 4h4" />
              </svg>
            </div>
          {:else if activeDetail.songs.length >= 4}
            <div class="grid grid-cols-2 grid-rows-2 w-full h-full">
              {#each activeDetail.songs.slice(0, 4) as s}
                <TrackImage src={s.thumb} songId={s.id} alt={s.title} class="w-full h-full object-cover" />
              {/each}
            </div>
          {:else if activeDetail.songs.length > 0}
            <TrackImage src={activeDetail.songs[0].thumb} songId={activeDetail.songs[0].id} alt={activeDetail.songs[0].title} class="w-full h-full object-cover" />
          {:else}
            <div class="w-full h-full flex items-center justify-center text-neutral-700">
              <svg class="w-12 h-12" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.5">
                <path stroke-linecap="round" stroke-linejoin="round" d="M4 6h16M4 12h16M4 18h10" />
              </svg>
            </div>
          {/if}
        </div>

        <!-- Meta & Actions -->
        <div class="flex-1 min-w-0 flex flex-col justify-end gap-3">
          <div>
            {#if activeDetail.kind === 'playlist' && isRenaming}
              <form onsubmit={(e) => { e.preventDefault(); submitRename(false); }} class="flex items-center gap-2">
                <input
                  bind:this={renameInputEl}
                  bind:value={renameValue}
                  maxlength={MAX_PLAYLIST_NAME_LENGTH}
                  oninput={(e) => { renameValue = playlistStore.sanitizeNameInput((e.currentTarget as HTMLInputElement).value); }}
                  onpaste={(e) => { const el = e.currentTarget as HTMLInputElement; playlistStore.notifyIfOversizedPaste(e, renameValue.length, (el.selectionEnd ?? 0) - (el.selectionStart ?? 0)); }}
                  onblur={() => submitRename(true)}
                  onkeydown={(e) => { if (e.key === 'Escape') isRenaming = false; }}
                  class="bg-white/10 focus:bg-white/[0.14] rounded-lg px-3 py-1 text-xl sm:text-2xl font-medium text-white focus:outline-none max-w-md w-full transition-colors"
                />
              </form>
            {:else if activeDetail.kind === 'playlist'}
              <button
                onclick={startRename}
                class="text-left group cursor-pointer"
                title="Click to rename"
              >
                <h1 class="text-xl sm:text-2xl md:text-3xl font-medium text-white group-hover:text-neutral-200 truncate">
                  {activeDetail.title}
                </h1>
              </button>
            {:else}
              <h1 class="text-xl sm:text-2xl md:text-3xl font-medium text-white truncate">
                {activeDetail.title}
              </h1>
            {/if}

            <p class="text-xs text-neutral-500 font-mono mt-1">
              {activeDetail.songs.length} {activeDetail.songs.length === 1 ? 'track' : 'tracks'}
              {#if activeDetail.kind === 'saved'}
                • {savedTotalMb} MB
              {:else if activeDetail.songs.length > 0}
                • {computeTotalDuration(activeDetail.songs)}
              {/if}
            </p>
          </div>

          <!-- Play / Shuffle / Cache All Controls -->
          {#if activeDetail.songs.length > 0}
            <div class="flex items-center gap-3 flex-wrap">
              <button
                onclick={() => playActiveCollection(0)}
                class="px-5 py-2 rounded-full bg-accent text-accent-contrast text-xs font-medium flex items-center gap-2 cursor-pointer hover:opacity-90 active:scale-95 transition-all shadow-md"
              >
                <svg class="w-3.5 h-3.5 fill-current" viewBox="0 0 24 24">
                  <path d="M8 5v14l11-7z" />
                </svg>
                Play
              </button>

              <button
                onclick={shuffleActiveCollection}
                class="p-2 rounded-full text-neutral-400 hover:text-white transition-colors cursor-pointer hover:bg-white/[0.06] active:scale-95"
                title="Shuffle playlist"
                aria-label="Shuffle playlist"
              >
                <svg class="w-5 h-5 stroke-current" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                  <path d="M2 18h1.4c1.3 0 2.5-.6 3.3-1.7l6.1-8.6c.7-1.1 2-1.7 3.3-1.7H22"/>
                  <path d="m18 2 4 4-4 4"/>
                  <path d="M2 6h1.4c1.3 0 2.5.6 3.3 1.7l2.8 4"/>
                  <path d="m15.5 13.7 1.3 1.8c.7 1.1 2 1.7 3.3 1.7H22"/>
                  <path d="m18 14 4 4-4 4"/>
                </svg>
              </button>

              {#if activeDetail.kind !== 'saved'}
                <!-- 1-Click "Cache All / Download All" Offline Button -->
                {#if isAllCached}
                  <div class="flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-accent/10 text-accent text-xs font-mono select-none" title="All tracks are downloaded offline">
                    <svg class="w-3.5 h-3.5 stroke-current fill-none" viewBox="0 0 24 24" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
                      <path d="M20 6 9 17l-5-5"/>
                    </svg>
                    <span>Cached</span>
                  </div>
                {:else if isCachingAll}
                  <div class="flex items-center gap-2 px-3.5 py-1.5 rounded-full bg-white/[0.08] text-white text-xs font-mono select-none animate-pulse">
                    <svg class="w-3.5 h-3.5 animate-spin" viewBox="0 0 24 24" fill="none">
                      <circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="3"></circle>
                      <path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v4a4 4 0 00-4 4H4z"></path>
                    </svg>
                    <span>Downloading ({cachingProgress.current}/{cachingProgress.total})</span>
                  </div>
                {:else}
                  <button
                    onclick={() => cacheAllPlaylistSongs()}
                    class="flex items-center gap-1.5 px-3.5 py-1.5 rounded-full bg-white/[0.06] hover:bg-white/[0.12] active:scale-95 text-xs text-neutral-300 hover:text-white transition-all cursor-pointer font-sans"
                    title="Download all tracks for offline playback"
                  >
                    <svg class="w-3.5 h-3.5 stroke-current fill-none" viewBox="0 0 24 24" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>
                      <polyline points="7 10 12 15 17 10"/>
                      <line x1="12" y1="15" x2="12" y2="3"/>
                    </svg>
                    <span>Download All</span>
                  </button>
                {/if}
              {/if}
            </div>
          {/if}
        </div>
      </div>

      <!-- In-Playlist Real-Time Search Filter Bar -->
      {#if activeDetail.songs.length > 3}
        <div class="relative w-full max-w-sm mt-1">
          <svg class="w-3.5 h-3.5 absolute left-3 top-1/2 -translate-y-1/2 text-neutral-500 stroke-current fill-none pointer-events-none" viewBox="0 0 24 24" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <circle cx="11" cy="11" r="8"></circle>
            <path d="m21 21-4.3-4.3"></path>
          </svg>
          <input
            bind:value={filterQuery}
            placeholder="Search in playlist..."
            class="w-full bg-white/[0.05] hover:bg-white/[0.08] focus:bg-white/[0.1] rounded-xl pl-9 pr-8 py-1.5 text-xs text-white placeholder-neutral-500 focus:outline-none transition-colors font-sans"
          />
          {#if filterQuery}
            <button
              onclick={() => (filterQuery = '')}
              class="absolute right-2.5 top-1/2 -translate-y-1/2 text-neutral-500 hover:text-white text-xs cursor-pointer p-0.5"
              title="Clear search"
            >
              ✕
            </button>
          {/if}
        </div>
      {/if}

      <!-- Songs Table -->
      {#if filteredSongs.length > 0}
        <div class="flex flex-col gap-1 w-full mt-1">
          {#if !isMobileView}
            <!-- Desktop Grid Column Header -->
            <div class="grid grid-cols-[32px_minmax(180px,1.6fr)_80px_minmax(140px,1.2fr)_64px_36px] items-center gap-4 px-3 pb-2 text-xs text-neutral-500 font-mono w-full select-none">
              <span class="text-center">#</span>
              <span class="font-sans text-left">Track</span>
              <span class="text-right">Size</span>
              <span class="text-left">Artist / Album</span>
              <span class="text-right">Time</span>
              <span></span>
            </div>
          {/if}

          <!-- Result Rows (Incremental rendering keeps huge playlists fluid at 120fps) -->
          {#each filteredSongs.slice(0, detailDisplayLimit) as song, i (`${song?.id || 's'}_${i}`)}
            {#if isMobileView}
              <!-- Android Mobile Track Row: Pure Track (Art + Title/Artist) + Time + Remove Action -->
              <div
                role="button"
                tabindex="0"
                use:songContextMenu={song}
                use:popItem={i}
                onclick={() => { const idx = filterQuery.trim() ? activeDetail.songs.findIndex(s => s.id === song.id) : i; playActiveCollection(idx >= 0 ? idx : i); }}
                onkeydown={(e) => { if (e.key === 'Enter') { const idx = filterQuery.trim() ? activeDetail.songs.findIndex(s => s.id === song.id) : i; playActiveCollection(idx >= 0 ? idx : i); } }}
                class="flex items-center justify-between gap-3 px-2.5 py-2.5 rounded-xl transition-colors cursor-pointer w-full group active:bg-white/[0.08] {player.currentSong?.id === song.id ? 'bg-accent/15' : ''}"
              >
                <!-- Track: Thumbnail + Title & Artist -->
                <div class="flex items-center gap-3 min-w-0 flex-1">
                  <div class="w-12 h-12 rounded-lg overflow-hidden bg-neutral-900 flex-shrink-0 relative">
                    <TrackImage src={song.thumb} songId={song.id} alt={song.title} class="w-full h-full object-cover" />
                  </div>
                  <div class="flex flex-col min-w-0 flex-1">
                    <p class="text-sm font-medium truncate {player.currentSong?.id === song.id ? 'text-accent' : 'text-white'}" title={song.title}>
                      {#if filterQuery.trim()}
                        {#each splitHighlightParts(song.title, filterQuery) as seg}
                          {#if seg.match}<span class="text-accent font-semibold">{seg.text}</span>{:else}{seg.text}{/if}
                        {/each}
                      {:else}
                        {song.title}
                      {/if}
                    </p>
                    <p class="text-xs text-neutral-400 font-normal truncate mt-0.5">
                      {#if filterQuery.trim()}
                        {#each splitHighlightParts(song.artist || song.album || 'Unknown', filterQuery) as seg}
                          {#if seg.match}<span class="text-accent font-medium">{seg.text}</span>{:else}{seg.text}{/if}
                        {/each}
                      {:else}
                        {song.artist || song.album || 'Unknown'}
                      {/if}
                    </p>
                  </div>
                </div>

                <!-- Time + Remove Action -->
                <div class="flex items-center gap-2 flex-shrink-0 pl-2">
                  {#if player.currentSong?.id === song.id && player.isPlaying}
                    <PlayingEqualizer isPlaying={player.isPlaying} />
                  {:else}
                    <span class="text-xs text-neutral-500 font-mono">
                      {song.duration || '—'}
                    </span>
                  {/if}
                  <button
                    onclick={(e) => removeDetailSong(song, e)}
                    class="p-2 text-neutral-500 active:text-white transition-colors cursor-pointer"
                    title="Remove"
                    aria-label="Remove"
                  >
                    <svg class="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2">
                      <path stroke-linecap="round" stroke-linejoin="round" d="M6 18L18 6M6 6l12 12" />
                    </svg>
                  </button>
                </div>
              </div>
            {:else}
              <!-- Desktop Grid Row -->
              <div
                role="button"
                tabindex="0"
                use:songContextMenu={song}
                use:popItem={i}
                onclick={() => { const idx = filterQuery.trim() ? activeDetail.songs.findIndex(s => s.id === song.id) : i; playActiveCollection(idx >= 0 ? idx : i); }}
                onkeydown={(e) => { if (e.key === 'Enter') { const idx = filterQuery.trim() ? activeDetail.songs.findIndex(s => s.id === song.id) : i; playActiveCollection(idx >= 0 ? idx : i); } }}
                class="grid grid-cols-[32px_minmax(180px,1.6fr)_80px_minmax(140px,1.2fr)_64px_36px] items-center gap-4 px-3 py-2 rounded-xl hover:bg-white/[0.04] cursor-pointer transition-colors w-full group virtual-scroll-item {player.currentSong?.id === song.id ? 'bg-accent/10' : ''}"
              >
                <!-- 1. Index or Pulse Equalizer -->
                <div class="text-xs text-neutral-500 group-hover:text-white font-mono flex items-center justify-center">
                  {#if player.currentSong?.id === song.id && player.isPlaying}
                    <PlayingEqualizer isPlaying={player.isPlaying} />
                  {:else}
                    <span class="group-hover:hidden">{i + 1}</span>
                    <svg class="w-3.5 h-3.5 fill-current hidden group-hover:block" viewBox="0 0 24 24">
                      <path d="M8 5v14l11-7z" />
                    </svg>
                  {/if}
                </div>

                <!-- 2. Track Title & Thumbnail -->
                <div class="flex items-center gap-3 min-w-0">
                  <div class="w-10 h-10 aspect-square rounded-lg overflow-hidden bg-neutral-900 flex-shrink-0">
                    <TrackImage src={song.thumb} songId={song.id} alt={song.title} class="w-full h-full object-cover" />
                  </div>
                  <div class="min-w-0 flex-1">
                    <p class="text-xs sm:text-sm font-medium text-white truncate group-hover:text-accent transition-colors" title={song.title}>
                      {song.title}
                    </p>
                  </div>
                </div>

                <!-- 3. Size -->
                <div class="text-right text-xs text-neutral-500 font-mono truncate">
                  {savedStore.isSaved(song.id) ? formatSongSize(savedStore.getSize(song.id)) : '—'}
                </div>

                <!-- 4. Artist / Album -->
                <div class="text-left text-xs text-neutral-400 font-normal truncate">
                  {song.artist || song.album || 'Unknown'}
                </div>

                <!-- 5. Time -->
                <div class="text-right text-xs text-neutral-500 font-mono">
                  {song.duration || '—'}
                </div>

                <!-- 6. Remove Action -->
                <div class="flex items-center justify-center">
                  <button
                    onclick={(e) => removeDetailSong(song, e)}
                    class="p-1.5 text-neutral-600 hover:text-white transition-colors cursor-pointer"
                    title="Remove"
                    aria-label="Remove"
                  >
                    <svg class="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2">
                      <path stroke-linecap="round" stroke-linejoin="round" d="M6 18L18 6M6 6l12 12" />
                    </svg>
                  </button>
                </div>
              </div>
            {/if}
          {/each}
        </div>
      {:else if filterQuery}
        <div class="flex flex-col items-center justify-center py-16 text-center gap-2">
          <p class="text-xs font-mono text-neutral-500 tracking-wider">NO TRACKS MATCHING "{filterQuery}"</p>
          <button
            onclick={() => (filterQuery = '')}
            class="text-xs text-accent hover:underline cursor-pointer"
          >
            Clear filter
          </button>
        </div>
      {:else}
        <div class="flex flex-col items-center justify-center py-24 text-center">
          <p class="text-xs font-mono text-neutral-500 tracking-wider">
            {activeDetail.kind === 'liked' ? 'NO LIKED SONGS YET' : activeDetail.kind === 'saved' ? 'NO DOWNLOADED TRACKS YET' : 'EMPTY PLAYLIST'}
          </p>
        </div>
      {/if}
    </div>
  {:else}
    <!-- Overview: Playlists Library & Curated Discovery -->
    {@const totalPlaylistCount = showBuiltInPlaylists ? playlistStore.playlists.length + 2 : playlistStore.playlists.length}
    {#if !useExpMobile}
      <div class="flex items-center justify-between min-h-10 -mb-2 w-full select-none">
        <p class="text-xs text-neutral-500 font-mono">
          {totalPlaylistCount} {totalPlaylistCount === 1 ? 'playlist' : 'playlists'}
        </p>

        <div class="flex items-center gap-2 sm:gap-3">
          <!-- Import Playlist Button -->
          <button
            onclick={openImportModal}
            class="text-xs font-mono text-neutral-400 hover:text-white transition-colors cursor-pointer flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-white/[0.05] hover:bg-white/[0.09] active:scale-95"
            title="Import YouTube or Spotify playlist link"
          >
            <svg class="w-3.5 h-3.5 stroke-current fill-none" viewBox="0 0 24 24" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>
              <polyline points="7 10 12 15 17 10"/>
              <line x1="12" y1="15" x2="12" y2="3"/>
            </svg>
            <span>IMPORT</span>
          </button>

          {#if !isCreating}
            <button
              onclick={startCreate}
              class="text-xs font-mono text-neutral-400 hover:text-white transition-colors cursor-pointer flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-white/[0.05] hover:bg-white/[0.09] active:scale-95"
            >
              <span>+</span>
              <span>NEW PLAYLIST</span>
            </button>
          {/if}
        </div>
      </div>
    {/if}

    <!-- Inline Creator Bar if active -->
    {#if isCreating}
      <form
        onsubmit={(e) => { e.preventDefault(); submitCreate(); }}
        class="flex items-center gap-2 p-2.5 sm:p-3 bg-[#121218] rounded-xl max-w-md w-full"
      >
        <input
          bind:this={createInputEl}
          bind:value={newName}
          maxlength={MAX_PLAYLIST_NAME_LENGTH}
          oninput={(e) => { newName = playlistStore.sanitizeNameInput((e.currentTarget as HTMLInputElement).value); }}
          onpaste={(e) => { const el = e.currentTarget as HTMLInputElement; playlistStore.notifyIfOversizedPaste(e, newName.length, (el.selectionEnd ?? 0) - (el.selectionStart ?? 0)); }}
          placeholder="Playlist name..."
          onkeydown={(e) => { if (e.key === 'Escape') isCreating = false; }}
          class="flex-1 bg-transparent text-sm text-white placeholder-neutral-500 focus:outline-none px-1"
        />
        <button
          type="submit"
          class="px-3.5 py-1.5 bg-accent text-accent-contrast text-xs font-semibold rounded-full cursor-pointer hover:opacity-90 active:scale-95 transition-all"
        >
          Create
        </button>
        <button
          type="button"
          onclick={() => (isCreating = false)}
          class="w-7 h-7 rounded-full flex items-center justify-center text-neutral-400 hover:text-white text-xs cursor-pointer"
        >
          ✕
        </button>
      </form>
    {/if}

    <!-- Unified Library List on Mobile Experimental UI (Spotify-style) vs Grid Cards on Desktop / Classic -->
    {#if useExpMobile}
      {#if playlistStore.playlists.length > 0 || showBuiltInPlaylists}
        <div class="flex flex-col gap-0.5 w-full">
          {#if showBuiltInPlaylists}
            <!-- Liked Songs (Unified Playlist Row) -->
            <div
              role="button"
              tabindex="0"
              onclick={() => openSystemPlaylist('liked')}
              onkeydown={(e) => { if (e.key === 'Enter') openSystemPlaylist('liked'); }}
              class="flex items-center justify-between gap-3 px-1.5 py-2 rounded-xl hover:bg-white/[0.04] active:bg-white/[0.08] transition-colors cursor-pointer group w-full"
            >
              <div class="flex items-center gap-3 min-w-0 flex-1">
                <div class="w-14 h-14 rounded-lg overflow-hidden bg-gradient-to-br from-accent via-accent/70 to-[#191432] flex-shrink-0 flex items-center justify-center shadow-md relative">
                  <div class="absolute inset-0 bg-[radial-gradient(circle_at_top_left,rgba(255,255,255,0.2),transparent_65%)]"></div>
                  <div class="text-white relative z-10 drop-shadow-sm">
                    <HeartIcon isLiked={true} size={23} strokeWidth={1.8} />
                  </div>
                </div>
                <div class="flex flex-col min-w-0 flex-1">
                  <h3 class="text-[15px] font-semibold text-white truncate group-hover:text-accent transition-colors leading-tight">
                    Liked Songs
                  </h3>
                  <p class="text-xs text-neutral-400 truncate mt-1 flex items-center gap-1.5">
                    <svg class="w-3 h-3 text-accent flex-shrink-0 fill-current" viewBox="0 0 24 24">
                      <path d="M16 12V4h1V2H7v2h1v8l-2 2v2h5.2v6h1.6v-6H18v-2l-2-2z" />
                    </svg>
                    <span>Playlist • {likedStore.songs.length} {likedStore.songs.length === 1 ? 'song' : 'songs'}</span>
                  </p>
                </div>
              </div>

              {#if likedStore.songs.length > 0}
                <button
                  type="button"
                  onclick={(e) => {
                    e.stopPropagation();
                    player.play(likedStore.songs[0], { type: 'liked', title: 'Liked Songs', songs: likedStore.songs }, 0);
                  }}
                  class="w-8 h-8 rounded-full bg-white/[0.07] hover:bg-accent hover:text-accent-contrast text-neutral-200 flex items-center justify-center active:scale-90 transition-all cursor-pointer flex-shrink-0"
                  title="Play Liked Songs"
                  aria-label="Play Liked Songs"
                >
                  <svg class="w-3.5 h-3.5 fill-current ml-0.5" viewBox="0 0 24 24">
                    <path d="M8 5v14l11-7z" />
                  </svg>
                </button>
              {/if}
            </div>

            <!-- Downloads (Unified Playlist Row) -->
            <div
              role="button"
              tabindex="0"
              onclick={() => openSystemPlaylist('saved')}
              onkeydown={(e) => { if (e.key === 'Enter') openSystemPlaylist('saved'); }}
              class="flex items-center justify-between gap-3 px-1.5 py-2 rounded-xl hover:bg-white/[0.04] active:bg-white/[0.08] transition-colors cursor-pointer group w-full"
            >
              <div class="flex items-center gap-3 min-w-0 flex-1">
                <div class="w-14 h-14 rounded-lg overflow-hidden bg-gradient-to-br from-emerald-500 via-emerald-700 to-[#0a231c] flex-shrink-0 flex items-center justify-center shadow-md relative">
                  <div class="absolute inset-0 bg-[radial-gradient(circle_at_top_left,rgba(255,255,255,0.2),transparent_65%)]"></div>
                  <svg class="w-6 h-6 text-white relative z-10 drop-shadow-sm" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2">
                    <path stroke-linecap="round" stroke-linejoin="round" d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                    <polyline points="7 10 12 15 17 10" />
                    <line x1="12" y1="15" x2="12" y2="3" />
                  </svg>
                </div>
                <div class="flex flex-col min-w-0 flex-1">
                  <h3 class="text-[15px] font-semibold text-white truncate group-hover:text-accent transition-colors leading-tight">
                    Downloads
                  </h3>
                  <p class="text-xs text-neutral-400 truncate mt-1">
                    Offline • {savedSongsList.length} {savedSongsList.length === 1 ? 'song' : 'songs'}{#if savedSongsList.length > 0} · {savedTotalMb} MB{/if}
                  </p>
                </div>
              </div>

              {#if savedSongsList.length > 0}
                <button
                  type="button"
                  onclick={(e) => {
                    e.stopPropagation();
                    player.play(savedSongsList[0], { type: 'saved', title: 'Saved Tracks', songs: savedSongsList }, 0);
                  }}
                  class="w-8 h-8 rounded-full bg-white/[0.07] hover:bg-accent hover:text-accent-contrast text-neutral-200 flex items-center justify-center active:scale-90 transition-all cursor-pointer flex-shrink-0"
                  title="Play Downloads"
                  aria-label="Play Downloads"
                >
                  <svg class="w-3.5 h-3.5 fill-current ml-0.5" viewBox="0 0 24 24">
                    <path d="M8 5v14l11-7z" />
                  </svg>
                </button>
              {/if}
            </div>
          {/if}

          <!-- User Playlists & Saved Albums in the Exact Same Unified List -->
          {#each visiblePlaylists as pl, i (pl.id ?? i)}
            {@const isAlbum = pl.kind === 'album'}
            <div
              role="button"
              tabindex="0"
              use:popItem={i}
              onclick={() => {
                if (isAlbum && pl.browse_id) {
                  navigationStore.openAlbum(pl.browse_id, {
                    title: pl.name,
                    artist: pl.artist || '',
                    thumb: pl.cover_thumb || pl.songs?.[0]?.thumb || '',
                    fallbackPlaylist: pl
                  });
                } else {
                  playlistStore.selectPlaylist(pl.id);
                }
              }}
              onkeydown={(e) => {
                if (e.key === 'Enter') {
                  if (isAlbum && pl.browse_id) {
                    navigationStore.openAlbum(pl.browse_id, {
                      title: pl.name,
                      artist: pl.artist || '',
                      thumb: pl.cover_thumb || pl.songs?.[0]?.thumb || '',
                      fallbackPlaylist: pl
                    });
                  } else {
                    playlistStore.selectPlaylist(pl.id);
                  }
                }
              }}
              oncontextmenu={(e) => handleCardContextMenu(e, pl)}
              class="flex items-center justify-between gap-3 px-1.5 py-2 rounded-xl hover:bg-white/[0.04] active:bg-white/[0.08] transition-colors cursor-pointer group w-full"
            >
              <div class="flex items-center gap-3 min-w-0 flex-1">
                <div class="w-14 h-14 rounded-lg overflow-hidden bg-[#16161c] flex-shrink-0 shadow-md relative">
                  {#if isAlbum && (pl.cover_thumb || pl.songs.length > 0)}
                    <TrackImage
                      src={pl.cover_thumb || pl.songs[0].thumb}
                      songId={pl.songs[0]?.id || pl.id}
                      alt={pl.name}
                      class="w-full h-full object-cover"
                    />
                  {:else if pl.songs.length >= 4}
                    <div class="grid grid-cols-2 grid-rows-2 w-full h-full">
                      {#each pl.songs.slice(0, 4) as s}
                        <TrackImage src={s.thumb} songId={s.id} alt={s.title} class="w-full h-full object-cover" />
                      {/each}
                    </div>
                  {:else if pl.songs.length > 0}
                    <TrackImage src={pl.songs[0].thumb} songId={pl.songs[0].id} alt={pl.songs[0].title} class="w-full h-full object-cover" />
                  {:else}
                    <div class="w-full h-full flex items-center justify-center text-neutral-600 bg-[#181820]">
                      <svg class="w-6 h-6" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.6">
                        <path stroke-linecap="round" stroke-linejoin="round" d="M9 19V6l12-3v13M9 19c0 1.105-1.343 2-3 2s-3-.895-3-2 1.343-2 3-2 3 .895 3 2zm12-3c0 1.105-1.343 2-3 2s-3-.895-3-2 1.343-2 3-2 3 .895 3 2z" />
                      </svg>
                    </div>
                  {/if}
                </div>

                <div class="flex flex-col min-w-0 flex-1">
                  <h3 class="text-[15px] font-semibold text-white truncate group-hover:text-accent transition-colors leading-tight">
                    {pl.name}
                  </h3>
                  <p class="text-xs text-neutral-400 truncate mt-1">
                    {#if isAlbum}
                      Album · {pl.artist || 'Artist'}{pl.year ? ` · ${pl.year}` : ''}
                    {:else}
                      Playlist · {pl.songs.length} {pl.songs.length === 1 ? 'song' : 'songs'}
                    {/if}
                  </p>
                </div>
              </div>

              <div class="flex items-center gap-1 flex-shrink-0">
                {#if pl.songs.length > 0}
                  <button
                    type="button"
                    onclick={(e) => { e.stopPropagation(); playPlaylist(pl, 0); }}
                    class="w-8 h-8 rounded-full bg-white/[0.07] hover:bg-accent hover:text-accent-contrast text-neutral-200 flex items-center justify-center active:scale-90 transition-all cursor-pointer"
                    title="Play"
                    aria-label="Play"
                  >
                    <svg class="w-3.5 h-3.5 fill-current ml-0.5" viewBox="0 0 24 24">
                      <path d="M8 5v14l11-7z" />
                    </svg>
                  </button>
                {/if}
                <button
                  type="button"
                  onclick={(e) => handleCardContextMenu(e, pl)}
                  class="w-8 h-8 rounded-full flex items-center justify-center text-neutral-500 hover:text-white active:bg-white/10 transition-colors cursor-pointer"
                  title="Playlist options"
                  aria-label="Playlist options"
                >
                  <svg class="w-4 h-4" fill="currentColor" viewBox="0 0 24 24">
                    <circle cx="12" cy="5" r="1.7" />
                    <circle cx="12" cy="12" r="1.7" />
                    <circle cx="12" cy="19" r="1.7" />
                  </svg>
                </button>
              </div>
            </div>
          {/each}
        </div>
      {/if}
    {:else}
    <!-- Classic / Desktop Grid Cards -->
    {#if playlistStore.playlists.length > 0 || showBuiltInPlaylists}
      <div class="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-4">
        {#if showBuiltInPlaylists}
          <!-- Built-In Card 1: Liked Songs -->
          <div
            role="button"
            tabindex="0"
            onclick={() => openSystemPlaylist('liked')}
            onkeydown={(e) => { if (e.key === 'Enter') openSystemPlaylist('liked'); }}
            class="flex flex-col gap-2 p-2.5 rounded-2xl hover:bg-white/[0.04] active:scale-[0.98] transition-all cursor-pointer group relative"
          >
            <div class="aspect-square rounded-xl bg-gradient-to-br from-neutral-900 via-[#151019] to-black overflow-hidden relative shadow-md flex items-center justify-center">
              <div class="absolute inset-0 bg-[radial-gradient(circle_at_center,var(--accent-muted),transparent_72%)] opacity-60"></div>
              <div class="text-accent relative z-10">
                <HeartIcon isLiked={true} size={36} strokeWidth={1.8} />
              </div>

              {#if likedStore.songs.length > 0}
                <div class="absolute inset-0 bg-black/40 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center z-20">
                  <button
                    onclick={(e) => {
                      e.stopPropagation();
                      player.play(likedStore.songs[0], { type: 'liked', title: 'Liked Songs', songs: likedStore.songs }, 0);
                    }}
                    class="w-10 h-10 rounded-full bg-accent text-accent-contrast flex items-center justify-center shadow-xl cursor-pointer hover:scale-105 active:scale-95 transition-transform"
                    title="Play Liked Songs"
                    aria-label="Play Liked Songs"
                  >
                    <svg class="w-4 h-4 fill-current ml-0.5" viewBox="0 0 24 24">
                      <path d="M8 5v14l11-7z" />
                    </svg>
                  </button>
                </div>
              {/if}
            </div>

            <div class="min-w-0">
              <h3 class="text-xs sm:text-sm font-medium text-white truncate group-hover:text-accent transition-colors">
                Liked Songs
              </h3>
              <p class="text-[11px] text-neutral-500 font-mono mt-0.5">
                {likedStore.songs.length} {likedStore.songs.length === 1 ? 'track' : 'tracks'}
              </p>
            </div>
          </div>

          <!-- Built-In Card 2: Downloads -->
          <div
            role="button"
            tabindex="0"
            onclick={() => openSystemPlaylist('saved')}
            onkeydown={(e) => { if (e.key === 'Enter') openSystemPlaylist('saved'); }}
            class="flex flex-col gap-2 p-2.5 rounded-2xl hover:bg-white/[0.04] active:scale-[0.98] transition-all cursor-pointer group relative"
          >
            <div class="aspect-square rounded-xl bg-gradient-to-br from-neutral-900 via-[#101518] to-black overflow-hidden relative shadow-md flex items-center justify-center">
              <div class="absolute inset-0 bg-[radial-gradient(circle_at_center,var(--accent-subtle),transparent_72%)]"></div>
              <svg class="w-9 h-9 text-accent relative z-10" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.8">
                <path stroke-linecap="round" stroke-linejoin="round" d="M5 8h14M5 8a2 2 0 110-4h14a2 2 0 110 4M5 8v10a2 2 0 002 2h10a2 2 0 002-2V8m-9 4h4" />
              </svg>

              {#if savedSongsList.length > 0}
                <div class="absolute inset-0 bg-black/40 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center z-20">
                  <button
                    onclick={(e) => {
                      e.stopPropagation();
                      player.play(savedSongsList[0], { type: 'saved', title: 'Saved Tracks', songs: savedSongsList }, 0);
                    }}
                    class="w-10 h-10 rounded-full bg-accent text-accent-contrast flex items-center justify-center shadow-xl cursor-pointer hover:scale-105 active:scale-95 transition-transform"
                    title="Play Downloads"
                    aria-label="Play Downloads"
                  >
                    <svg class="w-4 h-4 fill-current ml-0.5" viewBox="0 0 24 24">
                      <path d="M8 5v14l11-7z" />
                    </svg>
                  </button>
                </div>
              {/if}
            </div>

            <div class="min-w-0">
              <h3 class="text-xs sm:text-sm font-medium text-white truncate group-hover:text-accent transition-colors">
                Downloads
              </h3>
              <p class="text-[11px] text-neutral-500 font-mono mt-0.5 truncate">
                {savedSongsList.length} {savedSongsList.length === 1 ? 'track' : 'tracks'}{#if savedSongsList.length > 0} · {savedTotalMb} MB{/if}
              </p>
            </div>
          </div>
        {/if}

        {#each visiblePlaylists as pl, i (pl.id ?? i)}
          {@const isAlbum = pl.kind === 'album'}
          <div
            role="button"
            tabindex="0"
            use:popItem={i}
            onclick={() => {
              if (isAlbum && pl.browse_id) {
                navigationStore.openAlbum(pl.browse_id, {
                  title: pl.name,
                  artist: pl.artist || '',
                  thumb: pl.cover_thumb || pl.songs?.[0]?.thumb || '',
                  fallbackPlaylist: pl
                });
              } else {
                playlistStore.selectPlaylist(pl.id);
              }
            }}
            onkeydown={(e) => {
              if (e.key === 'Enter') {
                if (isAlbum && pl.browse_id) {
                  navigationStore.openAlbum(pl.browse_id, {
                    title: pl.name,
                    artist: pl.artist || '',
                    thumb: pl.cover_thumb || pl.songs?.[0]?.thumb || '',
                    fallbackPlaylist: pl
                  });
                } else {
                  playlistStore.selectPlaylist(pl.id);
                }
              }
            }}
            oncontextmenu={(e) => handleCardContextMenu(e, pl)}
            class="flex flex-col gap-2 p-2.5 rounded-2xl hover:bg-white/[0.04] transition-colors cursor-pointer group virtual-carousel-card relative"
          >
            <!-- Card Cover Art -->
            <div class="aspect-square rounded-xl bg-neutral-900 overflow-hidden relative shadow-md">
              {#if isAlbum && (pl.cover_thumb || pl.songs.length > 0)}
                <TrackImage
                  src={pl.cover_thumb || pl.songs[0].thumb}
                  songId={pl.songs[0]?.id || pl.id}
                  alt={pl.name}
                  class="w-full h-full object-cover"
                />
              {:else if pl.songs.length >= 4}
                <div class="grid grid-cols-2 grid-rows-2 w-full h-full">
                  {#each pl.songs.slice(0, 4) as s}
                    <TrackImage src={s.thumb} songId={s.id} alt={s.title} class="w-full h-full object-cover" />
                  {/each}
                </div>
              {:else if pl.songs.length > 0}
                <TrackImage src={pl.songs[0].thumb} songId={pl.songs[0].id} alt={pl.songs[0].title} class="w-full h-full object-cover" />
              {:else}
                <div class="w-full h-full flex items-center justify-center text-neutral-700">
                  <svg class="w-10 h-10" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.5">
                    <path stroke-linecap="round" stroke-linejoin="round" d="M4 6h16M4 12h16M4 18h10" />
                  </svg>
                </div>
              {/if}

              {#if isAlbum}
                <span class="absolute top-2 left-2 px-1.5 py-0.5 rounded bg-black/75 backdrop-blur-md text-[9px] font-mono uppercase tracking-wider text-neutral-200">
                  Album
                </span>
              {/if}

              <!-- Hover Play Button Overlay -->
              {#if pl.songs.length > 0}
                <div class="absolute inset-0 bg-black/40 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center">
                  <button
                    onclick={(e) => { e.stopPropagation(); playPlaylist(pl, 0); }}
                    class="w-10 h-10 rounded-full bg-accent text-accent-contrast flex items-center justify-center shadow-xl cursor-pointer hover:scale-105 active:scale-95 transition-transform"
                    title="Play"
                    aria-label="Play"
                  >
                    <svg class="w-4 h-4 fill-current ml-0.5" viewBox="0 0 24 24">
                      <path d="M8 5v14l11-7z" />
                    </svg>
                  </button>
                </div>
              {/if}
            </div>

            <!-- Card Info -->
            <div class="min-w-0">
              <h3 class="text-xs sm:text-sm font-medium text-white truncate group-hover:text-accent transition-colors">
                {pl.name}
              </h3>
              <p class="text-[11px] text-neutral-500 font-mono mt-0.5 truncate">
                {#if isAlbum}
                  {pl.artist || 'Album'}{pl.year ? ` · ${pl.year}` : ''}
                {:else}
                  {pl.songs.length} {pl.songs.length === 1 ? 'track' : 'tracks'}
                {/if}
              </p>
            </div>
          </div>
        {/each}
      </div>
    {:else if !isCreating}
      <div class="flex flex-col items-center justify-center py-28 text-center gap-3">
        <p class="text-xs font-mono text-neutral-500 tracking-wider">NO PLAYLISTS YET</p>
        <div class="flex items-center gap-3 flex-wrap">
          <button
            onclick={() => startCreate()}
            class="px-4 py-2 rounded-xl bg-white/[0.06] hover:bg-white/10 text-xs font-mono text-neutral-300 hover:text-white transition-colors cursor-pointer"
          >
            CREATE FIRST PLAYLIST
          </button>
          <button
            onclick={openImportModal}
            class="px-4 py-2 rounded-xl bg-accent text-accent-contrast text-xs font-mono font-medium hover:opacity-90 transition-opacity cursor-pointer flex items-center gap-1.5"
          >
            <span>IMPORT LINK</span>
          </button>
        </div>
      </div>
    {/if}
    {/if}

    <!-- Pinned Artists Shelf -->
    {#if artistStore.pinnedArtists.length > 0}
      <section class="flex flex-col gap-3 {useExpMobile ? 'pt-2' : 'pt-4'}">
        <div class="flex items-center justify-between">
          <h2 class="text-sm sm:text-base font-semibold text-white tracking-tight">Pinned Artists</h2>
          <span class="text-[11px] font-mono text-neutral-500">{artistStore.pinnedArtists.length}</span>
        </div>
        <div class="flex gap-3.5 overflow-x-auto pb-2 no-scrollbar">
          {#each artistStore.pinnedArtists as artist (artist.browse_id)}
            <div class="{useExpMobile ? 'w-20' : 'w-24 sm:w-28'} flex-shrink-0 flex flex-col items-center gap-2 group relative">
              <button
                type="button"
                onpointerenter={() => navigationStore.prefetchArtist(artist.browse_id)}
                onclick={() => navigationStore.openArtist(artist.browse_id, { name: artist.name, thumb: artist.thumb })}
                class="{useExpMobile ? 'w-16 h-16' : 'w-20 h-20 sm:w-24 sm:h-24'} rounded-full overflow-hidden bg-[#121216] group-hover:scale-[1.03] shadow-lg flex items-center justify-center cursor-pointer active:scale-95 transition-all flex-shrink-0"
              >
                <TrackImage src={artist.thumb} alt={artist.name} class="w-full h-full object-cover" />
              </button>
              <button
                type="button"
                onclick={(e) => { e.stopPropagation(); void artistStore.togglePin(artist); }}
                class="w-5 h-5 rounded-full bg-black/80 text-neutral-400 hover:text-white opacity-0 group-hover:opacity-100 flex items-center justify-center absolute top-0.5 right-1.5 transition-opacity cursor-pointer text-[10px]"
                title="Unpin artist"
                aria-label="Unpin artist"
              >
                ✕
              </button>
              <button
                type="button"
                onclick={() => navigationStore.openArtist(artist.browse_id, { name: artist.name, thumb: artist.thumb })}
                class="w-full text-center cursor-pointer"
              >
                <p class="text-xs font-medium text-neutral-200 group-hover:text-accent truncate transition-colors">
                  {artist.name}
                </p>
              </button>
            </div>
          {/each}
        </div>
      </section>
    {/if}

    <!-- Dedicated Section: Curated & Mood Playlists (Spotify-Style Whole Colored Pills + Infinite Shelves) -->
    <section class="flex flex-col gap-4 {useExpMobile ? 'pt-1' : 'pt-5'}">
      {#if !useExpMobile}
        <div class="flex items-center justify-between gap-2">
          <div class="flex flex-col">
            <h2 class="text-base sm:text-lg font-bold text-white tracking-tight">Curated Playlists</h2>
            <p class="text-[11px] text-neutral-500">Ready-made mixes by mood & genre — play immediately or save</p>
          </div>
          {#if curatedError}
            <button
              type="button"
              onclick={() => loadCuratedPlaylists(selectedMoodParams)}
              class="px-3 py-1 rounded-full bg-white/[0.06] hover:bg-white/[0.12] text-xs text-neutral-300 cursor-pointer"
            >
              Retry
            </button>
          {/if}
        </div>
      {:else if curatedError}
        <div class="flex items-center justify-end">
          <button
            type="button"
            onclick={() => loadCuratedPlaylists(selectedMoodParams)}
            class="px-3.5 py-1.5 rounded-full bg-white/[0.08] hover:bg-white/[0.14] text-xs font-medium text-white cursor-pointer active:scale-95 transition-all"
          >
            Retry mixes
          </button>
        </div>
      {/if}

      <!-- Mood & Genre Pills (Whole Pill Colored, Zero Dots) -->
      {#if curatedPage?.moods && curatedPage.moods.length > 0}
        <div class="flex items-center gap-2 overflow-x-auto pb-1 pt-0.5 px-0.5 no-scrollbar">
          <button
            type="button"
            onclick={() => loadCuratedPlaylists('')}
            class="px-3.5 py-1.5 rounded-full text-xs font-semibold whitespace-nowrap transition-all cursor-pointer active:scale-95 {selectedMoodParams === ''
              ? 'bg-accent text-accent-contrast shadow-[0_0_14px_rgba(var(--accent-rgb),0.28)]'
              : 'bg-[#1c1c24] text-neutral-200 hover:bg-[#272732]'}"
          >
            Featured
          </button>
          {#each curatedPage.moods as mood, mIdx (mood.params)}
            {@const isSelected = selectedMoodParams === mood.params}
            {@const pillBg = getMoodBgHex(mood.color_hex, mIdx)}
            {@const pillText = getContrastTextColor(pillBg)}
            <button
              type="button"
              onclick={() => loadCuratedPlaylists(mood.params)}
              style="background-color: {pillBg}; color: {pillText};"
              class="px-3.5 py-1.5 rounded-full text-xs font-semibold whitespace-nowrap transition-all cursor-pointer active:scale-95 {isSelected
                ? 'shadow-[0_0_20px_rgba(255,255,255,0.28)] scale-[1.04]'
                : selectedMoodParams !== ''
                  ? 'opacity-70 hover:opacity-100'
                  : 'opacity-95 hover:opacity-100 shadow-sm'}"
            >
              {mood.title}
            </button>
          {/each}
        </div>
      {/if}

      {#if isLoadingCurated}
        <GhostSkeletons variant="curated_shelves" />
      {:else if allCuratedShelves.length > 0}
        <div class="flex flex-col gap-6">
          {#each allCuratedShelves as shelf (shelf.title)}
            <div class="flex flex-col gap-3">
              <h3 class="{useExpMobile ? 'text-[15px] font-bold text-white' : 'text-sm font-semibold text-neutral-200'} tracking-tight">
                {shelf.title}
              </h3>
              <div
                onscroll={(e) => handleShelfHorizontalScroll(shelf.title, e)}
                class="flex gap-3.5 overflow-x-auto pb-2 no-scrollbar"
                style="touch-action: pan-x pan-y;"
              >
                {#each shelf.playlists as cpl (cpl.browse_id)}
                  <button
                    type="button"
                    onpointerenter={() => navigationStore.prefetchPlaylist(cpl.browse_id)}
                    onclick={() => navigationStore.openCuratedPlaylist(cpl.browse_id, { title: cpl.title, thumb: cpl.thumb })}
                    class="{useExpMobile ? 'w-36 flex-shrink-0 flex flex-col gap-2 text-left overflow-hidden group cursor-pointer active:scale-[0.97] transition-transform' : 'w-36 sm:w-44 flex-shrink-0 flex flex-col gap-2 p-2 rounded-2xl hover:bg-white/[0.04] active:scale-[0.98] transition-all text-left overflow-hidden group cursor-pointer'}"
                  >
                    <div class="w-full aspect-square {useExpMobile ? 'rounded-lg' : 'rounded-xl'} overflow-hidden bg-[#121216] shadow-md relative flex-shrink-0">
                      <TrackImage src={cpl.thumb} alt={cpl.title} class="w-full h-full object-cover" />
                      {#if !useExpMobile}
                        <div class="absolute inset-0 bg-black/35 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center">
                          <div class="w-9 h-9 rounded-full bg-accent text-accent-contrast flex items-center justify-center shadow-lg">
                            <svg class="w-4 h-4 fill-current ml-0.5" viewBox="0 0 24 24">
                              <path d="M8 5v14l11-7z" />
                            </svg>
                          </div>
                        </div>
                      {/if}
                    </div>
                    <div class="w-full min-w-0 overflow-hidden px-0.5">
                      <p class="text-xs sm:text-sm font-semibold text-white truncate group-hover:text-accent transition-colors">
                        {cpl.title}
                      </p>
                      <p class="text-[11px] text-neutral-400 truncate mt-0.5">
                        {cpl.subtitle || 'Playlist'}
                      </p>
                    </div>
                  </button>
                {/each}
                {#if loadingShelfMap[shelf.title]}
                  <div class="w-16 flex-shrink-0 flex items-center justify-center">
                    <div class="w-4 h-4 border-2 border-white/20 border-t-accent rounded-full animate-spin"></div>
                  </div>
                {/if}
              </div>
            </div>
          {/each}

          {#if isLoadingMoreShelves}
            <div class="py-4 flex items-center justify-center w-full">
              <div class="w-5 h-5 border-2 border-white/20 border-t-accent rounded-full animate-spin"></div>
            </div>
          {/if}
        </div>
      {:else if curatedError}
        <p class="text-xs text-neutral-500 py-6">{curatedError}</p>
      {/if}
    </section>
  {/if}
</div>

<!-- Desktop Right-Click Context Menu on Playlist Cards -->
{#if isContextOpen && contextPlaylist}
  <div
    class="fixed inset-0 z-50 bg-transparent"
    onclick={() => { isContextOpen = false; contextPlaylist = null; }}
    oncontextmenu={(e) => { e.preventDefault(); isContextOpen = false; contextPlaylist = null; }}
    role="presentation"
  >
    <div
      class="fixed z-50 w-52 bg-neutral-900/95 rounded-2xl p-1.5 shadow-2xl backdrop-blur-xl flex flex-col gap-0.5 text-xs select-none anim-menu-pop font-sans"
      style="left: {contextMenuPos.x}px; top: {contextMenuPos.y}px;"
      onclick={(e) => e.stopPropagation()}
      onkeydown={(e) => e.stopPropagation()}
      role="menu"
      tabindex="-1"
    >
      <div class="px-3 py-2 mb-1">
        <p class="font-medium text-white truncate">{contextPlaylist.name}</p>
        <p class="text-[10px] text-neutral-500 font-mono">{contextPlaylist.songs.length} {contextPlaylist.songs.length === 1 ? 'track' : 'tracks'}</p>
      </div>

      {#if contextPlaylist.songs.length > 0}
        <button
          onclick={() => { const pl = contextPlaylist; isContextOpen = false; if (pl) playPlaylist(pl, 0); }}
          class="flex items-center gap-2.5 px-3 py-2 rounded-xl text-neutral-300 hover:text-white hover:bg-white/[0.08] transition-colors cursor-pointer text-left w-full"
        >
          <svg class="w-3.5 h-3.5 fill-current text-accent" viewBox="0 0 24 24">
            <path d="M8 5v14l11-7z" />
          </svg>
          <span>Play</span>
        </button>

        <button
          onclick={() => { const pl = contextPlaylist; isContextOpen = false; if (pl) shufflePlaylist(pl); }}
          class="flex items-center gap-2.5 px-3 py-2 rounded-xl text-neutral-300 hover:text-white hover:bg-white/[0.08] transition-colors cursor-pointer text-left w-full"
        >
          <svg class="w-3.5 h-3.5 stroke-current fill-none" viewBox="0 0 24 24" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M2 18h1.4c1.3 0 2.5-.6 3.3-1.7l6.1-8.6c.7-1.1 2-1.7 3.3-1.7H22"/>
            <path d="m18 2 4 4-4 4"/>
            <path d="M2 6h1.4c1.3 0 2.5.6 3.3 1.7l2.8 4"/>
            <path d="m15.5 13.7 1.3 1.8c.7 1.1 2 1.7 3.3 1.7H22"/>
            <path d="m18 14 4 4-4 4"/>
          </svg>
          <span>Shuffle</span>
        </button>

        <button
          onclick={() => { const pl = contextPlaylist; isContextOpen = false; if (pl) cacheAllPlaylistSongs(pl); }}
          class="flex items-center gap-2.5 px-3 py-2 rounded-xl text-neutral-300 hover:text-white hover:bg-white/[0.08] transition-colors cursor-pointer text-left w-full"
        >
          <svg class="w-3.5 h-3.5 stroke-current fill-none" viewBox="0 0 24 24" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>
            <polyline points="7 10 12 15 17 10"/>
            <line x1="12" y1="15" x2="12" y2="3"/>
          </svg>
          <span>Download All</span>
        </button>
      {/if}

      <button
        onclick={() => contextPlaylist && handleCardRenameFromContext(contextPlaylist)}
        class="flex items-center gap-2.5 px-3 py-2 rounded-xl text-neutral-300 hover:text-white hover:bg-white/[0.08] transition-colors cursor-pointer text-left w-full"
      >
        <svg class="w-3.5 h-3.5 stroke-current fill-none" viewBox="0 0 24 24" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M12 20h9"/>
          <path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/>
        </svg>
        <span>Rename</span>
      </button>

      <button
        onclick={() => contextPlaylist && handleCardDeleteFromContext(contextPlaylist)}
        class="flex items-center gap-2.5 px-3 py-2 rounded-xl text-red-400 hover:text-red-300 hover:bg-red-500/10 transition-colors cursor-pointer text-left w-full"
      >
        <svg class="w-3.5 h-3.5 stroke-current fill-none" viewBox="0 0 24 24" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M3 6h18"/>
          <path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/>
          <path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/>
        </svg>
        <span>Delete</span>
      </button>
    </div>
  </div>
{/if}

<!-- Universal Playlist Importer Modal (YouTube & Spotify) -->
{#if showImportModal}
  <div
    class="fixed inset-0 z-[100] bg-black/80 backdrop-blur-md flex items-center justify-center p-4"
    onclick={() => { if (!isImporting) { showImportModal = false; importError = null; } }}
    role="presentation"
  >
    <div
      class="w-full max-w-md bg-neutral-950 rounded-2xl p-5 sm:p-6 shadow-2xl flex flex-col gap-4 text-white font-sans anim-modal-scale"
      onclick={(e) => e.stopPropagation()}
      onkeydown={(e) => e.stopPropagation()}
      role="dialog"
      aria-modal="true"
      tabindex="-1"
    >
      <div class="flex items-center justify-between pb-1">
        <div class="flex items-center gap-2.5">
          <div class="w-8 h-8 rounded-lg bg-accent/15 text-accent flex items-center justify-center">
            <svg class="w-4 h-4 stroke-current fill-none" viewBox="0 0 24 24" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>
              <polyline points="7 10 12 15 17 10"/>
              <line x1="12" y1="15" x2="12" y2="3"/>
            </svg>
          </div>
          <div>
            <h2 class="text-sm font-semibold text-white">Import Playlist</h2>
            <p class="text-[11px] text-neutral-400">YouTube, YouTube Music, or Spotify</p>
          </div>
        </div>
        {#if !isImporting}
          <button
            onclick={() => { showImportModal = false; importError = null; }}
            class="text-neutral-400 hover:text-white p-1 rounded-lg hover:bg-white/[0.06] transition-colors cursor-pointer text-sm"
          >
            ✕
          </button>
        {/if}
      </div>

      <p class="text-xs text-neutral-400 leading-relaxed">
        Sync your entire YouTube or Spotify account automatically, or paste any public/unlisted playlist link below.
      </p>

      <div class="flex items-center gap-2">
        <button
          type="button"
          onclick={() => {
            if (!googleAuthStore.status.signed_in || googleAuthStore.youtubeNeedsReauth) {
              void googleAuthStore.signIn();
            } else {
              void googleAuthStore.importYouTubePlaylists(false, false);
            }
          }}
          disabled={googleAuthStore.isImportingYouTube || googleAuthStore.isSigningIn}
          class="flex-1 h-9 px-3 rounded-xl bg-red-500/15 hover:bg-red-500/25 text-red-300 text-xs font-semibold transition-all cursor-pointer active:scale-[0.98] disabled:opacity-50"
        >
          {#if googleAuthStore.isImportingYouTube}
            Syncing YouTube…
          {:else if googleAuthStore.status.signed_in}
            Sync YouTube
          {:else}
            YouTube Login
          {/if}
        </button>

        <button
          type="button"
          onclick={() => {
            if (!spotifyStore.status.signed_in) {
              if (!spotifyStore.status.is_configured) {
                showImportModal = false;
                navigationStore.recordTab('settings');
                navigationStore.showToastNotification('Add Spotify Client ID in Settings → Spotify', 2200, 'neutral');
                return;
              }
              void spotifyStore.signIn();
            } else {
              void spotifyStore.importPlaylists(false, false);
            }
          }}
          disabled={spotifyStore.isConnecting || spotifyStore.isImporting}
          class="flex-1 h-9 px-3 rounded-xl bg-[#1DB954]/20 hover:bg-[#1DB954]/30 text-[#1DB954] text-xs font-semibold transition-all cursor-pointer active:scale-[0.98] disabled:opacity-50"
        >
          {#if spotifyStore.isImporting}
            Syncing Spotify…
          {:else if spotifyStore.status.signed_in}
            Sync Spotify
          {:else}
            Spotify Login
          {/if}
        </button>
      </div>

      <form onsubmit={(e) => { e.preventDefault(); handleImportSubmit(); }} class="flex flex-col gap-3">
        <div class="flex flex-col gap-1.5">
          <input
            bind:this={importInputEl}
            bind:value={importUrl}
            disabled={isImporting}
            placeholder="https://open.spotify.com/playlist/... or youtube.com/playlist?list=..."
            class="w-full bg-white/[0.06] focus:bg-white/[0.1] rounded-xl px-3.5 py-2.5 text-xs text-white placeholder-neutral-500 focus:outline-none transition-colors font-sans disabled:opacity-50"
          />
        </div>

        {#if importError}
          <div class="p-2.5 rounded-xl bg-red-500/10 text-xs text-red-400 leading-normal">
            {importError}
          </div>
        {/if}

        <div class="flex items-center justify-end gap-2.5 pt-2">
          {#if !isImporting}
            <button
              type="button"
              onclick={() => { showImportModal = false; importError = null; }}
              class="px-4 py-2 rounded-xl text-xs text-neutral-400 hover:text-white hover:bg-white/[0.06] transition-colors cursor-pointer"
            >
              Cancel
            </button>
          {/if}
          <button
            type="submit"
            disabled={!importUrl.trim() || isImporting}
            class="px-5 py-2 rounded-xl bg-accent text-accent-contrast text-xs font-semibold hover:opacity-90 active:scale-95 transition-all cursor-pointer disabled:opacity-30 disabled:pointer-events-none flex items-center gap-2 shadow-lg"
          >
            {#if isImporting}
              <svg class="w-3.5 h-3.5 animate-spin" viewBox="0 0 24 24" fill="none">
                <circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="3"></circle>
                <path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v4a4 4 0 00-4 4H4z"></path>
              </svg>
              <span>Importing & Resolving...</span>
            {:else}
              <span>Import Playlist</span>
            {/if}
          </button>
        </div>
      </form>
    </div>
  </div>
{/if}

<style>
  @keyframes menuPop {
    from {
      opacity: 0;
      transform: scale(0.95) translateY(-4px);
    }
    to {
      opacity: 1;
      transform: scale(1) translateY(0);
    }
  }
  .anim-menu-pop {
    animation: menuPop 0.12s cubic-bezier(0.16, 1, 0.3, 1) forwards;
  }
  @keyframes modalScale {
    from {
      opacity: 0;
      transform: scale(0.96) translateY(6px);
    }
    to {
      opacity: 1;
      transform: scale(1) translateY(0);
    }
  }
  .anim-modal-scale {
    animation: modalScale 0.16s cubic-bezier(0.16, 1, 0.3, 1) forwards;
  }
</style>
