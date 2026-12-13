<script lang="ts">
  import { invoke } from '@tauri-apps/api/core';
  import { isMobile } from '../platform';
  import { player } from '../player.svelte';
  import { navigationStore } from '../navigationStore.svelte';
  import { artistStore } from '../artistStore.svelte';
  import { songContextMenu } from '../songContextMenuStore.svelte';
  import { popItem } from '../popAction';
  import TrackImage from './TrackImage.svelte';
  import PlayingEqualizer from './PlayingEqualizer.svelte';
  import BackIcon from './BackIcon.svelte';
  import GhostSkeletons from './GhostSkeletons.svelte';
  import type { ArtistDetail, Song } from '../types';

  interface Props {
    browseId: string;
    initialName?: string;
    initialThumb?: string;
  }

  let { browseId, initialName = '', initialThumb = '' }: Props = $props();

  let detail = $state<ArtistDetail | null>(null);
  let isLoading = $state<boolean>(true);
  let errorMsg = $state<string | null>(null);
  let showFullBio = $state<boolean>(false);
  let isMobileView = $state<boolean>(isMobile());
  let stickyHeaderEl = $state<HTMLDivElement | null>(null);
  let stickyTitleEl = $state<HTMLSpanElement | null>(null);
  let heroBackdropEl = $state<HTMLDivElement | null>(null);

  let isPinned = $derived(artistStore.isPinned(browseId));

  function handleArtistScroll(e: Event) {
    const scroller = e.currentTarget as HTMLDivElement | null;
    if (!scroller) return;
    const y = Math.max(0, scroller.scrollTop);
    const ratio = Math.min(1, Math.max(0, (y - 68) / 130));
    if (stickyHeaderEl) {
      stickyHeaderEl.style.backgroundColor = ratio > 0.02 ? `rgba(7, 7, 10, ${(ratio * 0.8).toFixed(3)})` : 'transparent';
      stickyHeaderEl.style.backdropFilter = ratio > 0.08 ? 'blur(24px) saturate(1.4)' : 'none';
      stickyHeaderEl.style.borderBottomColor = ratio > 0.05 ? `rgba(255, 255, 255, ${(ratio * 0.08).toFixed(3)})` : 'transparent';
    }
    if (stickyTitleEl) {
      stickyTitleEl.style.opacity = ratio.toFixed(3);
      stickyTitleEl.style.transform = `translate3d(0, ${((1 - ratio) * 6).toFixed(1)}px, 0)`;
    }
    if (heroBackdropEl && y < 480) {
      heroBackdropEl.style.transform = `translate3d(0, ${(y * 0.24).toFixed(1)}px, 0)`;
    }
  }

  async function handleTopDragMouseDown(e: MouseEvent) {
    if (isMobileView || e.button !== 0 || (e.target as HTMLElement).closest('button, a')) return;
    try {
      await invoke('start_drag');
    } catch {
      // ignore on unsupported platforms
    }
  }

  async function handleTopDragDblClick(e: MouseEvent) {
    if (isMobileView || (e.target as HTMLElement).closest('button, a')) return;
    try {
      await invoke('toggle_maximize_window');
    } catch {
      // ignore
    }
  }

  $effect(() => {
    const id = browseId;
    if (!id) return;
    errorMsg = null;
    showFullBio = false;

    const cached = navigationStore.getCachedArtist(id);
    if (cached) {
      detail = cached;
      isLoading = false;
      return;
    }

    detail = null;
    isLoading = true;
    let cancelled = false;
    navigationStore
      .loadArtistDetail(id)
      .then((res) => {
        if (cancelled) return;
        detail = res;
      })
      .catch((e) => {
        if (cancelled) return;
        console.error('[ArtistView] browse failed:', e);
        errorMsg = typeof e === 'string' ? e : 'Could not load artist page.';
      })
      .finally(() => {
        if (!cancelled) isLoading = false;
      });

    return () => {
      cancelled = true;
    };
  });

  let displayName = $derived(detail?.name || initialName || 'Artist');
  let displayThumb = $derived(detail?.thumb || initialThumb || '');

  function playTopSongs(startIndex = 0) {
    const songs = detail?.top_songs || [];
    if (songs.length === 0) return;
    player.play(songs[startIndex] || songs[0], { type: 'search', title: displayName, songs }, startIndex);
  }

  function shuffleTopSongs() {
    const songs = detail?.top_songs || [];
    if (songs.length === 0) return;
    const shuffled = [...songs].sort(() => Math.random() - 0.5);
    player.play(shuffled[0], { type: 'search', title: `${displayName} Shuffle`, songs: shuffled }, 0);
  }

  function handleTogglePin() {
    if (detail) {
      void artistStore.togglePin(detail);
    } else {
      void artistStore.togglePin({
        browse_id: browseId,
        name: displayName,
        thumb: displayThumb,
        subscribers: '',
        pinned_at: Math.floor(Date.now() / 1000)
      });
    }
  }
