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
  import type { PlaylistDetail, SearchPage, Song } from '../types';

  interface Props {
    browseId: string;
    initialTitle?: string;
    initialThumb?: string;
  }

  let { browseId, initialTitle = '', initialThumb = '' }: Props = $props();

  let detail = $state<PlaylistDetail | null>(null);
  let extraTracks = $state<Song[]>([]);
  let continuationToken = $state<string | null>(null);
  let isLoading = $state<boolean>(true);
  let isLoadingMore = $state<boolean>(false);
  let errorMsg = $state<string | null>(null);
  let isSaving = $state<boolean>(false);
  let isCachingAll = $state<boolean>(false);
  let cachingProgress = $state<{ current: number; total: number }>({ current: 0, total: 0 });
  let renderLimit = $state<number>(120);

  let isAlreadySaved = $derived(playlistStore.isCuratedPlaylistSaved(browseId));

  $effect(() => {
    const id = browseId;
    if (!id) return;
    errorMsg = null;
    extraTracks = [];
    isLoadingMore = false;
    renderLimit = 120;

    const cached = navigationStore.getCachedPlaylist(id);
    if (cached) {
      detail = cached;
      continuationToken = cached.continuation_token ?? null;
      isLoading = false;
      return;
    }

    detail = null;
    continuationToken = null;
    isLoading = true;
    let cancelled = false;
    navigationStore
      .loadPlaylistDetail(id)
      .then((res) => {
        if (cancelled) return;
        detail = res;
        continuationToken = res.continuation_token ?? null;
      })
      .catch((e) => {
        if (cancelled) return;
        console.error('[CuratedPlaylistView] browse failed:', e);
        errorMsg = typeof e === 'string' ? e : 'Could not load playlist.';
      })
      .finally(() => {
        if (!cancelled) isLoading = false;
      });

    return () => {
      cancelled = true;
    };
  });

  let displayTitle = $derived(detail?.title || initialTitle || 'Playlist');
  let displayThumb = $derived(detail?.thumb || initialThumb || detail?.tracks?.[0]?.thumb || '');
  let tracks = $derived<Song[]>([...(detail?.tracks || []), ...extraTracks]);

  async function loadMoreTracks() {
    if (!continuationToken || isLoadingMore || isLoading) return;
    const activeId = browseId;
    isLoadingMore = true;
    try {
      const existingIds = new Set(tracks.map((t) => t.id));
      let token: string | null = continuationToken;
      const collected: Song[] = [];
      let depth = 0;

      while (token && collected.length < 30 && depth < 3) {
        depth++;
        const page: SearchPage = await invoke<SearchPage>('browse_playlist_more', {
          continuationToken: token
        });
        if (browseId !== activeId) return;
        token = page?.continuation_token ?? null;
        for (const s of page?.songs || []) {
          if (s?.id && !existingIds.has(s.id)) {
            existingIds.add(s.id);
            collected.push(s);
          }
        }
      }

      if (browseId !== activeId) return;
      if (collected.length > 0) {
        extraTracks = [...extraTracks, ...collected];
      }
      continuationToken = token;
    } catch {
      continuationToken = null;
    } finally {
      if (browseId === activeId) isLoadingMore = false;
    }
  }

  function handleScroll(e: Event) {
    const el = e.currentTarget as HTMLElement;
    if (!el) return;
    if (el.scrollHeight - el.scrollTop - el.clientHeight <= 800) {
      if (renderLimit < tracks.length) {
        renderLimit += 100;
      }
      void loadMoreTracks();
    }
  }

  let cachedCount = $derived(tracks.filter((s) => savedStore.isSaved(s.id)).length);
  let isAllCached = $derived(tracks.length > 0 && cachedCount === tracks.length);

  function playTracks(startIndex = 0) {
    if (tracks.length === 0) return;
    player.play(
      tracks[startIndex] || tracks[0],
      { type: 'search', title: displayTitle, songs: tracks },
      startIndex
    );
  }

  function shuffleTracks() {
    if (tracks.length === 0) return;
    const shuffled = [...tracks].sort(() => Math.random() - 0.5);
    player.play(shuffled[0], { type: 'search', title: `${displayTitle} Shuffle`, songs: shuffled }, 0);
  }

  async function handleSaveToLibrary() {
    if (!detail || isSaving || isAlreadySaved) return;
    isSaving = true;
    try {
      await playlistStore.saveCuratedPlaylist(detail);
    } finally {
      isSaving = false;
    }
  }

  async function cacheAllTracks() {
    if (isCachingAll || tracks.length === 0) return;
    const toDownload = tracks.filter((s) => !savedStore.isSaved(s.id));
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
      console.error('Playlist download failed:', e);
      navigationStore.showToastNotification('Download interrupted', 1600, 'error');
    } finally {
      isCachingAll = false;
    }
  }
</script>

<div
  onscroll={handleScroll}
  class="flex-1 h-full overflow-y-auto px-4 sm:px-6 md:px-8 pt-3 pb-24 exp-scroll-pb bg-black flex flex-col gap-6 font-sans select-none"
