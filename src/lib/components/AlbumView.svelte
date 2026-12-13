<script lang="ts">
  import { invoke } from '@tauri-apps/api/core';
  import { player } from '../player.svelte';
  import { navigationStore } from '../navigationStore.svelte';
  import { playlistStore } from '../playlistStore.svelte';
  import { savedStore } from '../savedStore.svelte';
  import { songContextMenu } from '../songContextMenuStore.svelte';
  import { popItem } from '../popAction';
  import TrackImage from './TrackImage.svelte';
  import PlayingEqualizer from './PlayingEqualizer.svelte';
  import BackIcon from './BackIcon.svelte';
  import GhostSkeletons from './GhostSkeletons.svelte';
  import type { AlbumDetail, Playlist, Song } from '../types';

  interface Props {
    browseId: string;
    initialTitle?: string;
    initialArtist?: string;
    initialThumb?: string;
    fallbackPlaylist?: Playlist;
  }

  let {
    browseId,
    initialTitle = '',
    initialArtist = '',
    initialThumb = '',
    fallbackPlaylist
  }: Props = $props();

  let detail = $state<AlbumDetail | null>(null);
  let isLoading = $state<boolean>(true);
  let errorMsg = $state<string | null>(null);
  let isCachingAll = $state<boolean>(false);
  let cachingProgress = $state<{ current: number; total: number }>({ current: 0, total: 0 });

  let savedMatch = $derived(
    fallbackPlaylist ||
      playlistStore.savedAlbums.find(
        (p) => p.browse_id === browseId || p.id === `alb_${browseId.replace(/[^a-zA-Z0-9_-]/g, '')}`
      ) ||
      null
  );

  let isSaved = $derived(playlistStore.isAlbumSaved(browseId));

  $effect(() => {
    const id = browseId;
    if (!id) return;
    errorMsg = null;

    const cached = navigationStore.getCachedAlbum(id);
    if (cached) {
      detail = cached;
      isLoading = false;
      return;
    }

    detail = null;
    isLoading = true;
    let cancelled = false;
    navigationStore
      .loadAlbumDetail(id)
      .then((res) => {
        if (cancelled) return;
        detail = res;
      })
      .catch((e) => {
        if (cancelled) return;
        console.error('[AlbumView] browse failed:', e);
        if (!savedMatch) {
          errorMsg = typeof e === 'string' ? e : 'Could not load album.';
        }
      })
      .finally(() => {
        if (!cancelled) isLoading = false;
      });

    return () => {
      cancelled = true;
    };
  });

  let displayTitle = $derived(detail?.title || savedMatch?.name || initialTitle || 'Album');
  let displayArtist = $derived(detail?.artist || savedMatch?.artist || initialArtist || '');
  let displayYear = $derived(detail?.year || savedMatch?.year || '');
  let displayKind = $derived(detail?.kind || 'Album');
  let displayThumb = $derived(detail?.thumb || savedMatch?.cover_thumb || savedMatch?.songs?.[0]?.thumb || initialThumb || '');
  let displayTracks = $derived<Song[]>(detail?.tracks && detail.tracks.length > 0 ? detail.tracks : (savedMatch?.songs || []));

  let cachedCount = $derived(displayTracks.filter((s) => savedStore.isSaved(s.id)).length);
  let isAllCached = $derived(displayTracks.length > 0 && cachedCount === displayTracks.length);

  function playTracks(startIndex = 0) {
    if (displayTracks.length === 0) return;
    player.play(
      displayTracks[startIndex] || displayTracks[0],
      { type: 'playlist', title: displayTitle, playlistId: savedMatch?.id, songs: displayTracks },
      startIndex
    );
  }

  function shuffleTracks() {
    if (displayTracks.length === 0) return;
    const shuffled = [...displayTracks].sort(() => Math.random() - 0.5);
    player.play(shuffled[0], { type: 'playlist', title: displayTitle, songs: shuffled }, 0);
  }

  async function handleToggleSaveAlbum() {
    const payload: AlbumDetail = detail ?? {
      browse_id: browseId,
      title: displayTitle,
      artist: displayArtist,
      artist_id: null,
      year: displayYear,
      kind: displayKind,
      track_count_text: `${displayTracks.length} songs`,
      duration_text: '',
      description: '',
      thumb: displayThumb,
      tracks: displayTracks,
      other_versions: []
    };
    await playlistStore.toggleSaveAlbum(payload);
  }

  async function cacheAllAlbumSongs() {
    if (isCachingAll || displayTracks.length === 0) return;
    const toDownload = displayTracks.filter((s) => !savedStore.isSaved(s.id));
    if (toDownload.length === 0) {
      navigationStore.showToastNotification('Already downloaded', 1400, 'accent');
      return;
    }
    isCachingAll = true;
    cachingProgress = { current: 0, total: toDownload.length };
    try {
      for (const song of toDownload) {
        await invoke('download_song', { song });
        cachingProgress.current += 1;
      }
      await savedStore.refresh();
      navigationStore.showToastNotification(`Downloaded ${toDownload.length} tracks`, 1600, 'accent');
    } catch (e) {
      console.error('Album download failed:', e);
      navigationStore.showToastNotification('Download interrupted', 1600, 'error');
    } finally {
      isCachingAll = false;
    }
  }
