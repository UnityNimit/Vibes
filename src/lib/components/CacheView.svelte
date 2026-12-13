<script lang="ts">
  import { onMount } from 'svelte';
  import { invoke } from '@tauri-apps/api/core';
  import { listen } from '@tauri-apps/api/event';
  import { isMobile } from '../platform';
  import { player } from '../player.svelte';
  import { savedStore } from '../savedStore.svelte';
  import { navigationStore } from '../navigationStore.svelte';
  import { formatBytes } from '../utils';
  import { songContextMenu } from '../songContextMenuStore.svelte';
  import { popItem } from '../popAction';
  import TrackImage from './TrackImage.svelte';
  import PlayingEqualizer from './PlayingEqualizer.svelte';
  import type { CacheItem, CacheStats, Song } from '../types';

  let cachedItems = $derived(savedStore.items);
  let stats = $state<CacheStats>({ total_songs: 0, total_size_mb: 0 });
  let isLoading = $state(true);
  let isMobileView = $state(isMobile());
  let visibleLimit = $state<number>(100);

  function handleScroll(e: Event) {
    const el = e.currentTarget as HTMLElement;
    if (!el) return;
    if (el.scrollHeight - el.scrollTop - el.clientHeight <= 800 && visibleLimit < cachedItems.length) {
      visibleLimit += 100;
    }
  }

  async function loadCache() {
    isLoading = true;
    try {
      await savedStore.refresh();
      stats = await invoke<CacheStats>('get_stats');
    } catch (e) {
      console.error(e);
    } finally {
      isLoading = false;
    }
  }

  onMount(() => {
    isMobileView = isMobile();
    loadCache();

    let unlisten: (() => void) | undefined;
    listen('cache-updated', async () => {
      await savedStore.refresh();
      try {
        stats = await invoke<CacheStats>('get_stats');
      } catch (_) {}
    }).then((u) => { unlisten = u; }).catch(() => {});

    return () => {
      if (unlisten) unlisten();
    };
  });

  async function deleteItem(id: string, e: MouseEvent) {
    e.stopPropagation();
    try {
      await invoke('delete_cache', { id });
      await savedStore.refresh();
      stats = await invoke<CacheStats>('get_stats');
      navigationStore.showToastNotification('Removed download', 1300, 'neutral');
    } catch (err) {
      console.error(err);
      navigationStore.showToastNotification('Remove failed', 1500, 'error');
    }
  }

  function toSong(item: CacheItem): Song {
    return {
      id: item.id,
      title: item.title,
      artist: item.artist,
      album: item.album,
      duration: item.duration,
      thumb: item.thumb
    };
  }

  function playCacheSong(item: CacheItem, index: number) {
    const allCachedSongs: Song[] = cachedItems.map(i => ({
      id: i.id,
      title: i.title,
      artist: i.artist,
      album: i.album,
      duration: i.duration,
      thumb: i.thumb,
    }));
    const song = allCachedSongs[index] ?? {
      id: item.id,
      title: item.title,
      artist: item.artist,
      album: item.album,
      duration: item.duration,
      thumb: item.thumb,
    };
    player.play(song, { type: 'saved', title: 'Saved Tracks', songs: allCachedSongs }, index);
  }
</script>

<div
  onscroll={handleScroll}
  class="flex-1 h-full overflow-y-auto px-3 sm:px-6 pt-2 sm:pt-3 pb-28 flex flex-col gap-5 select-none font-sans bg-black w-full smooth-scroll-container"
