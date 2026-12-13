<script lang="ts">
  import { onMount } from 'svelte';
  import { invoke } from '@tauri-apps/api/core';
  import { isMobile } from '../platform';
  import { player } from '../player.svelte';
  import { savedStore } from '../savedStore.svelte';
  import { feedStore } from '../feedStore.svelte';
  import { searchStore } from '../searchStore.svelte';
  import { likedStore } from '../likedStore.svelte';
  import { playlistStore } from '../playlistStore.svelte';
  import { artistStore } from '../artistStore.svelte';
  import { socialStore } from '../socialStore.svelte';
  import { jamStore } from '../jamStore.svelte';
  import { settings } from '../settings.svelte';
  import { cleanArtistName, formatSongSize, splitHighlightParts } from '../utils';
  import { navigationStore } from '../navigationStore.svelte';
  import { songContextMenu } from '../songContextMenuStore.svelte';
  import { popItem } from '../popAction';
  import TrackImage from './TrackImage.svelte';
  import PlayingEqualizer from './PlayingEqualizer.svelte';
  import GhostSkeletons from './GhostSkeletons.svelte';
  import type { ArtistPreview, FriendItem, RichSearchScope, Song } from '../types';

  const SEARCH_SCOPES: { id: RichSearchScope; label: string }[] = [
    { id: 'all', label: 'All' },
    { id: 'songs', label: 'Songs' },
    { id: 'artists', label: 'Artists' },
    { id: 'albums', label: 'Albums' },
    { id: 'playlists', label: 'Playlists' }
  ];

  let query = $derived(searchStore.query);
  let scope = $derived(searchStore.scope);
  let topResult = $derived(searchStore.topResult);
  let results = $derived(searchStore.results);
  let artistResults = $derived(searchStore.artists);
  let albumResults = $derived(searchStore.albums);
  let playlistResults = $derived(searchStore.playlists);
  let hasAnySearchResults = $derived(
    results.length > 0 ||
      artistResults.length > 0 ||
      albumResults.length > 0 ||
      playlistResults.length > 0 ||
      !!topResult
  );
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
  let useExpMobile = $derived(isMobileView && settings.experimentalUi);
  let showExpSearchPanel = $derived(
    useExpMobile && !hasSearched && (searchStore.mobileSearchOpen || query.trim().length > 0)
  );
  let surpriseSeed = $state<number>(Math.floor(Math.random() * 997));

  // Subtle pull-to-refresh state on mobile Experimental Home view
  let pullStartY = 0;
  let pullDistance = $state<number>(0);
  let isPulling = $state<boolean>(false);

  function handlePullTouchStart(e: TouchEvent) {
    if (!useExpMobile || hasSearched || searchStore.mobileSearchOpen) return;
    if (!scrollContainerEl || scrollContainerEl.scrollTop > 2) return;
    pullStartY = e.touches[0]?.clientY ?? 0;
    isPulling = true;
    pullDistance = 0;
  }

  function handlePullTouchMove(e: TouchEvent) {
    if (!isPulling || !scrollContainerEl) return;
    if (scrollContainerEl.scrollTop > 2) {
      isPulling = false;
      pullDistance = 0;
      return;
    }
    const curY = e.touches[0]?.clientY ?? 0;
    const dy = curY - pullStartY;
    if (dy > 8) {
      pullDistance = Math.min(88, Math.round(dy * 0.45));
    } else {
      pullDistance = 0;
    }
  }

  function handlePullTouchEnd() {
    if (!isPulling) return;
    const triggered = pullDistance >= 64;
    isPulling = false;
    pullDistance = 0;
    if (triggered) {
      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        navigationStore.showToastNotification('Offline', 1400, 'error');
        return;
      }
      surpriseSeed = (surpriseSeed + 3) % 997;
      navigationStore.showToastNotification('Refreshing...', 1100, 'neutral');
      void feedStore.refreshAllFeeds(true).then(() => {
        navigationStore.showToastNotification('Feed updated', 1200, 'accent');
      });
    }
  }

  type QuickCard = {
    id: string;
    title: string;
    subtitle: string;
    kind: 'liked' | 'playlist' | 'curated' | 'jam';
    thumb: string;
    isLive?: boolean;
    friend?: FriendItem;
    onPrefetch?: () => void;
    onClick: () => void;
  };

  let quickAccessCards = $derived.by<QuickCard[]>(() => {
    if (!useExpMobile) return [];
    const cards: QuickCard[] = [];

    // 1. Liked Songs Card
    cards.push({
      id: 'quick_liked',
      title: 'Liked Songs',
      subtitle: `${likedStore.songs.length} tracks`,
      kind: 'liked',
      thumb: likedStore.songs[0]?.thumb || '',
      onClick: () => {
        playlistStore.selectSystem('liked');
        navigationStore.recordTab('playlists');
      }
    });

    // 2. Friend Jam / Live Listening Suggestion Card
    const liveJamFriend = socialStore.friends.find(
      (f) => f.presence.online && !f.presence.ghostMode && f.presence.jamCode
    );
    const liveListeningFriend =
      liveJamFriend ||
      socialStore.friends.find((f) => f.presence.online && !f.presence.ghostMode && f.presence.song);
    const anyFriend = liveListeningFriend || socialStore.friends[0] || null;

    if (liveJamFriend) {
      cards.push({
        id: `quick_jam_${liveJamFriend.sub}`,
        title: `${liveJamFriend.displayName}'s Jam`,
        subtitle: liveJamFriend.presence.song?.title
          ? `Listening: ${liveJamFriend.presence.song.title}`
          : `Room #${liveJamFriend.presence.jamCode}`,
        kind: 'jam',
        thumb: liveJamFriend.picture,
        isLive: true,
        friend: liveJamFriend,
        onPrefetch: () => navigationStore.prefetchFriend(liveJamFriend.sub),
        onClick: () => {
          if (jamStore.status !== 'connected') {
            void socialStore.requestJoinFriend(liveJamFriend);
            navigationStore.recordTab('jam');
          } else {
            navigationStore.openFriend(liveJamFriend);
          }
        }
      });
    } else if (anyFriend) {
      const hasSong = anyFriend.presence.online && !anyFriend.presence.ghostMode && anyFriend.presence.song;
      cards.push({
        id: `quick_friend_${anyFriend.sub}`,
        title: anyFriend.displayName,
        subtitle: hasSong ? `${anyFriend.presence.song!.title}` : 'Friend profile',
        kind: 'jam',
        thumb: anyFriend.picture,
        isLive: Boolean(anyFriend.presence.online && !anyFriend.presence.ghostMode),
        friend: anyFriend,
        onPrefetch: () => navigationStore.prefetchFriend(anyFriend.sub),
        onClick: () => navigationStore.openFriend(anyFriend)
      });
    } else {
      cards.push({
        id: 'quick_jam_cta',
        title: 'Start a Jam',
        subtitle: 'Listen with friends',
        kind: 'jam',
        thumb: '',
        onClick: () => navigationStore.recordTab('jam')
      });
    }

    // 3. Top User Playlist (if available)
    const sortedUserPls = [...playlistStore.userPlaylists].sort((a, b) => {
      if ((b.songs.length > 0) !== (a.songs.length > 0)) return b.songs.length - a.songs.length;
      return (b.updated_at || b.created_at) - (a.updated_at || a.created_at);
    });
    const usedBrowseIds = new Set<string>();
    for (const upl of sortedUserPls.slice(0, 2)) {
      if (cards.length >= 4) break;
      if (upl.browse_id) usedBrowseIds.add(upl.browse_id);
      cards.push({
        id: `quick_pl_${upl.id}`,
        title: upl.name,
        subtitle: `${upl.songs.length} songs`,
        kind: 'playlist',
        thumb: upl.cover_thumb || upl.songs[0]?.thumb || '',
        onClick: () => {
          playlistStore.selectPlaylist(upl.id);
          navigationStore.recordTab('playlists');
        }
      });
    }

    // 4. Popular & Random Curated Playlists to fill cleanly up to 6 (always balanced 2, 4, or 6)
    const pool = feedStore.popularPlaylists.filter((p) => p.browse_id && !usedBrowseIds.has(p.browse_id));
    if (pool.length > 0) {
      // Pick 1–2 top popular playlists first
      for (const ppl of pool.slice(0, 2)) {
        if (cards.length >= 5) break;
        usedBrowseIds.add(ppl.browse_id);
        cards.push({
          id: `quick_cur_${ppl.browse_id}`,
          title: ppl.title,
          subtitle: ppl.subtitle || 'Popular mix',
          kind: 'curated',
          thumb: ppl.thumb,
          onPrefetch: () => navigationStore.prefetchPlaylist(ppl.browse_id),
          onClick: () =>
            navigationStore.openCuratedPlaylist(ppl.browse_id, {
              title: ppl.title,
              thumb: ppl.thumb
            })
        });
      }

      // Pick random surprise mixes from remainder of pool
      const remaining = pool.filter((p) => !usedBrowseIds.has(p.browse_id));
      let offset = surpriseSeed;
      while (cards.length < 6 && remaining.length > 0) {
        const pickIdx = offset % remaining.length;
        const picked = remaining.splice(pickIdx, 1)[0];
        offset += 5;
        cards.push({
          id: `quick_rnd_${picked.browse_id}`,
          title: picked.title,
          subtitle: picked.subtitle || 'Random pick',
          kind: 'curated',
          thumb: picked.thumb,
          onPrefetch: () => navigationStore.prefetchPlaylist(picked.browse_id),
          onClick: () =>
            navigationStore.openCuratedPlaylist(picked.browse_id, {
              title: picked.title,
              thumb: picked.thumb
            })
        });
      }
    }

    // Fill with saved album if playlist pool isn't ready yet so cards always look complete
    for (const alb of playlistStore.savedAlbums) {
      if (cards.length >= 6) break;
      const bid = alb.browse_id || alb.id;
      cards.push({
        id: `quick_alb_${bid}`,
        title: alb.name,
        subtitle: alb.artist || 'Saved Album',
        kind: 'curated',
        thumb: alb.cover_thumb || alb.songs[0]?.thumb || '',
        onPrefetch: () => {
          if (alb.browse_id) navigationStore.prefetchAlbum(alb.browse_id);
        },
        onClick: () =>
          navigationStore.openAlbum(alb.browse_id || alb.id, {
            title: alb.name,
            artist: alb.artist || undefined,
            thumb: alb.cover_thumb || undefined,
            fallbackPlaylist: alb
          })
      });
    }

    const capped = cards.slice(0, 6);
    if (capped.length > 2 && capped.length % 2 !== 0) {
      return capped.slice(0, capped.length - 1);
    }
    return capped;
  });

  let artistsToFollow = $derived.by<ArtistPreview[]>(() => {
    const pinnedSet = new Set(artistStore.pinnedArtists.map((p) => p.browse_id));
    const unpinned: ArtistPreview[] = [];
    const alreadyPinned: ArtistPreview[] = [];
    for (const art of feedStore.suggestedArtists) {
      if (pinnedSet.has(art.browse_id)) {
        alreadyPinned.push(art);
      } else {
        unpinned.push(art);
      }
    }
    return [...unpinned, ...alreadyPinned];
  });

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

  function handleHorizontalScroll(section: 'recommended' | 'trending' | 'new' | 'old' | 'artists', e: Event) {
    const el = e.target as HTMLElement;
    if (!el) return;
    const threshold = 1000;
    if (el.scrollWidth - el.scrollLeft - el.clientWidth <= threshold) {
      if (section === 'recommended') feedStore.loadMoreRecommended();
      else if (section === 'trending') feedStore.loadMoreTrending();
      else if (section === 'new') feedStore.loadMoreNew();
      else if (section === 'old') feedStore.loadMoreOld();
      else if (section === 'artists') feedStore.loadMoreSuggestedArtists();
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
    searchStore.mobileSearchOpen = false;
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
    if (!searchStore.activeContinuation || isLoadingMore || isSearching) return;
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
    searchStore.closeMobileSearch();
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
    if ((isSearchFocused || (useExpMobile && searchStore.mobileSearchOpen)) && !hasSearched && query.trim() === '') {
      return navigationStore.register('search_focus', 8, () => {
        closeSearchFocus(true);
        searchStore.closeMobileSearch();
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

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
  bind:this={scrollContainerEl}
  onscroll={handleScroll}
  ontouchstart={handlePullTouchStart}
  ontouchmove={handlePullTouchMove}
  ontouchend={handlePullTouchEnd}
  ontouchcancel={handlePullTouchEnd}
  class="flex-1 h-full overflow-y-auto px-3 sm:px-6 pt-2 sm:pt-3 pb-28 flex flex-col gap-5 sm:gap-6 select-none font-sans bg-black w-full smooth-scroll-container"
>
  {#if useExpMobile && (pullDistance > 8 || feedStore.isRefreshing)}
    <div
      class="flex items-center justify-center gap-2 text-[11px] font-medium text-neutral-400 transition-all overflow-hidden flex-shrink-0"
      style="height: {feedStore.isRefreshing ? 28 : Math.min(34, pullDistance * 0.45)}px;"
    >
      <div class="w-3.5 h-3.5 rounded-full border-2 border-white/20 border-t-accent {feedStore.isRefreshing || pullDistance >= 64 ? 'animate-spin' : ''}"></div>
      <span>{feedStore.isRefreshing ? 'Refreshing feed...' : pullDistance >= 64 ? 'Release to refresh' : 'Pull to refresh'}</span>
    </div>
  {/if}

  {#if useExpMobile}
    <!-- Mobile Experimental UI: Search input lives in TopBar; show clean vertical search history & suggestions panel when active -->
    {#if showExpSearchPanel}
      <div class="flex flex-col gap-3 w-full anim-history-in pt-0.5">
        {#if query.trim().length > 0}
          <!-- Matching History + Live Highlighting Suggestions List -->
          <div class="flex flex-col w-full">
            {#each searchStore.suggestions as tag, idx (tag)}
              {@const isRecent = feedStore.recentSearches.some((s) => s.toLowerCase() === tag.toLowerCase())}
              <div class="flex items-center justify-between gap-2 px-1.5 py-2.5 rounded-xl hover:bg-white/[0.04] active:bg-white/[0.08] transition-colors border-b border-white/[0.04]">
                <button
                  type="button"
                  onmousedown={(e) => e.preventDefault()}
                  onclick={() => search(tag)}
                  class="flex items-center gap-3 min-w-0 flex-1 text-left cursor-pointer bg-transparent border-none"
                >
                  {#if isRecent}
                    <svg class="w-4 h-4 text-neutral-500 flex-shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.9">
                      <path stroke-linecap="round" stroke-linejoin="round" d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" />
                    </svg>
                  {:else}
                    <svg class="w-4 h-4 {idx === 0 ? 'text-accent' : 'text-neutral-500'} flex-shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2">
                      <path stroke-linecap="round" stroke-linejoin="round" d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
                    </svg>
                  {/if}
                  <span class="text-sm truncate">
                    {#each splitHighlightParts(tag, query) as seg}
                      {#if seg.match}
                        <span class="text-accent font-semibold">{seg.text}</span>
                      {:else}
                        <span class="text-neutral-200">{seg.text}</span>
                      {/if}
                    {/each}
                  </span>
                </button>
                {#if isRecent}
                  <button
                    type="button"
                    onmousedown={(e) => e.preventDefault()}
                    onclick={(e) => {
                      e.stopPropagation();
                      const match = feedStore.recentSearches.find((s) => s.toLowerCase() === tag.toLowerCase());
                      if (match) feedStore.removeSearch(match);
                      searchStore.onQueryInput(query);
                    }}
                    class="w-8 h-8 rounded-full flex items-center justify-center text-neutral-500 hover:text-white active:bg-white/10 transition-colors cursor-pointer flex-shrink-0"
                    title="Remove from history"
                    aria-label="Remove from history"
                  >
                    <svg class="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2">
                      <path stroke-linecap="round" stroke-linejoin="round" d="M6 18L18 6M6 6l12 12" />
                    </svg>
                  </button>
                {:else}
                  <button
                    type="button"
                    onmousedown={(e) => e.preventDefault()}
                    onclick={(e) => {
                      e.stopPropagation();
                      searchStore.onQueryInput(tag);
                      searchStore.openMobileSearch();
                    }}
                    class="w-8 h-8 rounded-full flex items-center justify-center text-neutral-500 hover:text-white active:bg-white/10 transition-colors cursor-pointer flex-shrink-0"
                    title="Fill search query"
                    aria-label="Fill search query"
                  >
                    <svg class="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2">
                      <path stroke-linecap="round" stroke-linejoin="round" d="M17 17L7 7M7 7h8M7 7v8" />
                    </svg>
                  </button>
                {/if}
              </div>
            {/each}
            {#if searchStore.isLoadingSuggestions && searchStore.suggestions.length < 3}
              {#each Array(4) as _, sIdx}
                <div class="flex items-center gap-3 px-1.5 py-3">
                  <div class="w-4 h-4 rounded-full vibes-ghost flex-shrink-0"></div>
                  <div class="h-3.5 {sIdx % 2 === 0 ? 'w-44' : 'w-32'} rounded-md vibes-ghost"></div>
                </div>
              {/each}
            {/if}
          </div>
        {:else}
          {#if feedStore.recentSearches.length > 0}
            <div class="flex items-center justify-between px-1.5">
              <span class="text-xs font-semibold text-neutral-400 tracking-tight">Recent searches</span>
              <button
                type="button"
                onmousedown={(e) => e.preventDefault()}
                onclick={() => {
                  feedStore.clearRecentSearches();
                  navigationStore.showToastNotification('History cleared', 1200, 'neutral');
                }}
                class="text-xs text-neutral-500 hover:text-neutral-200 transition-colors cursor-pointer bg-transparent border-none py-1 px-1"
              >
                Clear
              </button>
            </div>

            <!-- Vertical Recent History List with Right-Edge Cross Buttons -->
            <div class="flex flex-col w-full">
              {#each feedStore.recentSearches as item (item)}
                <div class="flex items-center justify-between gap-2 px-1.5 py-2.5 rounded-xl hover:bg-white/[0.04] active:bg-white/[0.08] transition-colors border-b border-white/[0.04]">
                  <button
                    type="button"
                    onmousedown={(e) => e.preventDefault()}
                    onclick={() => search(item)}
                    class="flex items-center gap-3 min-w-0 flex-1 text-left cursor-pointer bg-transparent border-none"
                  >
                    <svg class="w-4 h-4 text-neutral-500 flex-shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.9">
                      <path stroke-linecap="round" stroke-linejoin="round" d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" />
                    </svg>
                    <span class="text-sm text-neutral-200 truncate">{item}</span>
                  </button>
                  <button
                    type="button"
                    onmousedown={(e) => e.preventDefault()}
                    onclick={(e) => {
                      e.stopPropagation();
                      feedStore.removeSearch(item);
                      navigationStore.showToastNotification('Removed', 1000, 'neutral');
                    }}
                    class="w-8 h-8 rounded-full flex items-center justify-center text-neutral-500 hover:text-white active:bg-white/10 transition-colors cursor-pointer flex-shrink-0"
                    title={`Remove ${item} from history`}
                    aria-label={`Remove ${item}`}
                  >
                    <svg class="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2">
                      <path stroke-linecap="round" stroke-linejoin="round" d="M6 18L18 6M6 6l12 12" />
                    </svg>
                  </button>
                </div>
              {/each}
            </div>
          {/if}

          {#if feedStore.recommendedSearches.length > 0 && feedStore.recentSearches.length < 5}
            <div class="flex flex-col gap-2 pt-2 px-1">
              <span class="text-xs font-semibold text-neutral-500">Suggested searches</span>
              <div class="flex flex-wrap gap-2 items-center">
                {#each feedStore.recommendedSearches.slice(0, 8) as tag}
                  <button
                    type="button"
                    onmousedown={(e) => e.preventDefault()}
                    onclick={() => search(tag)}
                    class="px-3 py-1.5 rounded-full bg-[#121218] hover:bg-[#191922] border border-white/[0.06] text-xs text-neutral-300 hover:text-white transition-all cursor-pointer active:scale-95"
                  >
                    {tag}
                  </button>
                {/each}
              </div>
            </div>
          {/if}
        {/if}
      </div>
    {/if}
  {:else}
  <!-- Classic / Desktop Search Input Bar & Recommendations -->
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

    <!-- Live Search Highlighting Suggestion Tags (shown while typing / focusing with query) -->
    {#if showSearchHistory && query.trim().length > 0 && (searchStore.suggestions.length > 0 || searchStore.isLoadingSuggestions)}
      <div class="flex flex-wrap gap-1.5 items-center pt-0.5 anim-history-in">
        {#each searchStore.suggestions as tag, idx (tag)}
          <button
            type="button"
            onmousedown={(e) => e.preventDefault()}
            onclick={() => search(tag)}
            class="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-[#101016] hover:bg-[#191922] border {idx === 0 ? 'border-accent/30' : 'border-white/[0.06]'} text-xs transition-all cursor-pointer active:scale-95"
          >
            <svg class="w-3 h-3 text-neutral-500 flex-shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2">
              <path stroke-linecap="round" stroke-linejoin="round" d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
            </svg>
            <span class="truncate max-w-[220px]">
              {#each splitHighlightParts(tag, query) as seg}
                {#if seg.match}
                  <span class="text-accent font-semibold">{seg.text}</span>
                {:else}
                  <span class="text-neutral-300">{seg.text}</span>
                {/if}
              {/each}
            </span>
          </button>
        {/each}
        {#if searchStore.isLoadingSuggestions && searchStore.suggestions.length < 3}
          {#each Array(3) as _, sIdx}
            <div class="h-7 {sIdx === 0 ? 'w-28' : sIdx === 1 ? 'w-36' : 'w-24'} rounded-lg vibes-ghost"></div>
          {/each}
        {/if}
      </div>
    {:else if showSearchHistory && feedStore.recentSearches.length > 0}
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
  {/if}

  <!-- Search Scope Filter Chips (shown when searched) -->
  {#if hasSearched}
    <div class="flex items-center gap-2 overflow-x-auto pb-1 no-scrollbar flex-shrink-0 w-full">
      {#each SEARCH_SCOPES as chip (chip.id)}
        {@const chipCount = chip.id === 'songs' ? results.length : chip.id === 'artists' ? artistResults.length : chip.id === 'albums' ? albumResults.length : chip.id === 'playlists' ? playlistResults.length : 0}
        {@const chipHasMore = chip.id === 'songs' ? Boolean(continuationToken) : chip.id === 'artists' ? Boolean(searchStore.artistsContinuation || artistResults.length > 0) : chip.id === 'albums' ? Boolean(searchStore.albumsContinuation) : chip.id === 'playlists' ? Boolean(searchStore.playlistsContinuation) : false}
        <button
          type="button"
          onclick={() => searchStore.setScope(chip.id)}
          class="px-3.5 py-1.5 rounded-full text-xs font-medium whitespace-nowrap flex-shrink-0 transition-all cursor-pointer active:scale-95 border flex items-center gap-1.5 {scope === chip.id
            ? 'bg-accent text-accent-contrast border-accent shadow-[0_0_16px_rgba(var(--accent-rgb),0.22)]'
            : 'bg-white/[0.05] text-neutral-300 border-white/10 hover:bg-white/[0.1]'}"
        >
          <span>{chip.label}</span>
          {#if !isSearching && chipCount > 0}
            <span class="text-[10px] font-mono {scope === chip.id ? 'opacity-75' : 'text-neutral-500'}">
              {chipCount}{chipHasMore ? '+' : ''}
            </span>
          {/if}
        </button>
      {/each}
    </div>
  {/if}

  <!-- Main View Area -->
  {#if isSearching}
    <GhostSkeletons
      variant={scope === 'artists'
        ? 'search_artists'
        : scope === 'albums' || scope === 'playlists'
          ? 'search_grid'
          : scope === 'songs'
            ? 'search_songs'
            : 'search_all'}
    />
  {:else if hasSearched && hasAnySearchResults}
    <!-- Active Rich Search Results -->
    <div class="flex flex-col gap-6 w-full pt-1">
      {#if scope === 'all' && topResult}
        <div
          role="button"
          tabindex="0"
          onclick={() => {
            if (topResult.kind === 'artist') {
              navigationStore.openArtist(topResult.id, { name: topResult.title, thumb: topResult.thumb });
            } else if (topResult.kind === 'album') {
              navigationStore.openAlbum(topResult.id, { title: topResult.title, thumb: topResult.thumb });
            } else if (topResult.kind === 'playlist') {
              navigationStore.openCuratedPlaylist(topResult.id, { title: topResult.title, thumb: topResult.thumb });
            } else if (topResult.song) {
              player.play(topResult.song, { type: 'search', title: `Search: "${query}"`, songs: [topResult.song, ...results] }, 0);
            }
          }}
          onkeydown={(e) => {
            if (e.key === 'Enter') (e.currentTarget as HTMLElement).click();
          }}
          class="flex items-center gap-4 p-3.5 sm:p-4 rounded-2xl bg-[#101015] hover:bg-[#16161d] border border-white/[0.08] cursor-pointer transition-all group max-w-xl active:scale-[0.99]"
        >
          <div class="w-16 h-16 sm:w-20 sm:h-20 {topResult.kind === 'artist' ? 'rounded-full' : 'rounded-xl'} overflow-hidden bg-neutral-900 flex-shrink-0 shadow-lg">
            <TrackImage src={topResult.thumb} songId={topResult.song?.id ?? null} alt={topResult.title} class="w-full h-full object-cover" eager />
          </div>
          <div class="flex flex-col min-w-0 flex-1 gap-1">
            <span class="text-[10px] font-mono uppercase tracking-widest text-accent">Top Result • {topResult.kind}</span>
            <h3 class="text-base sm:text-xl font-bold text-white truncate group-hover:text-accent transition-colors">
              {topResult.title}
            </h3>
            {#if topResult.subtitle}
              <p class="text-xs text-neutral-400 truncate">{topResult.subtitle}</p>
            {/if}
          </div>
          {#if topResult.song}
            <button
              type="button"
              onclick={(e) => {
                e.stopPropagation();
                if (topResult?.song) {
                  player.play(topResult.song, { type: 'search', title: `Search: "${query}"`, songs: [topResult.song, ...results] }, 0);
                }
              }}
              class="w-10 h-10 rounded-full bg-accent text-accent-contrast flex items-center justify-center shadow-lg flex-shrink-0 hover:scale-105 active:scale-95 transition-transform cursor-pointer"
              aria-label="Play top result"
            >
              <svg class="w-4 h-4 fill-current ml-0.5" viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg>
            </button>
          {/if}
        </div>
      {/if}

      {#if artistResults.length > 0 && (scope === 'all' || scope === 'artists')}
        <section class="flex flex-col gap-3">
          <div class="flex items-center justify-between">
            <h2 class="text-sm sm:text-base font-bold text-white tracking-tight">Artists</h2>
            {#if scope === 'all' && artistResults.length > 4}
              <button type="button" onclick={() => searchStore.setScope('artists')} class="text-xs text-neutral-400 hover:text-accent cursor-pointer">
                See all
              </button>
            {/if}
          </div>
          <div class={scope === 'artists' ? 'grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6 gap-4' : 'flex gap-4 overflow-x-auto pb-2 no-scrollbar'}>
            {#each artistResults as art (art.browse_id)}
              <button
                type="button"
                onpointerenter={() => navigationStore.prefetchArtist(art.browse_id)}
                onclick={() => navigationStore.openArtist(art.browse_id, { name: art.name, thumb: art.thumb })}
                class="{scope === 'artists' ? 'w-full' : 'w-28 sm:w-32 flex-shrink-0'} flex flex-col items-center text-center gap-2 overflow-hidden group cursor-pointer active:scale-[0.97] transition-transform"
              >
                <div class="w-24 h-24 sm:w-28 sm:h-28 rounded-full overflow-hidden bg-[#121216] border border-white/[0.08] shadow-md flex items-center justify-center flex-shrink-0">
                  <TrackImage src={art.thumb} alt={art.name} class="w-full h-full object-cover" eager />
                </div>
                <div class="w-full min-w-0 px-1 overflow-hidden">
                  <p class="text-xs sm:text-sm font-medium text-neutral-100 group-hover:text-accent truncate transition-colors">{art.name}</p>
                  {#if art.subtitle}
                    <p class="text-[10.5px] text-neutral-500 truncate mt-0.5">{art.subtitle}</p>
                  {/if}
                </div>
              </button>
            {/each}
          </div>
        </section>
      {/if}

      {#if albumResults.length > 0 && (scope === 'all' || scope === 'albums')}
        <section class="flex flex-col gap-3">
          <div class="flex items-center justify-between">
            <h2 class="text-sm sm:text-base font-bold text-white tracking-tight">Albums</h2>
            {#if scope === 'all' && albumResults.length > 4}
              <button type="button" onclick={() => searchStore.setScope('albums')} class="text-xs text-neutral-400 hover:text-accent cursor-pointer">
                See all
              </button>
            {/if}
          </div>
          <div class={scope === 'albums' ? 'grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6 gap-4' : 'flex gap-3.5 overflow-x-auto pb-2 no-scrollbar'}>
            {#each albumResults as alb (alb.browse_id)}
              <button
                type="button"
                onpointerenter={() => navigationStore.prefetchAlbum(alb.browse_id)}
                onclick={() => navigationStore.openAlbum(alb.browse_id, { title: alb.title, artist: alb.artist, thumb: alb.thumb })}
                class="{scope === 'albums' ? 'w-full' : 'w-36 sm:w-40 flex-shrink-0'} flex flex-col gap-2 text-left overflow-hidden group cursor-pointer active:scale-[0.98] transition-transform"
              >
                <div class="w-full aspect-square rounded-2xl overflow-hidden bg-[#121216] border border-white/[0.06] shadow-md flex-shrink-0">
                  <TrackImage src={alb.thumb} alt={alb.title} class="w-full h-full object-cover" />
                </div>
                <div class="w-full min-w-0 px-0.5 overflow-hidden">
                  <p class="text-xs sm:text-sm font-medium text-neutral-100 group-hover:text-accent truncate transition-colors">{alb.title}</p>
                  <p class="text-[11px] text-neutral-400 truncate mt-0.5">
                    {[alb.artist, alb.year].filter(Boolean).join(' • ') || alb.kind}
                  </p>
                </div>
              </button>
            {/each}
          </div>
        </section>
      {/if}

      {#if playlistResults.length > 0 && (scope === 'all' || scope === 'playlists')}
        <section class="flex flex-col gap-3">
          <div class="flex items-center justify-between">
            <h2 class="text-sm sm:text-base font-bold text-white tracking-tight">Playlists</h2>
            {#if scope === 'all' && playlistResults.length > 4}
              <button type="button" onclick={() => searchStore.setScope('playlists')} class="text-xs text-neutral-400 hover:text-accent cursor-pointer">
                See all
              </button>
            {/if}
          </div>
          <div class={scope === 'playlists' ? 'grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6 gap-4' : 'flex gap-3.5 overflow-x-auto pb-2 no-scrollbar'}>
            {#each playlistResults as pl (pl.browse_id)}
              <button
                type="button"
                onpointerenter={() => navigationStore.prefetchPlaylist(pl.browse_id)}
                onclick={() => navigationStore.openCuratedPlaylist(pl.browse_id, { title: pl.title, thumb: pl.thumb })}
                class="{scope === 'playlists' ? 'w-full' : 'w-36 sm:w-40 flex-shrink-0'} flex flex-col gap-2 text-left overflow-hidden group cursor-pointer active:scale-[0.98] transition-transform"
              >
                <div class="w-full aspect-square rounded-2xl overflow-hidden bg-[#121216] border border-white/[0.06] shadow-md flex-shrink-0">
                  <TrackImage src={pl.thumb} alt={pl.title} class="w-full h-full object-cover" />
                </div>
                <div class="w-full min-w-0 px-0.5 overflow-hidden">
                  <p class="text-xs sm:text-sm font-medium text-neutral-100 group-hover:text-accent truncate transition-colors">{pl.title}</p>
                  <p class="text-[11px] text-neutral-400 truncate mt-0.5">{pl.subtitle || 'Playlist'}</p>
                </div>
              </button>
            {/each}
          </div>
        </section>
      {/if}

      {#if results.length > 0 && (scope === 'all' || scope === 'songs')}
        <div class="flex flex-col gap-1 w-full">
          {#if scope === 'all'}
            <div class="flex items-center justify-between mb-1">
              <h2 class="text-sm sm:text-base font-bold text-white tracking-tight">Songs</h2>
            </div>
          {/if}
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
                  {#if player.currentSong?.id === song.id}
                    {song.title}
                  {:else}
                    {#each splitHighlightParts(song.title, query) as seg}
                      {#if seg.match}<span class="text-accent font-semibold">{seg.text}</span>{:else}{seg.text}{/if}
                    {/each}
                  {/if}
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
                    {#if player.currentSong?.id === song.id}
                      {song.title}
                    {:else}
                      {#each splitHighlightParts(song.title, query) as seg}
                        {#if seg.match}<span class="text-accent font-semibold">{seg.text}</span>{:else}{seg.text}{/if}
                      {/each}
                    {/if}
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

            <!-- 4. Clickable Artist / Album -->
            <div class="flex items-center gap-1.5 text-xs text-neutral-400 font-normal truncate text-left min-w-0">
              <button
                type="button"
                onclick={(e) => {
                  e.stopPropagation();
                  void navigationStore.openArtistByName(song.artist, song.artist_id);
                }}
                class="truncate hover:text-white hover:underline cursor-pointer text-left"
                title={`Open artist: ${song.artist}`}
              >
                {song.artist}
              </button>
              {#if song.album && song.album.toLowerCase() !== song.artist.toLowerCase()}
                <span class="text-neutral-600 flex-shrink-0">•</span>
                <button
                  type="button"
                  onclick={(e) => {
                    e.stopPropagation();
                    void navigationStore.openAlbumByName(song.album, song.artist, song.album_id);
                  }}
                  class="truncate text-neutral-500 hover:text-white hover:underline cursor-pointer text-left"
                  title={`Open album: ${song.album}`}
                >
                  {song.album}
                </button>
              {/if}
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
        </div>
      {/if}

      <!-- Infinite Scroll Loading Spinner (Songs, Artists, Albums, Playlists) -->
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
  {:else if showExpSearchPanel}
    <!-- Active Mobile Experimental Search Panel rendered above; suppress home carousels cleanly -->
  {:else}
    <!-- Home Explore Feeds -->
    <div class="flex flex-col gap-7 sm:gap-8 w-full pt-1">
      {#if useExpMobile && quickAccessCards.length > 0}
        <!-- Spotify-Style Quick-Access Cards Grid (Liked Songs, Jam Friend, Playlists, Popular & Random Mixes) -->
        <div class="grid grid-cols-2 gap-2 w-full">
          {#each quickAccessCards as card (card.id)}
            <button
              type="button"
              onpointerenter={card.onPrefetch}
              onclick={card.onClick}
              class="h-14 rounded-lg bg-[#121218] hover:bg-[#1a1a22] active:scale-[0.98] border border-white/[0.06] flex items-center gap-2.5 pr-2.5 overflow-hidden text-left transition-all cursor-pointer group"
            >
              <div class="w-14 h-14 flex-shrink-0 relative overflow-hidden bg-[#181822] flex items-center justify-center">
                {#if card.kind === 'liked'}
                  <div class="w-full h-full bg-gradient-to-br from-accent/35 via-accent/15 to-[#161620] flex items-center justify-center text-accent">
                    <svg class="w-5 h-5 fill-current" viewBox="0 0 24 24">
                      <path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z" />
                    </svg>
                  </div>
                {:else if card.kind === 'jam'}
                  {#if card.thumb}
                    <img
                      src={card.thumb}
                      alt={card.title}
                      referrerpolicy="no-referrer"
                      class="w-full h-full object-cover"
                    />
                  {:else}
                    <div class="w-full h-full bg-gradient-to-br from-white/[0.1] to-[#13131a] flex items-center justify-center text-accent">
                      <svg class="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2">
                        <path stroke-linecap="round" stroke-linejoin="round" d="M8.111 16.404a5.5 5.5 0 017.778 0M12 20h.01m-7.08-7.071c3.904-3.905 10.236-3.905 14.14 0M1.394 9.393c5.857-5.857 15.355-5.857 21.213 0" />
                      </svg>
                    </div>
                  {/if}
                  {#if card.isLive}
                    <span class="absolute bottom-1 right-1 w-2.5 h-2.5 rounded-full bg-emerald-400 ring-2 ring-black"></span>
                  {/if}
                {:else}
                  <TrackImage
                    src={card.thumb}
                    alt={card.title}
                    class="w-full h-full object-cover group-hover:scale-105 transition-transform duration-300"
                    iconClass="w-5 h-5 text-neutral-600"
                  />
                {/if}
              </div>

              <div class="min-w-0 flex-1 flex flex-col justify-center">
                <span class="text-xs font-semibold text-white truncate leading-tight group-hover:text-accent transition-colors">
                  {card.title}
                </span>
                <span class="text-[10px] truncate mt-0.5 leading-tight {card.isLive ? 'text-emerald-400 font-medium' : 'text-neutral-400'}">
                  {card.subtitle}
                </span>
              </div>
            </button>
          {/each}
        </div>
      {/if}

      <!-- 1. Recommended for You -->
      <div class="flex flex-col gap-3.5 w-full">
        <div class="flex items-center justify-between">
          <h2 class="text-sm sm:text-base font-semibold text-white tracking-tight">Recommended for You</h2>
          {#if !useExpMobile}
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
          {/if}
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
          {#if !useExpMobile}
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
          {/if}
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

      {#if useExpMobile}
        <!-- 3. Artists to Follow (Replaces New to You in Experimental Mobile UI) -->
        <div class="flex flex-col gap-3.5 w-full">
          <div class="flex items-center justify-between">
            <h2 class="text-sm sm:text-base font-semibold text-white tracking-tight">Artists to Follow</h2>
          </div>

          {#if feedStore.isArtistsLoading && artistsToFollow.length === 0}
            <div class="flex gap-4 overflow-hidden pb-2">
              {#each Array(5) as _, idx}
                <div class="w-28 flex-shrink-0 flex flex-col items-center gap-2.5" style="opacity: {1 - idx * 0.12}">
                  <div class="w-24 h-24 rounded-full vibes-ghost"></div>
                  <div class="w-20 h-3 rounded-md vibes-ghost"></div>
                  <div class="w-14 h-2.5 rounded-md vibes-ghost"></div>
                </div>
              {/each}
            </div>
          {:else if artistsToFollow.length > 0}
            <div
              role="region"
              aria-label="Artists to follow carousel"
              onscroll={(e) => handleHorizontalScroll('artists', e)}
              class="horizontal-carousel flex gap-3.5 pb-3 pt-1 select-none"
              style="touch-action: pan-x pan-y;"
            >
              {#each artistsToFollow as artist (artist.browse_id)}
                {@const isPinned = artistStore.isPinned(artist.browse_id)}
                <div class="w-28 flex-shrink-0 flex flex-col items-center text-center gap-2">
                  <button
                    type="button"
                    onpointerenter={() => navigationStore.prefetchArtist(artist.browse_id)}
                    onclick={() => navigationStore.openArtist(artist.browse_id, { name: artist.name, thumb: artist.thumb })}
                    class="flex flex-col items-center text-center gap-2 w-full cursor-pointer group active:scale-[0.97] transition-transform"
                  >
                    <div class="w-24 h-24 rounded-full overflow-hidden bg-[#121216] border border-white/[0.08] shadow-md flex-shrink-0">
                      <TrackImage src={artist.thumb} alt={artist.name} class="w-full h-full object-cover group-hover:scale-105 transition-transform duration-300" eager />
                    </div>
                    <div class="w-full min-w-0 px-0.5">
                      <p class="text-xs font-semibold text-white truncate group-hover:text-accent transition-colors">
                        {artist.name}
                      </p>
                      <p class="text-[10.5px] text-neutral-500 truncate mt-0.5">
                        {artist.subtitle || 'Artist'}
                      </p>
                    </div>
                  </button>
                  <button
                    type="button"
                    onclick={() => {
                      void artistStore.togglePin(artist);
                    }}
                    class="px-3 py-1 rounded-full text-[10.5px] font-medium transition-all cursor-pointer active:scale-95 border {isPinned
                      ? 'bg-accent text-accent-contrast border-accent'
                      : 'bg-white/[0.06] text-neutral-200 border-white/10 hover:bg-white/[0.12]'}"
                  >
                    {isPinned ? 'Following' : 'Follow'}
                  </button>
                </div>
              {/each}
              {#if feedStore.isLoadingMoreArtists}
                <div class="w-20 flex-shrink-0 flex items-center justify-center">
                  <div class="w-5 h-5 border-2 border-white/20 border-t-accent rounded-full animate-spin"></div>
                </div>
              {/if}
            </div>
          {/if}
        </div>
      {:else}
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
      {/if}

      <!-- 4. Your Old Ones -->
      <div class="flex flex-col gap-3.5 w-full">
        <div class="flex items-center justify-between">
          <h2 class="text-sm sm:text-base font-semibold text-white tracking-tight">Your Old Ones</h2>
          {#if !useExpMobile}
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
          {/if}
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