</script>

<div class="flex-1 h-full overflow-y-auto px-4 sm:px-6 md:px-8 pt-3 pb-24 exp-scroll-pb bg-black flex flex-col gap-6 font-sans select-none">
  <!-- Top Nav Bar -->
  <div class="flex items-center justify-between gap-3 sticky top-0 z-10 py-2 -mx-4 px-4 sm:-mx-6 sm:px-6 bg-black/85 backdrop-blur-xl">
    <button
      type="button"
      onclick={() => navigationStore.popDetail()}
      class="flex items-center gap-2 text-xs font-medium text-neutral-400 hover:text-white transition-colors cursor-pointer py-1 px-2 -ml-2 rounded-xl hover:bg-white/[0.06] active:scale-95"
    >
      <BackIcon size={18} strokeWidth={2} />
      <span>Back</span>
    </button>

    <span class="text-xs font-medium text-neutral-400 truncate max-w-[55%]">{displayTitle}</span>

    <button
      type="button"
      onclick={handleToggleSaveAlbum}
      disabled={displayTracks.length === 0}
      class="flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-medium transition-all cursor-pointer active:scale-95 disabled:opacity-40 border {isSaved
        ? 'bg-accent text-accent-contrast border-accent shadow-[0_0_16px_rgba(var(--accent-rgb),0.25)]'
        : 'bg-white/[0.06] text-neutral-200 border-white/10 hover:bg-white/[0.12]'}"
      title={isSaved ? 'Remove album from library' : 'Save album to library'}
    >
      <svg class="w-3.5 h-3.5 {isSaved ? 'fill-current' : 'stroke-current fill-none'}" viewBox="0 0 24 24" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z" />
      </svg>
      <span>{isSaved ? 'Saved' : 'Save Album'}</span>
    </button>
  </div>

  <!-- Album Header -->
  <div class="flex flex-col sm:flex-row sm:items-end gap-5 sm:gap-7 pb-1">
    <div class="w-36 h-36 sm:w-48 sm:h-48 rounded-2xl overflow-hidden bg-[#121216] border border-white/10 shadow-[0_20px_54px_rgba(0,0,0,0.85)] flex-shrink-0">
      <TrackImage src={displayThumb} alt={displayTitle} highQuality eager class="w-full h-full object-cover" />
    </div>

    <div class="flex flex-col gap-2 min-w-0 flex-1">
      <span class="text-[10px] font-mono tracking-widest uppercase text-neutral-400">
        {[displayKind, displayYear].filter(Boolean).join(' • ')}
      </span>

      <h1 class="text-2xl sm:text-4xl font-bold text-white tracking-tight leading-tight">
        {displayTitle}
      </h1>

      <div class="flex items-center gap-2 text-xs sm:text-sm text-neutral-300 flex-wrap">
        {#if displayArtist}
          <button
            type="button"
            onclick={() => navigationStore.openArtistByName(displayArtist, detail?.artist_id)}
            class="font-semibold text-white hover:text-accent hover:underline cursor-pointer text-left"
          >
            {displayArtist}
          </button>
        {/if}
        {#if displayTracks.length > 0}
          <span class="text-neutral-600">•</span>
          <span class="text-neutral-400 font-mono text-xs">
            {displayTracks.length} {displayTracks.length === 1 ? 'track' : 'tracks'}
            {detail?.duration_text ? ` • ${detail.duration_text}` : ''}
          </span>
        {/if}
      </div>

      {#if displayTracks.length > 0}
        <div class="flex items-center gap-2.5 pt-2 flex-wrap">
          <button
            type="button"
            onclick={() => playTracks(0)}
            class="px-5 py-2 rounded-full bg-accent text-accent-contrast text-xs font-semibold flex items-center gap-2 cursor-pointer hover:opacity-90 active:scale-95 transition-all shadow-md"
          >
            <svg class="w-3.5 h-3.5 fill-current" viewBox="0 0 24 24">
              <path d="M8 5v14l11-7z" />
            </svg>
            Play
          </button>

          <button
            type="button"
            onclick={shuffleTracks}
            class="p-2 rounded-full bg-white/[0.06] hover:bg-white/[0.12] text-neutral-200 hover:text-white transition-all cursor-pointer active:scale-95"
            title="Shuffle album"
            aria-label="Shuffle album"
          >
            <svg class="w-4 h-4 stroke-current" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M2 18h1.4c1.3 0 2.5-.6 3.3-1.7l6.1-8.6c.7-1.1 2-1.7 3.3-1.7H22"/>
              <path d="m18 2 4 4-4 4"/>
              <path d="M2 6h1.4c1.3 0 2.5.6 3.3 1.7l2.8 4"/>
              <path d="m15.5 13.7 1.3 1.8c.7 1.1 2 1.7 3.3 1.7H22"/>
              <path d="m18 14 4 4-4 4"/>
            </svg>
          </button>

          {#if isAllCached}
            <div class="flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-accent/10 border border-accent/25 text-accent text-xs font-mono">
              <svg class="w-3.5 h-3.5 stroke-current fill-none" viewBox="0 0 24 24" stroke-width="2.5">
                <path stroke-linecap="round" stroke-linejoin="round" d="M20 6 9 17l-5-5"/>
              </svg>
              <span>Cached</span>
            </div>
          {:else if isCachingAll}
            <div class="flex items-center gap-2 px-3.5 py-1.5 rounded-full bg-white/[0.08] border border-white/15 text-white text-xs font-mono animate-pulse">
              <div class="w-3 h-3 border-2 border-white border-t-transparent rounded-full animate-spin"></div>
              <span>({cachingProgress.current}/{cachingProgress.total})</span>
            </div>
          {:else}
            <button
              type="button"
              onclick={cacheAllAlbumSongs}
              class="flex items-center gap-1.5 px-3.5 py-1.5 rounded-full bg-white/[0.06] hover:bg-white/[0.12] active:scale-95 text-xs text-neutral-300 hover:text-white transition-all cursor-pointer"
            >
              <svg class="w-3.5 h-3.5 stroke-current fill-none" viewBox="0 0 24 24" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>
                <polyline points="7 10 12 15 17 10"/>
                <line x1="12" y1="15" x2="12" y2="3"/>
              </svg>
              <span>Download All</span>
            </button>
          {/if}
        </div>
      {/if}
    </div>
  </div>

  {#if isLoading && displayTracks.length === 0}
    <GhostSkeletons variant="album_tracks" rows={8} />
  {:else if errorMsg && displayTracks.length === 0}
    <div class="py-16 text-center text-sm text-neutral-400">{errorMsg}</div>
  {:else}
    <!-- Ordered Tracklist -->
    <div class="flex flex-col gap-1">
      {#each displayTracks as song, i (`${song.id}_${i}`)}
        <div
          role="button"
          tabindex="0"
          use:songContextMenu={song}
          use:popItem={i}
          onpointerenter={() => player.prefetchStream(song)}
          onclick={() => playTracks(i)}
          onkeydown={(e) => { if (e.key === 'Enter') playTracks(i); }}
          class="flex items-center justify-between gap-3 px-2.5 py-2.5 rounded-xl hover:bg-white/[0.05] active:bg-white/[0.08] transition-colors cursor-pointer group {player.currentSong?.id === song.id ? 'bg-accent/15' : ''}"
        >
          <div class="flex items-center gap-3.5 min-w-0 flex-1">
            <div class="w-6 text-center text-xs font-mono text-neutral-500 flex-shrink-0">
              {#if player.currentSong?.id === song.id && player.isPlaying}
                <PlayingEqualizer isPlaying={player.isPlaying} />
              {:else}
                {i + 1}
              {/if}
            </div>
            <div class="flex flex-col min-w-0 flex-1">
              <span class="text-sm font-medium truncate {player.currentSong?.id === song.id ? 'text-accent' : 'text-white'}">
                {song.title}
              </span>
              <span class="text-xs text-neutral-400 truncate mt-0.5">
                {song.artist || displayArtist}
              </span>
            </div>
          </div>

          <span class="text-xs text-neutral-500 font-mono flex-shrink-0 pr-1">
            {song.duration || '--:--'}
          </span>
        </div>
      {/each}
    </div>

    <!-- Other Versions -->
    {#if detail?.other_versions && detail.other_versions.length > 0}
      <section class="flex flex-col gap-3 pt-4 border-t border-white/[0.06]">
        <h2 class="text-base font-bold text-white tracking-tight">Other Versions</h2>
        <div class="flex gap-3.5 overflow-x-auto pb-2 no-scrollbar">
          {#each detail.other_versions as ver (ver.browse_id)}
            <button
              type="button"
              onclick={() => navigationStore.openAlbum(ver.browse_id, { title: ver.title, artist: ver.artist, thumb: ver.thumb })}
              class="w-36 sm:w-40 flex-shrink-0 flex flex-col gap-2 text-left overflow-hidden group cursor-pointer active:scale-[0.98] transition-transform"
            >
              <div class="w-full aspect-square rounded-2xl overflow-hidden bg-[#121216] border border-white/[0.06] shadow-lg flex-shrink-0">
                <TrackImage src={ver.thumb} alt={ver.title} class="w-full h-full object-cover" />
              </div>
              <div class="w-full min-w-0 px-0.5 overflow-hidden">
                <p class="text-xs font-medium text-neutral-100 truncate">{ver.title}</p>
                <p class="text-[11px] text-neutral-400 truncate mt-0.5">{[ver.year, ver.kind].filter(Boolean).join(' • ') || 'Album'}</p>
              </div>
            </button>
          {/each}
        </div>
      </section>
    {/if}
  {/if}
</div>