>
  <!-- Minimalist Header (Full Width, Zero Partition Line) -->
  <div class="flex items-center justify-between min-h-10 -mb-2 w-full select-none">
    <p class="text-xs text-neutral-500 font-mono">
      {stats.total_songs} {stats.total_songs === 1 ? 'track' : 'tracks'} • {stats.total_size_mb.toFixed(1)} MB
    </p>
  </div>

  <!-- Content: Strict CSS Grid Alignment & Full Horizontal Expansion -->
  {#if isLoading}
    <div class="flex items-center justify-center py-20">
      <div class="w-6 h-6 border-2 border-white border-t-transparent rounded-full animate-spin"></div>
    </div>
  {:else if cachedItems.length > 0}
    <div class="flex flex-col gap-1 w-full">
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

      <!-- Result Rows -->
      {#each cachedItems.slice(0, visibleLimit) as item, i (item.id ?? i)}
        {#if isMobileView}
          <!-- Android Mobile Track Row: Pure Track (Art + Title/Artist) + Time + Delete Action -->
          <div
            role="button"
            tabindex="0"
            use:songContextMenu={toSong(item)}
            use:popItem={i}
            onclick={() => playCacheSong(item, i)}
            onkeydown={(e) => { if (e.key === 'Enter') playCacheSong(item, i); }}
            class="flex items-center justify-between gap-3 px-2.5 py-2.5 rounded-xl transition-colors cursor-pointer w-full group active:bg-white/[0.08] {player.currentSong?.id === item.id ? 'bg-accent/15' : ''}"
          >
            <!-- Track: Thumbnail + Title & Artist -->
            <div class="flex items-center gap-3 min-w-0 flex-1">
              <div class="w-12 h-12 rounded-lg bg-[#111114] overflow-hidden flex-shrink-0 relative">
                <TrackImage src={item.thumb} songId={item.id} alt={item.title} class="w-full h-full object-cover" iconClass="w-5 h-5 text-neutral-500" />
              </div>
              <div class="flex flex-col min-w-0 flex-1">
                <h3 class="text-sm font-medium truncate {player.currentSong?.id === item.id ? 'text-accent' : 'text-neutral-100'}">
                  {item.title}
                </h3>
                <p class="text-xs text-neutral-400 font-normal truncate mt-0.5">
                  {item.artist}
                </p>
              </div>
            </div>

            <!-- Time + Delete Action -->
            <div class="flex items-center gap-2 flex-shrink-0 pl-2">
              {#if player.currentSong?.id === item.id && player.isPlaying}
                <PlayingEqualizer isPlaying={player.isPlaying} />
              {:else}
                <span class="text-xs text-neutral-500 font-mono">
                  {item.duration}
                </span>
              {/if}
              <button
                onclick={(e) => deleteItem(item.id, e)}
                class="p-2 text-neutral-500 active:text-white transition-colors cursor-pointer"
                title="Delete from saved"
                aria-label="Delete from saved"
              >
                <svg class="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
                </svg>
              </button>
            </div>
          </div>
        {:else}
          <!-- Desktop Grid Row (Unchanged) -->
          <div
            role="button"
            tabindex="0"
            use:songContextMenu={toSong(item)}
            use:popItem={i}
            onclick={() => playCacheSong(item, i)}
            onkeydown={(e) => { if (e.key === 'Enter') playCacheSong(item, i); }}
            class="grid grid-cols-[32px_minmax(180px,1.6fr)_80px_minmax(140px,1.2fr)_64px_36px] items-center gap-4 px-3 py-2 rounded-xl hover:bg-white/[0.04] cursor-pointer transition-colors w-full group virtual-scroll-item {player.currentSong?.id === item.id ? 'bg-accent/10' : ''}"
          >
            <!-- 1. Index or Pulse Equalizer -->
            <div class="text-xs text-neutral-500 group-hover:text-white font-mono flex items-center justify-center">
              {#if player.currentSong?.id === item.id && player.isPlaying}
                <PlayingEqualizer isPlaying={player.isPlaying} />
              {:else}
                <span class="group-hover:hidden">{i + 1}</span>
                <svg class="w-3.5 h-3.5 hidden group-hover:block fill-current" viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg>
              {/if}
            </div>

            <!-- 2. Track: Thumbnail + Title -->
            <div class="flex items-center gap-3 min-w-0">
              <div class="w-10 h-10 aspect-square rounded-lg bg-[#111114] overflow-hidden flex-shrink-0">
                <TrackImage src={item.thumb} songId={item.id} alt={item.title} class="w-full h-full object-cover" iconClass="w-4 h-4 text-neutral-500" />
              </div>
              <div class="flex flex-col min-w-0 flex-1">
                <div class="flex items-center gap-1.5">
                  <h3 class="text-xs sm:text-sm font-medium truncate {player.currentSong?.id === item.id ? 'text-accent' : 'text-neutral-200 group-hover:text-white'}">
                    {item.title}
                  </h3>
                </div>
                <p class="text-xs text-neutral-400 font-normal truncate mt-0.5 md:hidden">
                  {item.artist}
                </p>
              </div>
            </div>

            <!-- 3. Disk Size -->
            <div class="text-right text-xs text-neutral-400 font-mono">
              {formatBytes(item.file_size_bytes)}
            </div>

            <!-- 4. Artist / Album -->
            <div class="text-xs text-neutral-400 font-normal truncate text-left" title={item.album || item.artist}>
              {item.album || item.artist}
            </div>

            <!-- 5. Duration -->
            <div class="text-right text-xs text-neutral-400 font-mono">
              {item.duration}
            </div>

            <!-- 6. Delete Action Button -->
            <div class="flex items-center justify-end">
              <button
                onclick={(e) => deleteItem(item.id, e)}
                class="p-1.5 text-neutral-600 hover:text-white transition-colors cursor-pointer"
                title="Delete from saved"
              >
                <svg class="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
                </svg>
              </button>
            </div>
          </div>
        {/if}
      {/each}
    </div>
  {:else}
    <div class="py-24 text-center flex flex-col items-center gap-2">
      <p class="text-xs font-mono text-neutral-500">NO SAVED TRACKS YET</p>
    </div>
  {/if}
</div>