</script>

<div
  onscroll={handleArtistScroll}
  class="flex-1 h-full overflow-y-auto overflow-x-hidden pb-32 exp-scroll-pb bg-black flex flex-col font-sans select-none relative"
>
  <!-- Floating Full-Bleed Top Bar (Occupies status bar / desktop titlebar seamlessly) -->
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div
    bind:this={stickyHeaderEl}
    data-tauri-drag-region={!isMobileView ? true : undefined}
    onmousedown={handleTopDragMouseDown}
    ondblclick={handleTopDragDblClick}
    class="sticky top-0 z-30 w-full -mb-[calc(3.5rem+env(safe-area-inset-top,0px))] sm:-mb-16 border-b border-transparent transition-[backdrop-filter] duration-150 cursor-default"
    style="padding-top: {isMobileView ? 'env(safe-area-inset-top, 0px)' : '0px'};"
  >
    <div class="h-14 sm:h-16 px-4 sm:px-6 md:px-8 {isMobileView ? '' : 'pr-40'} flex items-center justify-between gap-3">
      <button
        type="button"
        data-tauri-drag-region="false"
        onclick={() => navigationStore.popDetail()}
        class="flex items-center gap-1.5 h-9 pl-2.5 pr-3.5 rounded-full text-xs font-medium text-neutral-100 hover:text-white bg-black/45 hover:bg-black/65 backdrop-blur-xl border border-white/[0.14] shadow-[0_6px_20px_rgba(0,0,0,0.45)] transition-all cursor-pointer active:scale-95 flex-shrink-0"
      >
        <BackIcon size={17} strokeWidth={2.1} />
        <span>Back</span>
      </button>

      {#if detail || initialName}
        <span
          bind:this={stickyTitleEl}
          class="text-sm font-semibold text-white tracking-tight truncate max-w-[44%] opacity-0 pointer-events-none will-change-[opacity,transform]"
        >
          {displayName}
        </span>
      {/if}

      <button
        type="button"
        data-tauri-drag-region="false"
        onclick={handleTogglePin}
        class="flex items-center gap-1.5 h-9 px-3.5 rounded-full text-xs font-medium transition-all cursor-pointer active:scale-95 border flex-shrink-0 shadow-[0_6px_20px_rgba(0,0,0,0.4)] {isPinned
          ? 'bg-accent text-accent-contrast border-accent shadow-[0_0_20px_var(--accent-glow)]'
          : 'bg-black/45 text-neutral-100 border-white/[0.14] hover:bg-black/65 backdrop-blur-xl'}"
        title={isPinned ? 'Unpin artist from library' : 'Pin artist to library'}
      >
        <svg class="w-3.5 h-3.5 {isPinned ? 'fill-current' : 'stroke-current fill-none'}" viewBox="0 0 24 24" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M12 17v5" />
          <path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z" />
        </svg>
        <span>{isPinned ? 'Pinned' : 'Pin Artist'}</span>
      </button>
    </div>
  </div>

  <!-- Full-Bleed Atmospheric Artist Hero Stage (Extends to y = 0 behind TopBar & Status Bar) -->
  <section class="relative w-full overflow-hidden px-4 sm:px-6 md:px-8 pt-[calc(env(safe-area-inset-top,0px)+4.5rem)] sm:pt-24 pb-7">
    <!-- Multi-Layered Portrait & Accent Aura Backdrop -->
    <div bind:this={heroBackdropEl} class="absolute inset-0 pointer-events-none will-change-transform overflow-hidden">
      {#if displayThumb}
        <div class="absolute inset-0">
          <TrackImage
            src={displayThumb}
            alt=""
            highQuality
            eager
            class="w-full h-full object-cover object-center scale-125 blur-3xl opacity-55 saturate-150"
          />
        </div>
        <div
          class="absolute inset-0 opacity-35"
          style="mask-image: radial-gradient(ellipse 88% 92% at 62% 24%, rgba(0,0,0,0.95) 0%, rgba(0,0,0,0.45) 45%, transparent 78%); -webkit-mask-image: radial-gradient(ellipse 88% 92% at 62% 24%, rgba(0,0,0,0.95) 0%, rgba(0,0,0,0.45) 45%, transparent 78%);"
        >
          <TrackImage
            src={displayThumb}
            alt=""
            highQuality
            eager
            class="w-full h-full object-cover object-top"
          />
        </div>
      {/if}
      <div class="absolute inset-0 bg-[radial-gradient(ellipse_at_top_left,var(--accent-glow),transparent_62%)]"></div>
      <div class="absolute inset-0 bg-[radial-gradient(ellipse_at_top_right,var(--accent-subtle),transparent_58%)]"></div>
      <div class="absolute inset-0 bg-gradient-to-b from-black/20 via-black/58 to-black"></div>
    </div>

    <!-- Foreground Hero Portrait + Editorial Typography -->
    <div class="relative z-10 flex flex-col sm:flex-row sm:items-end gap-5 sm:gap-7">
      <div class="w-28 h-28 sm:w-40 sm:h-40 rounded-full overflow-hidden bg-[#111115] ring-1 ring-white/20 shadow-[0_24px_60px_rgba(0,0,0,0.9)] flex-shrink-0 flex items-center justify-center relative">
        <TrackImage src={displayThumb} alt={displayName} highQuality eager class="w-full h-full object-cover" />
      </div>

      <div class="flex flex-col gap-2.5 min-w-0 flex-1">
        <div class="flex items-center gap-2 flex-wrap">
          <span class="text-[10px] font-mono tracking-widest uppercase px-2.5 py-0.5 rounded-full bg-white/[0.1] backdrop-blur-md text-neutral-100 border border-white/[0.14]">
            Artist
          </span>
          {#if detail?.monthly_listeners}
            <span class="text-xs text-neutral-200/80 font-mono drop-shadow">{detail.monthly_listeners}</span>
          {:else if detail?.subscribers}
            <span class="text-xs text-neutral-200/80 font-mono drop-shadow">{detail.subscribers} subscribers</span>
          {/if}
        </div>

        <h1 class="text-3xl sm:text-5xl font-bold text-white tracking-tight leading-[1.06] drop-shadow-[0_6px_24px_rgba(0,0,0,0.65)]">
          {displayName}
        </h1>

        {#if detail?.top_songs && detail.top_songs.length > 0}
          <div class="flex items-center gap-3 pt-1 flex-wrap">
            <button
              type="button"
              onclick={() => playTopSongs(0)}
              class="px-5 py-2.5 rounded-full bg-accent text-accent-contrast text-xs font-semibold flex items-center gap-2 cursor-pointer hover:opacity-90 active:scale-95 transition-all shadow-[0_8px_24px_rgba(0,0,0,0.45)]"
            >
              <svg class="w-3.5 h-3.5 fill-current" viewBox="0 0 24 24">
                <path d="M8 5v14l11-7z" />
              </svg>
              Play
            </button>

            <button
              type="button"
              onclick={shuffleTopSongs}
              class="p-2.5 rounded-full bg-white/[0.1] hover:bg-white/[0.18] backdrop-blur-md border border-white/[0.12] text-neutral-100 hover:text-white transition-all cursor-pointer active:scale-95"
              title="Shuffle top songs"
              aria-label="Shuffle top songs"
            >
              <svg class="w-4 h-4 stroke-current" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <path d="M2 18h1.4c1.3 0 2.5-.6 3.3-1.7l6.1-8.6c.7-1.1 2-1.7 3.3-1.7H22"/>
                <path d="m18 2 4 4-4 4"/>
                <path d="M2 6h1.4c1.3 0 2.5.6 3.3 1.7l2.8 4"/>
                <path d="m15.5 13.7 1.3 1.8c.7 1.1 2 1.7 3.3 1.7H22"/>
                <path d="m18 14 4 4-4 4"/>
              </svg>
            </button>
          </div>
        {/if}
      </div>
    </div>
  </section>

  <!-- Main Content Body -->
  <div class="px-4 sm:px-6 md:px-8 flex flex-col gap-6 pt-2">

  {#if isLoading && !detail}
    <GhostSkeletons variant="artist_body" />
  {:else if errorMsg && !detail}
    <div class="py-16 flex flex-col items-center justify-center gap-3 text-center">
      <p class="text-sm text-neutral-400">{errorMsg}</p>
      <button
        type="button"
        onclick={() => {
          const current = browseId;
          browseId = '';
          queueMicrotask(() => { browseId = current; });
        }}
        class="px-4 py-1.5 rounded-full bg-white/[0.08] hover:bg-white/[0.14] text-xs text-white cursor-pointer"
      >
        Retry
      </button>
    </div>
  {:else if detail}
    <!-- Top Songs -->
    {#if detail.top_songs.length > 0}
      <section class="flex flex-col gap-2">
        <div class="flex items-center justify-between">
          <h2 class="text-base sm:text-lg font-bold text-white tracking-tight">Top Songs</h2>
          {#if detail.top_songs_browse_id}
            <button
              type="button"
              onclick={() => navigationStore.openCuratedPlaylist(detail!.top_songs_browse_id!, { title: `${detail!.name} • Top Songs`, thumb: detail!.thumb })}
              class="text-xs font-medium text-neutral-400 hover:text-accent transition-colors cursor-pointer"
            >
              See all
            </button>
          {/if}
        </div>

        <div class="flex flex-col gap-1">
          {#each detail.top_songs as song, i (`${song.id}_${i}`)}
            <div
              role="button"
              tabindex="0"
              use:songContextMenu={song}
              use:popItem={i}
              onpointerenter={() => player.prefetchStream(song)}
              onclick={() => playTopSongs(i)}
              onkeydown={(e) => { if (e.key === 'Enter') playTopSongs(i); }}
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
                    <span class="truncate">{song.artist}</span>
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
        </div>
      </section>
    {/if}

    <!-- Albums -->
    {#if detail.albums.length > 0}
      <section class="flex flex-col gap-3">
        <h2 class="text-base sm:text-lg font-bold text-white tracking-tight">Albums</h2>
        <div class="flex gap-3.5 overflow-x-auto pb-2 no-scrollbar">
          {#each detail.albums as alb (alb.browse_id)}
            <button
              type="button"
              onclick={() => navigationStore.openAlbum(alb.browse_id, { title: alb.title, artist: alb.artist, thumb: alb.thumb })}
              class="w-36 sm:w-44 flex-shrink-0 flex flex-col gap-2 text-left overflow-hidden group cursor-pointer active:scale-[0.98] transition-transform"
            >
              <div class="w-full aspect-square rounded-2xl overflow-hidden bg-[#121216] border border-white/[0.06] relative shadow-lg flex-shrink-0">
                <TrackImage src={alb.thumb} alt={alb.title} class="w-full h-full object-cover" />
              </div>
              <div class="w-full min-w-0 px-0.5 overflow-hidden">
                <p class="text-xs sm:text-sm font-medium text-neutral-100 group-hover:text-white truncate">{alb.title}</p>
                <p class="text-[11px] text-neutral-400 truncate mt-0.5">
                  {[alb.year, alb.kind].filter(Boolean).join(' • ') || 'Album'}
                </p>
              </div>
            </button>
          {/each}
        </div>
      </section>
    {/if}

    <!-- Singles & EPs -->
    {#if detail.singles.length > 0}
      <section class="flex flex-col gap-3">
        <h2 class="text-base sm:text-lg font-bold text-white tracking-tight">Singles & EPs</h2>
        <div class="flex gap-3.5 overflow-x-auto pb-2 no-scrollbar">
          {#each detail.singles as alb (alb.browse_id)}
            <button
              type="button"
              onclick={() => navigationStore.openAlbum(alb.browse_id, { title: alb.title, artist: alb.artist, thumb: alb.thumb })}
              class="w-36 sm:w-44 flex-shrink-0 flex flex-col gap-2 text-left overflow-hidden group cursor-pointer active:scale-[0.98] transition-transform"
            >
              <div class="w-full aspect-square rounded-2xl overflow-hidden bg-[#121216] border border-white/[0.06] relative shadow-lg flex-shrink-0">
                <TrackImage src={alb.thumb} alt={alb.title} class="w-full h-full object-cover" />
              </div>
              <div class="w-full min-w-0 px-0.5 overflow-hidden">
                <p class="text-xs sm:text-sm font-medium text-neutral-100 group-hover:text-white truncate">{alb.title}</p>
                <p class="text-[11px] text-neutral-400 truncate mt-0.5">
                  {[alb.year, alb.kind].filter(Boolean).join(' • ') || 'Single'}
                </p>
              </div>
            </button>
          {/each}
        </div>
      </section>
    {/if}

    <!-- Featured On Playlists -->
    {#if detail.featured_on.length > 0}
      <section class="flex flex-col gap-3">
        <h2 class="text-base sm:text-lg font-bold text-white tracking-tight">Featured Playlists</h2>
        <div class="flex gap-3.5 overflow-x-auto pb-2 no-scrollbar">
          {#each detail.featured_on as pl (pl.browse_id)}
            <button
              type="button"
              onclick={() => navigationStore.openCuratedPlaylist(pl.browse_id, { title: pl.title, thumb: pl.thumb })}
              class="w-36 sm:w-44 flex-shrink-0 flex flex-col gap-2 text-left overflow-hidden group cursor-pointer active:scale-[0.98] transition-transform"
            >
              <div class="w-full aspect-square rounded-2xl overflow-hidden bg-[#121216] border border-white/[0.06] relative shadow-lg flex-shrink-0">
                <TrackImage src={pl.thumb} alt={pl.title} class="w-full h-full object-cover" />
              </div>
              <div class="w-full min-w-0 px-0.5 overflow-hidden">
                <p class="text-xs sm:text-sm font-medium text-neutral-100 group-hover:text-white truncate">{pl.title}</p>
                <p class="text-[11px] text-neutral-400 truncate mt-0.5">{pl.subtitle || 'Playlist'}</p>
              </div>
            </button>
          {/each}
        </div>
      </section>
    {/if}

    <!-- Similar Artists -->
    {#if detail.similar_artists.length > 0}
      <section class="flex flex-col gap-3">
        <h2 class="text-base sm:text-lg font-bold text-white tracking-tight">Fans Also Like</h2>
        <div class="flex gap-4 overflow-x-auto pb-2 no-scrollbar">
          {#each detail.similar_artists as art (art.browse_id)}
            <button
              type="button"
              onclick={() => navigationStore.openArtist(art.browse_id, { name: art.name, thumb: art.thumb })}
              class="w-28 sm:w-36 flex-shrink-0 flex flex-col items-center text-center gap-2 overflow-hidden group cursor-pointer active:scale-[0.97] transition-transform"
            >
              <div class="w-24 h-24 sm:w-32 sm:h-32 rounded-full overflow-hidden bg-[#121216] border border-white/[0.08] shadow-lg flex items-center justify-center flex-shrink-0">
                <TrackImage src={art.thumb} alt={art.name} class="w-full h-full object-cover" />
              </div>
              <div class="w-full min-w-0 px-1 overflow-hidden">
                <p class="text-xs sm:text-sm font-medium text-neutral-100 group-hover:text-white truncate">{art.name}</p>
                {#if art.subtitle}
                  <p class="text-[10.5px] text-neutral-500 truncate mt-0.5">{art.subtitle}</p>
                {/if}
              </div>
            </button>
          {/each}
        </div>
      </section>
    {/if}

    <!-- About Bio -->
    {#if detail.description}
      <section class="flex flex-col gap-2.5 p-4 rounded-2xl bg-white/[0.03] border border-white/[0.07]">
        <h2 class="text-sm font-bold text-neutral-200 tracking-tight">About</h2>
        <p class="text-xs sm:text-sm text-neutral-400 leading-relaxed {showFullBio ? '' : 'line-clamp-3'}">
          {detail.description}
        </p>
        {#if detail.description.length > 180}
          <button
            type="button"
            onclick={() => (showFullBio = !showFullBio)}
            class="self-start text-xs font-medium text-accent hover:underline cursor-pointer"
          >
            {showFullBio ? 'Show less' : 'Read more'}
          </button>
        {/if}
      </section>
    {/if}
  {/if}
  </div>
</div>