>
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

    <span class="text-xs font-medium text-neutral-400 truncate max-w-[50%]">{displayTitle}</span>

    <button
      type="button"
      onclick={handleSaveToLibrary}
      disabled={!detail || isSaving || isAlreadySaved}
      class="flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-medium transition-all cursor-pointer active:scale-95 disabled:opacity-60 border {isAlreadySaved
        ? 'bg-accent text-accent-contrast border-accent'
        : 'bg-white/[0.06] text-neutral-200 border-white/10 hover:bg-white/[0.12]'}"
    >
      <svg class="w-3.5 h-3.5 stroke-current fill-none" viewBox="0 0 24 24" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        {#if isAlreadySaved}
          <path d="M20 6 9 17l-5-5" />
        {:else}
          <path d="M12 5v14M5 12h14" />
        {/if}
      </svg>
      <span>{isAlreadySaved ? 'In Library' : isSaving ? 'Saving...' : 'Save Playlist'}</span>
    </button>
  </div>

  <!-- Header -->
  <div class="flex flex-col sm:flex-row sm:items-end gap-5 sm:gap-7 pb-1">
    <div class="w-36 h-36 sm:w-48 sm:h-48 rounded-2xl overflow-hidden bg-[#121216] border border-white/10 shadow-[0_20px_54px_rgba(0,0,0,0.85)] flex-shrink-0">
      <TrackImage src={displayThumb} alt={displayTitle} highQuality eager class="w-full h-full object-cover" />
    </div>

    <div class="flex flex-col gap-2 min-w-0 flex-1">
      <span class="text-[10px] font-mono tracking-widest uppercase text-accent">
        Curated Playlist
      </span>
      <h1 class="text-2xl sm:text-4xl font-bold text-white tracking-tight leading-tight">
        {displayTitle}
      </h1>
      {#if detail?.author || detail?.subtitle || tracks.length > 0}
        <p class="text-xs sm:text-sm text-neutral-400">
          {[detail?.author, detail?.subtitle, tracks.length > 0 ? `${tracks.length} tracks` : '']
            .filter(Boolean)
            .join(' • ')}
        </p>
      {/if}
      {#if detail?.description}
        <p class="text-xs text-neutral-500 line-clamp-2 max-w-2xl">{detail.description}</p>
      {/if}

      {#if tracks.length > 0}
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
            title="Shuffle playlist"
            aria-label="Shuffle playlist"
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
              onclick={cacheAllTracks}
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

  {#if isLoading && tracks.length === 0}
    <GhostSkeletons variant="playlist_tracks" rows={8} />
  {:else if errorMsg && tracks.length === 0}
    <div class="py-16 text-center text-sm text-neutral-400">{errorMsg}</div>
  {:else}
    <div class="flex flex-col gap-1">
      {#each tracks.slice(0, renderLimit) as song, i (`${song.id}_${i}`)}
        <div
          role="button"
          tabindex="0"
          use:songContextMenu={song}
          use:popItem={i}
          onpointerenter={() => player.prefetchStream(song)}
          onclick={() => playTracks(i)}
          onkeydown={(e) => { if (e.key === 'Enter') playTracks(i); }}
          class="flex items-center justify-between gap-3 px-2.5 py-2 rounded-xl hover:bg-white/[0.05] active:bg-white/[0.08] transition-colors cursor-pointer group {player.currentSong?.id === song.id ? 'bg-accent/15' : ''}"
        >
          <div class="flex items-center gap-3 min-w-0 flex-1">
            <div class="w-5 text-center text-xs font-mono text-neutral-500 flex-shrink-0">
              {#if player.currentSong?.id === song.id && player.isPlaying}
                <PlayingEqualizer isPlaying={player.isPlaying} />
              {:else}
                {i + 1}
              {/if}
            </div>
            <div class="w-11 h-11 rounded-lg overflow-hidden bg-neutral-900 flex-shrink-0">
              <TrackImage src={song.thumb} songId={song.id} alt={song.title} class="w-full h-full object-cover" />
            </div>
            <div class="flex flex-col min-w-0 flex-1">
              <span class="text-sm font-medium truncate {player.currentSong?.id === song.id ? 'text-accent' : 'text-white'}">
                {song.title}
              </span>
              <div class="flex items-center gap-1.5 text-xs text-neutral-400 truncate mt-0.5">
                <button
                  type="button"
                  onclick={(e) => {
                    e.stopPropagation();
                    void navigationStore.openArtistByName(song.artist, song.artist_id);
                  }}
                  class="truncate hover:text-white hover:underline cursor-pointer text-left"
                >
                  {song.artist}
                </button>
                {#if song.album && song.album.toLowerCase() !== song.artist.toLowerCase()}
                  <span class="text-neutral-600">•</span>
                  <button
                    type="button"
                    onclick={(e) => {
                      e.stopPropagation();
                      void navigationStore.openAlbumByName(song.album, song.artist, song.album_id);
                    }}
                    class="truncate hover:text-white hover:underline cursor-pointer text-left"
                  >
                    {song.album}
                  </button>
                {/if}
              </div>
            </div>
          </div>

          <span class="text-xs text-neutral-500 font-mono flex-shrink-0 pr-1">
            {song.duration || '--:--'}
          </span>
        </div>
      {/each}
      {#if isLoadingMore}
        <div class="py-5 flex items-center justify-center w-full">
          <div class="w-5 h-5 border-2 border-white/20 border-t-accent rounded-full animate-spin"></div>
        </div>
      {/if}
    </div>
  {/if}
</div>
