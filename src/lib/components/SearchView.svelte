<script lang="ts">
  import { onMount } from 'svelte';
  import { invoke } from '@tauri-apps/api/core';
  import { isMobile } from '../platform';
  import { player } from '../player.svelte';
  import { savedStore } from '../savedStore.svelte';
  import { feedStore } from '../feedStore.svelte';
  import { searchStore } from '../searchStore.svelte';
  import { cleanArtistName, formatSongSize } from '../utils';
  import { navigationStore } from '../navigationStore.svelte';
  import { songContextMenu } from '../songContextMenuStore.svelte';
  import { popItem } from '../popAction';
  import TrackImage from './TrackImage.svelte';
  import PlayingEqualizer from './PlayingEqualizer.svelte';
  import type { SearchPage, Song } from '../types';

  let query = $derived(searchStore.query);
  let results = $derived(searchStore.results);
  let continuationToken = $derived(searchStore.continuationToken);
  let isSearching = $derived(searchStore.isSearching);
  let isLoadingMore = $derived(searchStore.isLoadingMore);
  let hasSearched = $derived(searchStore.hasSearched);
  let scrollContainerEl = $state<HTMLDivElement | null>(null);
  let searchAreaEl = $state<HTMLDivElement | null>(null);
  let searchInputEl = $state<HTMLInputElement | null>(null);
  let isSearchFocused = $state<boolean>(false);
  let showSearchHistory = $derived(isSearchFocused || (!hasSearched && query.trim().length > 0));
  let isMobileView = $state(isMobile());

  // Containers for horizontal carousels
  let recommendedContainerEl = $state<HTMLDivElement | null>(null);
  let trendingContainerEl = $state<HTMLDivElement | null>(null);
  let newContainerEl = $state<HTMLDivElement | null>(null);
  let oldContainerEl = $state<HTMLDivElement | null>(null);

  // Mouse drag-to-scroll interaction for desktop (Touch devices use native hardware compositor momentum)
  let isPointerDown = false;
  let dragStartX = 0;
  let dragScrollLeft = 0;
  let activeDragEl: HTMLElement | null = null;
  let didDrag = false;

  let historyTouchTimer: ReturnType<typeof setTimeout> | null = null;
  let focusOutTimer: ReturnType<typeof setTimeout> | null = null;
  let pointerInsideResetTimer: ReturnType<typeof setTimeout> | null = null;
  let pointerInsideSearchArea = false;
  let activeHistoryItem = $state<string | null>(null);

  function clearFocusTimers() {
    if (focusOutTimer) {
      clearTimeout(focusOutTimer);
      focusOutTimer = null;
    }
    if (pointerInsideResetTimer) {
      clearTimeout(pointerInsideResetTimer);
      pointerInsideResetTimer = null;
    }
  }

  function openSearchFocus() {
    if (focusOutTimer) {
      clearTimeout(focusOutTimer);
      focusOutTimer = null;
    }
    isSearchFocused = true;
  }

  function closeSearchFocus(blurInput = false) {
    clearFocusTimers();
    pointerInsideSearchArea = false;
    isSearchFocused = false;
    activeHistoryItem = null;
    if (blurInput && typeof document !== 'undefined' && document.activeElement === searchInputEl) {
      searchInputEl?.blur();
    }
  }

  function handleSearchFocusOut(e: FocusEvent) {
    if (pointerInsideSearchArea) return;
    const nextTarget = e.relatedTarget as Node | null;
    if (nextTarget && searchAreaEl?.contains(nextTarget)) return;
    if (focusOutTimer) clearTimeout(focusOutTimer);
    // Defer collapse slightly so outside clicks register on unshifted targets first
    focusOutTimer = setTimeout(() => {
      focusOutTimer = null;
      if (pointerInsideSearchArea) return;
      const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
      if (activeEl && searchAreaEl?.contains(activeEl)) return;
      isSearchFocused = false;
      activeHistoryItem = null;
    }, 140);
  }

  function handleWindowPointerUp() {
    if (!pointerInsideSearchArea) return;
    if (pointerInsideResetTimer) clearTimeout(pointerInsideResetTimer);
    pointerInsideResetTimer = setTimeout(() => {
      pointerInsideResetTimer = null;
      pointerInsideSearchArea = false;
    }, 120);
  }

  function handleWindowClick(e: MouseEvent) {
    if (!isSearchFocused) return;
    if (searchAreaEl && e.target instanceof Node && !searchAreaEl.contains(e.target)) {
      closeSearchFocus(true);
    }
  }

  function handleHistoryTouchStart(item: string) {
    if (historyTouchTimer) clearTimeout(historyTouchTimer);
    historyTouchTimer = setTimeout(() => {
      activeHistoryItem = item;
    }, 350);
  }

  function handleHistoryTouchEnd() {
    if (historyTouchTimer) {
      clearTimeout(historyTouchTimer);
      historyTouchTimer = null;
    }
  }

  onMount(() => {
    isMobileView = isMobile();
    feedStore.ensureFeedsReady();
    window.addEventListener('click', handleWindowClick);
    window.addEventListener('pointerup', handleWindowPointerUp);
    window.addEventListener('pointercancel', handleWindowPointerUp);
    if (scrollContainerEl && searchStore.scrollTop > 0) {
      requestAnimationFrame(() => {
        if (scrollContainerEl) {
          scrollContainerEl.scrollTop = searchStore.scrollTop;
        }
      });
    }
    return () => {
      if (historyTouchTimer) clearTimeout(historyTouchTimer);
      clearFocusTimers();
      window.removeEventListener('click', handleWindowClick);
      window.removeEventListener('pointerup', handleWindowPointerUp);
      window.removeEventListener('pointercancel', handleWindowPointerUp);
    };
  });

  function handleHorizontalScroll(section: 'recommended' | 'trending' | 'new' | 'old', e: Event) {
    const el = e.target as HTMLElement;
    if (!el) return;
    const threshold = 1000;
    if (el.scrollWidth - el.scrollLeft - el.clientWidth <= threshold) {
      if (section === 'recommended') feedStore.loadMoreRecommended();
      else if (section === 'trending') feedStore.loadMoreTrending();
      else if (section === 'new') feedStore.loadMoreNew();
      else if (section === 'old') feedStore.loadMoreOld();
    }
  }

  function scrollHorizontal(section: 'recommended' | 'trending' | 'new' | 'old', direction: number) {
    let el: HTMLDivElement | null = null;
    if (section === 'recommended') el = recommendedContainerEl;
    else if (section === 'trending') el = trendingContainerEl;
    else if (section === 'new') el = newContainerEl;
    else if (section === 'old') el = oldContainerEl;
    if (!el) return;
    const scrollAmount = Math.max(380, el.clientWidth * 0.7);
    el.scrollBy({ left: direction * scrollAmount, behavior: 'smooth' });

    if (direction > 0) {
      setTimeout(() => {
        if (el && el.scrollWidth - el.scrollLeft - el.clientWidth <= 1200) {
          if (section === 'recommended') feedStore.loadMoreRecommended();
          else if (section === 'trending') feedStore.loadMoreTrending();
          else if (section === 'new') feedStore.loadMoreNew();
          else if (section === 'old') feedStore.loadMoreOld();
        }
      }, 350);
    }
  }

  // Flawless Wheel Handling:
  // - Shift + Wheel: horizontal carousel scroll
  // - Trackpad horizontal swipe: native horizontal scroll
  // - Normal vertical mouse wheel: ALWAYS forwards directly to parent scrollContainerEl,
  //   guaranteeing vertical scrolling never gets trapped or stuck over horizontal lists!
  function handleHorizontalWheel(e: WheelEvent) {
    const el = e.currentTarget as HTMLElement;
    if (!el) return;

    // 1. Shift key + Wheel -> scroll carousel horizontally
    if (e.shiftKey && e.deltaY !== 0) {
      e.preventDefault();
      el.scrollLeft += e.deltaY;
      return;
    }

    // 2. Trackpad / Tilt horizontal gesture -> let carousel scroll horizontally
    if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
      return;
    }

    // 3. Normal vertical wheel -> forward directly to parent scrollContainerEl
    if (scrollContainerEl && e.deltaY !== 0) {
      e.preventDefault();
      scrollContainerEl.scrollBy({ top: e.deltaY, behavior: 'auto' });
    }
  }

  let dragStartY = 0;

  // High-performance pointer drag-to-scroll handlers (Mouse only, no interference with mobile touch)
  function handlePointerDown(e: PointerEvent) {
    if (e.pointerType !== 'mouse' || e.button !== 0) return;
    isPointerDown = true;
    activeDragEl = e.currentTarget as HTMLElement;
    dragStartX = e.clientX;
    dragStartY = e.clientY;
    dragScrollLeft = activeDragEl.scrollLeft;
    didDrag = false;
    // NOTE: Do NOT setPointerCapture on pointerdown! Setting pointer capture immediately
    // hijacks all child click events in Chromium/WebView2, breaking card clickability.
  }

  function handlePointerMove(e: PointerEvent) {
    if (!isPointerDown || !activeDragEl || e.pointerType !== 'mouse') return;
    const deltaX = e.clientX - dragStartX;
    const deltaY = e.clientY - dragStartY;

    // Only engage drag if user clearly moved horizontally > 10px
    if (!didDrag && Math.abs(deltaX) > 10 && Math.abs(deltaX) > Math.abs(deltaY)) {
      didDrag = true;
      try {
        activeDragEl.setPointerCapture(e.pointerId);
      } catch (_) {}
    }

    if (didDrag) {
      activeDragEl.scrollLeft = dragScrollLeft - deltaX;
    }
  }

  function handlePointerUp(e: PointerEvent) {
    if (e.pointerType !== 'mouse') return;
    if (activeDragEl && didDrag) {
      try {
        activeDragEl.releasePointerCapture(e.pointerId);
      } catch (_) {}
    }
    isPointerDown = false;
    activeDragEl = null;

    if (didDrag) {
      setTimeout(() => {
        didDrag = false;
      }, 60);
    } else {
      didDrag = false;
    }
  }

  function handleCardClick(song: Song, sectionTitle: string, songList?: Song[], index?: number) {
    if (didDrag) return;
    player.play(song, { type: 'search', title: sectionTitle, songs: songList ?? [song] }, index);
  }

  function handleInput(e: Event) {
    openSearchFocus();
    searchStore.onQueryInput((e.target as HTMLInputElement).value);
  }

  async function search(searchQuery?: string) {
    closeSearchFocus(true);
    await searchStore.search(searchQuery);
    if (scrollContainerEl) {
      scrollContainerEl.scrollTop = 0;
    }
  }

  async function loadMore() {
    await searchStore.loadMore();
  }

  function handleScroll(e: Event) {
    const el = e.target as HTMLElement;
    if (!el) return;
    searchStore.scrollTop = el.scrollTop;
    if (!continuationToken || isLoadingMore || isSearching) return;
    const threshold = 1000;
    if (el.scrollHeight - el.scrollTop - el.clientHeight <= threshold) {
      loadMore();
    }
  }

  function handleKeyDown(e: KeyboardEvent) {
    if (e.key === 'Enter') {
      search();
    }
  }

  function clearSearch() {
    closeSearchFocus(false);
    searchStore.clear();
  }

  function clearSearchFromButton() {
    const keepFocused =
      isSearchFocused ||
      (typeof document !== 'undefined' && document.activeElement === searchInputEl);
    searchStore.clear();
    activeHistoryItem = null;
    if (keepFocused) {
      openSearchFocus();
      searchInputEl?.focus();
    } else {
      closeSearchFocus(false);
    }
  }

  let lastHomeTrigger = navigationStore.homeTrigger;
  $effect(() => {
    const trigger = navigationStore.homeTrigger;
    if (trigger !== lastHomeTrigger) {
      lastHomeTrigger = trigger;
      closeSearchFocus(true);
      if (scrollContainerEl) {
        scrollContainerEl.scrollTo({ top: 0, behavior: 'smooth' });
      }
    }
  });

  $effect(() => {
    if (navigationStore.currentTab !== 'search' && isSearchFocused) {
      closeSearchFocus(false);
    }
  });

  $effect(() => {
    if (isSearchFocused && !hasSearched && query.trim() === '') {
      return navigationStore.register('search_focus', 8, () => {
        closeSearchFocus(true);
        return true;
      });
    }
  });

  $effect(() => {
    if (hasSearched || query.trim() !== '') {
      return navigationStore.register('search_query', 10, () => {
        if (typeof document !== 'undefined') {
          const active = document.activeElement;
          if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) {
            active.blur();
            return true;
          }
        }
        clearSearch();
        return true;
      });
    }
  });
</script>

{#snippet songCard(song: Song, sectionTitle = 'Explore', songList?: Song[], index?: number)}
  <div
    role="button"
    tabindex="0"
    use:songContextMenu={song}
    use:popItem={index ?? 0}
    onpointerenter={() => player.prefetchStream(song)}
    onclick={() => handleCardClick(song, sectionTitle, songList, index)}
    onkeydown={(e) => { if (e.key === 'Enter') handleCardClick(song, sectionTitle, songList, index); }}
    class="group flex flex-col gap-2 cursor-pointer text-left w-36 sm:w-40 md:w-44 flex-shrink-0 select-none virtual-carousel-card"
    style="touch-action: pan-x pan-y;"
  >
    <!-- Standalone Artwork Tile -->
    <div class="relative aspect-square w-full rounded-xl overflow-hidden bg-[#111114] shadow-md pointer-events-none flex-shrink-0">
      <TrackImage
        src={song.thumb}
        songId={song.id}
        alt={song.title}
        class="w-full h-full object-cover group-hover:scale-105 transition-transform duration-300 pointer-events-none"
        iconClass="w-8 h-8 text-neutral-600"
      />

      <!-- Play Overlay -->
      <div class="absolute inset-0 bg-black/40 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center pointer-events-none">
        <div class="w-10 h-10 rounded-full bg-accent text-accent-contrast flex items-center justify-center shadow-xl transform scale-90 group-hover:scale-100 transition-transform pointer-events-none">
          <svg class="w-4 h-4 fill-current ml-0.5" viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg>
        </div>
      </div>
    </div>

    <!-- Title & Details directly below tile -->
    <div class="flex flex-col min-w-0 px-0.5 pointer-events-none">
      <h3 class="text-xs sm:text-sm font-medium text-white truncate group-hover:text-accent transition-colors pointer-events-none" title={song.title}>
        {song.title}
      </h3>
      <p class="text-[11px] sm:text-xs text-neutral-400 font-normal truncate mt-0.5 pointer-events-none" title={song.artist}>
        {song.artist}
      </p>
    </div>
  </div>
{/snippet}

<div
  bind:this={scrollContainerEl}
  onscroll={handleScroll}
  class="flex-1 h-full overflow-y-auto px-3 sm:px-6 pt-2 sm:pt-3 pb-28 flex flex-col gap-5 sm:gap-6 select-none font-sans bg-black w-full smooth-scroll-container"
>
  <!-- Search Input Bar & Recommendations -->
  <div
    bind:this={searchAreaEl}
    onpointerdowncapture={() => {
      if (focusOutTimer) {
        clearTimeout(focusOutTimer);
        focusOutTimer = null;
      }
      pointerInsideSearchArea = true;
    }}
    onfocusout={handleSearchFocusOut}
    class="flex flex-col gap-3 w-full"
  >
    <div class="relative w-full h-10">
      <div class="absolute inset-y-0 left-0 pl-3.5 flex items-center pointer-events-none text-neutral-500">
        <svg class="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
          <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
        </svg>
      </div>

      <input
        bind:this={searchInputEl}
        type="text"
        placeholder="Search track, artist, album..."
        value={query}
        onfocus={openSearchFocus}
        onclick={openSearchFocus}
        oninput={handleInput}
        onkeydown={handleKeyDown}
        class="w-full h-10 bg-[#0e0e11] text-white pl-10 pr-10 rounded-xl border-none outline-none focus:outline-none focus:ring-0 focus:border-none focus-visible:outline-none text-xs sm:text-sm font-normal transition-colors placeholder:text-neutral-500 font-sans shadow-none"
      />

      {#if query}
        <button
          type="button"
          onmousedown={(e) => { if (isSearchFocused) e.preventDefault(); }}
          onclick={clearSearchFromButton}
          class="absolute inset-y-0 right-0 pr-3.5 flex items-center text-neutral-500 hover:text-white transition-colors cursor-pointer"
          title="Clear search"
          aria-label="Clear search"
        >
          <svg class="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12" />
          </svg>
        </button>
      {/if}
    </div>

    <!-- Recent Search History Pills (Only shown while search bar is selected / typing) -->
    {#if showSearchHistory && feedStore.recentSearches.length > 0}
      <div class="flex flex-wrap gap-1.5 items-center pt-0.5 anim-history-in">
        {#each feedStore.recentSearches.slice(0, 10) as item}
          <!-- svelte-ignore a11y_no_static_element_interactions -->
          <div
            class="relative inline-flex items-center rounded-lg bg-[#0e0e11] hover:bg-[#16161c] text-xs text-neutral-300 hover:text-white transition-colors group select-none"
            ontouchstart={() => handleHistoryTouchStart(item)}
            ontouchend={handleHistoryTouchEnd}
            ontouchcancel={handleHistoryTouchEnd}
          >
            <button
              type="button"
              onclick={() => search(item)}
              class="px-2.5 py-1 text-xs text-neutral-300 group-hover:text-white border-none bg-transparent font-normal cursor-pointer"
            >
              {item}
            </button>
            <button
              type="button"
              onmousedown={(e) => e.preventDefault()}
              onclick={(e) => {
                e.stopPropagation();
                openSearchFocus();
                feedStore.removeSearch(item);
                if (activeHistoryItem === item) activeHistoryItem = null;
                navigationStore.showToastNotification('Removed', 1100, 'neutral');
              }}
              class="absolute right-0.5 top-1/2 -translate-y-1/2 w-4 h-4 rounded-full bg-neutral-900/90 hover:bg-neutral-800 text-neutral-400 hover:text-white flex items-center justify-center transition-all duration-150 cursor-pointer border border-white/10 shadow-sm text-[9px] z-10 active:scale-90 {activeHistoryItem === item ? 'opacity-100 pointer-events-auto' : 'opacity-0 pointer-events-none group-hover:opacity-100 group-hover:pointer-events-auto group-focus-within:opacity-100 group-focus-within:pointer-events-auto'}"
              title={`Remove ${item} from history`}
              aria-label={`Remove ${item}`}
            >
              ✕
            </button>
          </div>
        {/each}
        <button
          type="button"
          onmousedown={(e) => e.preventDefault()}
          onclick={() => {
            openSearchFocus();
            activeHistoryItem = null;
            feedStore.clearRecentSearches();
            navigationStore.showToastNotification('History cleared', 1200, 'neutral');
          }}
          class="px-2 py-1 text-[11px] text-neutral-500 hover:text-neutral-300 bg-transparent border-none cursor-pointer transition-colors"
          title="Clear all recent searches"
        >
          Clear
        </button>
      </div>
    {:else if showSearchHistory && !hasSearched && !query.trim() && feedStore.recommendedSearches.length > 0}
      <!-- Dynamic Recommended Searches (Shown when selecting search with empty history) -->
      <div class="flex flex-wrap gap-2 items-center pt-0.5 anim-history-in">
        {#each feedStore.recommendedSearches as tag}
          <button
            type="button"
            onclick={() => search(tag)}
            class="px-3 py-1.5 rounded-lg bg-[#0e0e11] hover:bg-[#16161c] text-xs text-neutral-300 hover:text-white border-none transition-all duration-200 font-normal cursor-pointer hover:scale-[1.02] active:scale-[0.98]"
          >
            {tag}
          </button>
        {/each}
      </div>
    {/if}
  </div>

  <!-- Main View Area -->
  {#if isSearching}
    <div class="flex items-center justify-center py-24">
      <div class="w-6 h-6 border-2 border-white border-t-transparent rounded-full animate-spin"></div>
    </div>
  {:else if hasSearched && results.length > 0}
    <!-- Active Search Results -->
    <div class="flex flex-col gap-1 w-full pt-1">
      {#if !isMobileView}
        <!-- Desktop Grid Column Header -->
        <div class="grid grid-cols-[32px_minmax(180px,1.6fr)_80px_minmax(140px,1.2fr)_64px_36px] items-center gap-4 px-3 pb-2 text-xs text-neutral-500 font-mono w-full select-none">
          <span class="text-center">#</span>
          <span class="font-sans text-left">Track</span>
          <span class="text-right">Size</span>
          <span class="text-left">Artist</span>
          <span class="text-right">Time</span>
          <span></span>
        </div>
      {/if}

      <!-- Result Rows -->
      {#each results as song, i (song.id ?? i)}
        {#if isMobileView}
          <!-- Android Mobile Track Row: Pure Track (Art + Title/Artist) + Time (Duration / Equalizer) -->
          <div
            role="button"
            tabindex="0"
            use:songContextMenu={song}
            use:popItem={i}
            onpointerenter={() => player.prefetchStream(song)}
            onclick={() => player.play(song, { type: 'search', title: query ? `Search: "${query}"` : 'Search Results', songs: results }, i)}
            onkeydown={(e) => { if (e.key === 'Enter') player.play(song, { type: 'search', title: query ? `Search: "${query}"` : 'Search Results', songs: results }, i); }}
            class="flex items-center justify-between gap-3 px-2.5 py-2.5 rounded-xl transition-colors cursor-pointer w-full group active:bg-white/[0.08] {player.currentSong?.id === song.id ? 'bg-accent/15' : ''}"
          >
            <!-- Track: Thumbnail + Title & Artist -->
            <div class="flex items-center gap-3 min-w-0 flex-1">
              <div class="w-12 h-12 rounded-lg bg-[#111114] overflow-hidden flex-shrink-0 relative">
                <TrackImage src={song.thumb} songId={song.id} alt={song.title} class="w-full h-full object-cover" iconClass="w-5 h-5 text-neutral-500" />
              </div>
              <div class="flex flex-col min-w-0 flex-1">
                <h3 class="text-sm font-medium truncate {player.currentSong?.id === song.id ? 'text-accent' : 'text-neutral-100'}">
                  {song.title}
                </h3>
                <p class="text-xs text-neutral-400 font-normal truncate mt-0.5">
                  {song.artist}
                </p>
              </div>
            </div>

            <!-- Time or Active Equalizer -->
            <div class="flex items-center justify-end flex-shrink-0 pl-2">
              {#if player.currentSong?.id === song.id && player.isPlaying}
                <PlayingEqualizer isPlaying={player.isPlaying} />
              {:else}
                <span class="text-xs text-neutral-500 font-mono">
                  {song.duration}
                </span>
              {/if}
            </div>
          </div>
        {:else}
          <!-- Desktop Grid Row (Unchanged) -->
          <div
            role="button"
            tabindex="0"
            use:songContextMenu={song}
            use:popItem={i}
            onpointerenter={() => player.prefetchStream(song)}
            onclick={() => player.play(song, { type: 'search', title: query ? `Search: "${query}"` : 'Search Results', songs: results }, i)}
            onkeydown={(e) => { if (e.key === 'Enter') player.play(song, { type: 'search', title: query ? `Search: "${query}"` : 'Search Results', songs: results }, i); }}
            class="grid grid-cols-[32px_minmax(180px,1.6fr)_80px_minmax(140px,1.2fr)_64px_36px] items-center gap-4 px-3 py-2 rounded-xl hover:bg-white/[0.04] cursor-pointer transition-colors w-full group virtual-scroll-item {player.currentSong?.id === song.id ? 'bg-accent/10' : ''}"
          >
            <!-- 1. Index or Pulse Equalizer -->
            <div class="text-xs text-neutral-500 group-hover:text-white font-mono flex items-center justify-center">
              {#if player.currentSong?.id === song.id && player.isPlaying}
                <PlayingEqualizer isPlaying={player.isPlaying} />
              {:else}
                <span class="group-hover:hidden">{i + 1}</span>
                <svg class="w-3.5 h-3.5 hidden group-hover:block fill-current" viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg>
              {/if}
            </div>

            <!-- 2. Track: Thumbnail + Title -->
            <div class="flex items-center gap-3 min-w-0">
              <div class="w-10 h-10 aspect-square rounded-lg bg-[#111114] overflow-hidden flex-shrink-0">
                <TrackImage src={song.thumb} songId={song.id} alt={song.title} class="w-full h-full object-cover" iconClass="w-4 h-4 text-neutral-500" />
              </div>
              <div class="flex flex-col min-w-0 flex-1">
                <div class="flex items-center gap-1.5">
                  <h3 class="text-xs sm:text-sm font-medium truncate {player.currentSong?.id === song.id ? 'text-accent' : 'text-neutral-200 group-hover:text-white'}">
                    {song.title}
                  </h3>
                </div>
                <p class="text-xs text-neutral-400 font-normal truncate mt-0.5 md:hidden">
                  {song.artist}
                </p>
              </div>
            </div>

            <!-- 3. Size -->
            <div class="text-right text-xs text-neutral-400 font-mono">
              {formatSongSize(savedStore.getSize(song.id), song.duration)}
            </div>

            <!-- 4. Artist -->
            <div class="text-xs text-neutral-400 font-normal truncate text-left" title={song.artist}>
              {song.artist}
            </div>

            <!-- 5. Duration -->
            <div class="text-right text-xs text-neutral-400 font-mono">
              {song.duration}
            </div>

            <!-- 6. Spacer -->
            <div class="flex items-center justify-end"></div>
          </div>
        {/if}
      {/each}

      <!-- Infinite Scroll Loading Spinner -->
      {#if isLoadingMore}
        <div class="py-6 flex items-center justify-center w-full">
          <div class="w-5 h-5 border-2 border-white/20 border-t-accent rounded-full animate-spin"></div>
        </div>
      {/if}
    </div>
  {:else if hasSearched}
    <!-- No Results -->
    <div class="py-24 text-center flex flex-col items-center gap-2">
      <p class="text-xs text-neutral-500 font-mono">NO RESULTS FOUND</p>
      <button
        onclick={clearSearch}
        class="text-xs text-neutral-400 hover:text-white underline underline-offset-4 cursor-pointer"
      >
        Clear and return to Home
      </button>
    </div>
  {:else}
    <!-- 4 Horizontally Scrolling Infinite Sections (Pitch black, container-free, smooth navigation) -->
    <div class="flex flex-col gap-8 w-full pt-1">
      <!-- 1. Recommended for You -->
      <div class="flex flex-col gap-3.5 w-full">
        <div class="flex items-center justify-between">
          <h2 class="text-sm sm:text-base font-semibold text-white tracking-tight">Recommended for You</h2>
          <div class="flex items-center gap-1.5">
            <button
              type="button"
              onclick={async () => {
                if (typeof navigator !== 'undefined' && !navigator.onLine) {
                  navigationStore.showToastNotification('Offline', 1400, 'error');
                  return;
                }
                navigationStore.showToastNotification('Refreshing feed', 1200, 'neutral');
                await feedStore.refreshAllFeeds(true);
                navigationStore.showToastNotification('Feed updated', 1300, 'accent');
              }}
              disabled={feedStore.isRefreshing}
              class="w-7 h-7 rounded-full bg-[#111114] hover:bg-[#1c1c22] text-neutral-400 hover:text-white flex items-center justify-center transition-colors cursor-pointer border-none disabled:opacity-50"
              title="Refresh feed"
              aria-label="Refresh feed"
            >
              <svg class="w-3.5 h-3.5 {feedStore.isRefreshing ? 'animate-spin' : ''}" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2.2">
                <path stroke-linecap="round" stroke-linejoin="round" d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
              </svg>
            </button>
            <button
              onclick={() => scrollHorizontal('recommended', -1)}
              class="w-7 h-7 rounded-full bg-[#111114] hover:bg-[#1c1c22] text-neutral-400 hover:text-white flex items-center justify-center transition-colors cursor-pointer border-none"
              title="Scroll left"
              aria-label="Scroll left"
            >
              <svg class="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2.5">
                <path stroke-linecap="round" stroke-linejoin="round" d="M15 19l-7-7 7-7" />
              </svg>
            </button>
            <button
              onclick={() => scrollHorizontal('recommended', 1)}
              class="w-7 h-7 rounded-full bg-[#111114] hover:bg-[#1c1c22] text-neutral-400 hover:text-white flex items-center justify-center transition-colors cursor-pointer border-none"
              title="Scroll right"
              aria-label="Scroll right"
            >
              <svg class="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2.5">
                <path stroke-linecap="round" stroke-linejoin="round" d="M9 5l7 7-7 7" />
              </svg>
            </button>
          </div>
        </div>

        {#if feedStore.isRecommendedLoading && feedStore.recommendedSongs.length === 0}
          <div class="flex gap-4 overflow-hidden pb-3">
            {#each Array(6) as _}
              <div class="flex flex-col gap-2 w-36 sm:w-40 md:w-44 flex-shrink-0 animate-pulse">
                <div class="aspect-square bg-[#111114] rounded-xl"></div>
                <div class="h-3.5 bg-[#111114] rounded w-3/4 mt-2"></div>
                <div class="h-2.5 bg-[#111114] rounded w-1/2 mt-1"></div>
              </div>
            {/each}
          </div>
        {:else}
          <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
          <div
            bind:this={recommendedContainerEl}
            role="region"
            aria-label="Recommended songs carousel"
            onscroll={(e) => handleHorizontalScroll('recommended', e)}
            onwheel={handleHorizontalWheel}
            onpointerdown={handlePointerDown}
            onpointermove={handlePointerMove}
            onpointerup={handlePointerUp}
            onpointercancel={handlePointerUp}
            class="horizontal-carousel flex gap-4 pb-3 pt-1 select-none cursor-grab active:cursor-grabbing"
          >
            {#each feedStore.recommendedSongs as song, i}
              {@render songCard(song, 'Recommended for You', feedStore.recommendedSongs, i)}
            {/each}
            {#if feedStore.isLoadingMoreRecommended}
              <div class="w-20 flex-shrink-0 flex items-center justify-center">
                <div class="w-5 h-5 border-2 border-white/20 border-t-accent rounded-full animate-spin"></div>
              </div>
            {/if}
          </div>
        {/if}
      </div>

      <!-- 2. Trending -->
      <div class="flex flex-col gap-3.5 w-full">
        <div class="flex items-center justify-between">
          <h2 class="text-sm sm:text-base font-semibold text-white tracking-tight">Trending</h2>
          <div class="flex items-center gap-1.5">
            <button
              onclick={() => scrollHorizontal('trending', -1)}
              class="w-7 h-7 rounded-full bg-[#111114] hover:bg-[#1c1c22] text-neutral-400 hover:text-white flex items-center justify-center transition-colors cursor-pointer border-none"
              title="Scroll left"
              aria-label="Scroll left"
            >
              <svg class="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2.5">
                <path stroke-linecap="round" stroke-linejoin="round" d="M15 19l-7-7 7-7" />
              </svg>
            </button>
            <button
              onclick={() => scrollHorizontal('trending', 1)}
              class="w-7 h-7 rounded-full bg-[#111114] hover:bg-[#1c1c22] text-neutral-400 hover:text-white flex items-center justify-center transition-colors cursor-pointer border-none"
              title="Scroll right"
              aria-label="Scroll right"
            >
              <svg class="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2.5">
                <path stroke-linecap="round" stroke-linejoin="round" d="M9 5l7 7-7 7" />
              </svg>
            </button>
          </div>
        </div>

        {#if feedStore.isTrendingLoading && feedStore.trendingSongs.length === 0}
          <div class="flex gap-4 overflow-hidden pb-3">
            {#each Array(6) as _}
              <div class="flex flex-col gap-2 w-36 sm:w-40 md:w-44 flex-shrink-0 animate-pulse">
                <div class="aspect-square bg-[#111114] rounded-xl"></div>
                <div class="h-3.5 bg-[#111114] rounded w-3/4 mt-2"></div>
                <div class="h-2.5 bg-[#111114] rounded w-1/2 mt-1"></div>
              </div>
            {/each}
          </div>
        {:else}
          <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
          <div
            bind:this={trendingContainerEl}
            role="region"
            aria-label="Trending songs carousel"
            onscroll={(e) => handleHorizontalScroll('trending', e)}
            onwheel={handleHorizontalWheel}
            onpointerdown={handlePointerDown}
            onpointermove={handlePointerMove}
            onpointerup={handlePointerUp}
            onpointercancel={handlePointerUp}
            class="horizontal-carousel flex gap-4 pb-3 pt-1 select-none cursor-grab active:cursor-grabbing"
          >
            {#each feedStore.trendingSongs as song, i}
              {@render songCard(song, 'Trending', feedStore.trendingSongs, i)}
            {/each}
            {#if feedStore.isLoadingMoreTrending}
              <div class="w-20 flex-shrink-0 flex items-center justify-center">
                <div class="w-5 h-5 border-2 border-white/20 border-t-accent rounded-full animate-spin"></div>
              </div>
            {/if}
          </div>
        {/if}
      </div>

      <!-- 3. New to You -->
      <div class="flex flex-col gap-3.5 w-full">
        <div class="flex items-center justify-between">
          <h2 class="text-sm sm:text-base font-semibold text-white tracking-tight">New to You</h2>
          <div class="flex items-center gap-1.5">
            <button
              onclick={() => scrollHorizontal('new', -1)}
              class="w-7 h-7 rounded-full bg-[#111114] hover:bg-[#1c1c22] text-neutral-400 hover:text-white flex items-center justify-center transition-colors cursor-pointer border-none"
              title="Scroll left"
              aria-label="Scroll left"
            >
              <svg class="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2.5">
                <path stroke-linecap="round" stroke-linejoin="round" d="M15 19l-7-7 7-7" />
              </svg>
            </button>
            <button
              onclick={() => scrollHorizontal('new', 1)}
              class="w-7 h-7 rounded-full bg-[#111114] hover:bg-[#1c1c22] text-neutral-400 hover:text-white flex items-center justify-center transition-colors cursor-pointer border-none"
              title="Scroll right"
              aria-label="Scroll right"
            >
              <svg class="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2.5">
                <path stroke-linecap="round" stroke-linejoin="round" d="M9 5l7 7-7 7" />
              </svg>
            </button>
          </div>
        </div>

        {#if feedStore.isNewLoading && feedStore.newSongs.length === 0}
          <div class="flex gap-4 overflow-hidden pb-3">
            {#each Array(6) as _}
              <div class="flex flex-col gap-2 w-36 sm:w-40 md:w-44 flex-shrink-0 animate-pulse">
                <div class="aspect-square bg-[#111114] rounded-xl"></div>
                <div class="h-3.5 bg-[#111114] rounded w-3/4 mt-2"></div>
                <div class="h-2.5 bg-[#111114] rounded w-1/2 mt-1"></div>
              </div>
            {/each}
          </div>
        {:else}
          <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
          <div
            bind:this={newContainerEl}
            role="region"
            aria-label="New to you songs carousel"
            onscroll={(e) => handleHorizontalScroll('new', e)}
            onwheel={handleHorizontalWheel}
            onpointerdown={handlePointerDown}
            onpointermove={handlePointerMove}
            onpointerup={handlePointerUp}
            onpointercancel={handlePointerUp}
            class="horizontal-carousel flex gap-4 pb-3 pt-1 select-none cursor-grab active:cursor-grabbing"
          >
            {#each feedStore.newSongs as song, i}
              {@render songCard(song, 'New to You', feedStore.newSongs, i)}
            {/each}
            {#if feedStore.isLoadingMoreNew}
              <div class="w-20 flex-shrink-0 flex items-center justify-center">
                <div class="w-5 h-5 border-2 border-white/20 border-t-accent rounded-full animate-spin"></div>
              </div>
            {/if}
          </div>
        {/if}
      </div>

      <!-- 4. Your Old Ones -->
      <div class="flex flex-col gap-3.5 w-full">
        <div class="flex items-center justify-between">
          <h2 class="text-sm sm:text-base font-semibold text-white tracking-tight">Your Old Ones</h2>
          <div class="flex items-center gap-1.5">
            <button
              onclick={() => scrollHorizontal('old', -1)}
              class="w-7 h-7 rounded-full bg-[#111114] hover:bg-[#1c1c22] text-neutral-400 hover:text-white flex items-center justify-center transition-colors cursor-pointer border-none"
              title="Scroll left"
              aria-label="Scroll left"
            >
              <svg class="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2.5">
                <path stroke-linecap="round" stroke-linejoin="round" d="M15 19l-7-7 7-7" />
              </svg>
            </button>
            <button
              onclick={() => scrollHorizontal('old', 1)}
              class="w-7 h-7 rounded-full bg-[#111114] hover:bg-[#1c1c22] text-neutral-400 hover:text-white flex items-center justify-center transition-colors cursor-pointer border-none"
              title="Scroll right"
              aria-label="Scroll right"
            >
              <svg class="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2.5">
                <path stroke-linecap="round" stroke-linejoin="round" d="M9 5l7 7-7 7" />
              </svg>
            </button>
          </div>
        </div>

        {#if feedStore.isOldLoading && feedStore.oldSongs.length === 0}
          <div class="flex gap-4 overflow-hidden pb-3">
            {#each Array(6) as _}
              <div class="flex flex-col gap-2 w-36 sm:w-40 md:w-44 flex-shrink-0 animate-pulse">
                <div class="aspect-square bg-[#111114] rounded-xl"></div>
                <div class="h-3.5 bg-[#111114] rounded w-3/4 mt-2"></div>
                <div class="h-2.5 bg-[#111114] rounded w-1/2 mt-1"></div>
              </div>
            {/each}
          </div>
        {:else}
          <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
          <div
            bind:this={oldContainerEl}
            role="region"
            aria-label="Your old ones songs carousel"
            onscroll={(e) => handleHorizontalScroll('old', e)}
            onwheel={handleHorizontalWheel}
            onpointerdown={handlePointerDown}
            onpointermove={handlePointerMove}
            onpointerup={handlePointerUp}
            onpointercancel={handlePointerUp}
            class="horizontal-carousel flex gap-4 pb-3 pt-1 select-none cursor-grab active:cursor-grabbing"
          >
            {#each feedStore.oldSongs as song, i}
              {@render songCard(song, 'Your Old Ones', feedStore.oldSongs, i)}
            {/each}
            {#if feedStore.isLoadingMoreOld}
              <div class="w-20 flex-shrink-0 flex items-center justify-center">
                <div class="w-5 h-5 border-2 border-white/20 border-t-accent rounded-full animate-spin"></div>
              </div>
            {/if}
          </div>
        {/if}
      </div>
    </div>
  {/if}
</div>

<style>
  @keyframes historyReveal {
    from {
      opacity: 0;
      transform: translateY(-4px);
    }
    to {
      opacity: 1;
      transform: translateY(0);
    }
  }
  .anim-history-in {
    animation: historyReveal 0.14s cubic-bezier(0.16, 1, 0.3, 1) forwards;
  }
</style>
