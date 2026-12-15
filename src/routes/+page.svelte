<script lang="ts">
  import { onMount } from 'svelte';
  import { isMobile } from '$lib/platform';
  import TopBar from '$lib/components/TopBar.svelte';
  import Sidebar from '$lib/components/Sidebar.svelte';
  import SearchView from '$lib/components/SearchView.svelte';
  import LikedView from '$lib/components/LikedView.svelte';
  import CacheView from '$lib/components/CacheView.svelte';
  import NowPlayingView from '$lib/components/NowPlayingView.svelte';
  import SettingsView from '$lib/components/SettingsView.svelte';
  import HistoryView from '$lib/components/HistoryView.svelte';
  import PlaylistsView from '$lib/components/PlaylistsView.svelte';
  import JamView from '$lib/components/JamView.svelte';
  import ArtistView from '$lib/components/ArtistView.svelte';
  import AlbumView from '$lib/components/AlbumView.svelte';
  import CuratedPlaylistView from '$lib/components/CuratedPlaylistView.svelte';
  import FriendView from '$lib/components/FriendView.svelte';
  import BottomPlayer from '$lib/components/BottomPlayer.svelte';
  import BottomNavBar from '$lib/components/BottomNavBar.svelte';
  import SongContextMenuModal from '$lib/components/SongContextMenuModal.svelte';
  import { navigationStore } from '$lib/navigationStore.svelte';
  import { searchStore } from '$lib/searchStore.svelte';
  import { mobilePlayerMorph } from '$lib/mobilePlayerMorph';
  import { googleAuthStore } from '$lib/googleAuthStore.svelte';
  import { spotifyStore } from '$lib/spotifyStore.svelte';
  import { socialStore } from '$lib/socialStore.svelte';
  import { player } from '$lib/player.svelte';
  import { settings } from '$lib/settings.svelte';
  import { playlistStore } from '$lib/playlistStore.svelte';
  import { jamStore } from '$lib/jamStore.svelte';

  type Tab = 'search' | 'liked' | 'saved' | 'playlists' | 'jam' | 'settings' | 'history' | 'now_playing';

  let currentTab = $derived(navigationStore.currentTab as Tab);
  let activeDetail = $derived(navigationStore.activeDetail);
  let isFullBleedDetail = $derived(
    activeDetail?.kind === 'artist' || activeDetail?.kind === 'friend'
  );
  let isMobileView = $state(isMobile());
  let useBottomNav = $derived(isMobileView && settings.experimentalUi);
  let expScrollPb = $derived(
    useBottomNav
      ? player.currentSong
        ? 'calc(9.85rem + env(safe-area-inset-bottom, 0px))'
        : 'calc(5rem + env(safe-area-inset-bottom, 0px))'
      : ''
  );
  let mountedTabs = $state<Set<Tab>>(new Set([(navigationStore.currentTab as Tab) || 'search']));
  let appShellEl = $state<HTMLDivElement | null>(null);
  let morphBackdropEl = $state<HTMLDivElement | null>(null);
  let nowPlayingSheetEl = $state<HTMLDivElement | null>(null);
  let tabAnimClass = $state<string>('');
  let lastMobileTabSlot = 0;

  function tabSlotOf(t: Tab): number | null {
    if (t === 'search') return 0;
    if (t === 'playlists' || t === 'liked' || t === 'saved') return 1;
    if (t === 'jam') return 2;
    if (t === 'settings' || t === 'history') return 3;
    return null;
  }

  $effect(() => {
    const slot = tabSlotOf(currentTab);
    if (!useBottomNav || slot === null) return;
    if (slot !== lastMobileTabSlot) {
      const dir = slot > lastMobileTabSlot ? 'vibes-tab-enter-right' : 'vibes-tab-enter-left';
      lastMobileTabSlot = slot;
      tabAnimClass = '';
      requestAnimationFrame(() => {
        tabAnimClass = dir;
      });
    }
  });

  $effect(() => {
    if (!mountedTabs.has(currentTab)) {
      mountedTabs = new Set([...mountedTabs, currentTab]);
    }
  });

  onMount(() => {
    googleAuthStore.init();
    spotifyStore.init();
    socialStore.init();
    isMobileView = isMobile();
    if (isMobileView) {
      document.documentElement.classList.add('is-mobile');
    }
    const onCloseMobilePlayer = () => {
      if (isMobileView && navigationStore.currentTab === 'now_playing') {
        navigationStore.toggleNowPlaying();
      }
    };
    const handleJamDeepLink = (rawUrl: string) => {
      const clean = (rawUrl || '').trim();
      const match = clean.match(/^vibes:\/\/jam\/([A-Za-z0-9]{4,8})/i);
      if (!match) return;
      const code = match[1].toUpperCase();
      navigationStore.recordTab('jam');
      void jamStore.joinFromDraftUi(code);
    };
    (window as any).__onAndroidDeepLink = handleJamDeepLink;
    const bridge = (window as any).AndroidMediaNotification;
    if (bridge?.consumePendingDeepLink) {
      try {
        const pendingUrl = bridge.consumePendingDeepLink();
        if (pendingUrl) {
          setTimeout(() => handleJamDeepLink(pendingUrl), 450);
        }
      } catch {
        // ignore
      }
    }
    window.addEventListener('vibes:close-mobile-player', onCloseMobilePlayer);
    return () => {
      window.removeEventListener('vibes:close-mobile-player', onCloseMobilePlayer);
      mobilePlayerMorph.resetClosed();
    };
  });

  $effect(() => {
    if (isMobileView && player.currentSong && nowPlayingSheetEl) {
      mobilePlayerMorph.setShellElements(appShellEl, morphBackdropEl, nowPlayingSheetEl, (open) => {
        if (open) {
          if (navigationStore.currentTab !== 'now_playing') {
            navigationStore.recordTab('now_playing');
          }
        } else if (navigationStore.currentTab === 'now_playing') {
          navigationStore.toggleNowPlaying();
        }
      });
    } else if (isMobileView && !player.currentSong) {
      mobilePlayerMorph.resetClosed();
      mobilePlayerMorph.setShellElements(null, null, null, () => {});
    }
  });

  $effect(() => {
    if (isMobileView && player.currentSong) {
      mobilePlayerMorph.syncTargetFromTab(currentTab === 'now_playing');
    }
  });

  $effect(() => {
    if (!useBottomNav) return;
    if (currentTab === 'liked' || currentTab === 'saved') {
      playlistStore.selectSystem(currentTab);
    }
    if (
      navigationStore.currentTab === 'liked' ||
      navigationStore.currentTab === 'saved' ||
      navigationStore.previousTab === 'liked' ||
      navigationStore.previousTab === 'saved' ||
      navigationStore.tabHistory.includes('liked') ||
      navigationStore.tabHistory.includes('saved')
    ) {
      navigationStore.normalizeTabsForExperimentalUi();
    }
  });

  $effect(() => {
    if (currentTab === 'now_playing') {
      return navigationStore.register('now_playing_fullscreen', 30, () => {
        toggleNowPlaying();
        return true;
      });
    }
  });

  function handleSelectTab(tab: Tab) {
    if (useBottomNav && (tab === 'liked' || tab === 'saved')) {
      playlistStore.selectSystem(tab);
      navigationStore.recordTab('playlists');
      return;
    }
    navigationStore.recordTab(tab);
  }

  function goHome() {
    searchStore.closeMobileSearch();
    navigationStore.goHome();
  }

  function toggleNowPlaying() {
    navigationStore.toggleNowPlaying();
  }

  function handleKeyDown(e: KeyboardEvent) {
    // Avoid hijacking when typing in an input
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) {
      if (e.key === 'Escape') {
        (e.target as HTMLElement).blur();
        e.preventDefault();
      }
      return;
    }

    if (e.key === 'Escape') {
      if (navigationStore.handleBack() === 'handled') {
        e.preventDefault();
        return;
      }
    }

    if (e.code === 'Space') {
      e.preventDefault();
      player.togglePlay();
    } else if (e.code === 'ArrowRight' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      player.next();
    } else if (e.code === 'ArrowLeft' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      player.prev();
    } else if (e.code === 'ArrowRight') {
      e.preventDefault();
      player.seek(player.currentTime + 5);
    } else if (e.code === 'ArrowLeft') {
      e.preventDefault();
      player.seek(player.currentTime - 5);
    } else if (e.key === 'l' || e.key === 'L') {
      if (currentTab === 'now_playing') {
        player.showLyrics = !player.showLyrics;
      } else {
        navigationStore.recordTab('now_playing');
        player.showLyrics = true;
      }
      navigationStore.showToastNotification(player.showLyrics ? 'Lyrics on' : 'Lyrics off', 1100, 'neutral');
    }
  }
</script>

<svelte:window onkeydown={handleKeyDown} />

<div
  class="w-screen h-screen flex flex-col bg-black text-neutral-200 overflow-hidden font-sans select-none border-none relative"
>
  <div
    bind:this={appShellEl}
    class="w-full h-full flex flex-col overflow-hidden bg-black relative {isMobileView ? 'will-change-[transform,opacity] origin-top' : ''}"
    style="{isMobileView && !isFullBleedDetail ? 'padding-top: env(safe-area-inset-top, 0px);' : ''} {expScrollPb ? `--exp-scroll-pb: ${expScrollPb};` : ''}"
  >
  <!-- Custom Monochromatic Window Titlebar (Transparent overlay when Artist/Profile hero owns top bar) -->
  <TopBar {currentTab} onGoHome={goHome} transparentOverlay={isFullBleedDetail} />

  <!-- Body: Sidebar + Main Content (No partition border lines) -->
  <div class="flex-1 flex overflow-hidden bg-black relative">
    <!-- Shrunk Icon-Only Sidebar (hidden in mobile Experimental UI where BottomNavBar takes over) -->
    {#if !useBottomNav}
      <Sidebar
        {currentTab}
        onSelectTab={handleSelectTab}
        paused={isMobileView && currentTab === 'now_playing'}
        topSpacer={isFullBleedDetail && !isMobileView}
      />
    {/if}

    <!-- Main Content Area (Pure black, no borders, preserved view state) -->
    <main class="flex-1 h-full flex flex-col relative overflow-hidden bg-black">
      {#if mountedTabs.has('search')}
        <div class="flex-1 h-full flex flex-col overflow-hidden {currentTab === 'search' ? (useBottomNav ? tabAnimClass : '') : 'hidden'}">
          <SearchView />
        </div>
      {/if}
      {#if mountedTabs.has('liked')}
        <div class="flex-1 h-full flex flex-col overflow-hidden {currentTab === 'liked' ? '' : 'hidden'}">
          <LikedView />
        </div>
      {/if}
      {#if mountedTabs.has('saved')}
        <div class="flex-1 h-full flex flex-col overflow-hidden {currentTab === 'saved' ? '' : 'hidden'}">
          <CacheView />
        </div>
      {/if}
      {#if mountedTabs.has('playlists')}
        <div class="flex-1 h-full flex flex-col overflow-hidden {currentTab === 'playlists' ? (useBottomNav ? tabAnimClass : '') : 'hidden'}">
          <PlaylistsView isVisible={currentTab === 'playlists'} />
        </div>
      {/if}
      {#if mountedTabs.has('jam')}
        <div class="flex-1 h-full flex flex-col overflow-hidden {currentTab === 'jam' ? (useBottomNav ? tabAnimClass : '') : 'hidden'}">
          <JamView />
        </div>
      {/if}
      {#if mountedTabs.has('settings')}
        <div class="flex-1 h-full flex flex-col overflow-hidden {currentTab === 'settings' ? (useBottomNav ? tabAnimClass : '') : 'hidden'}">
          <SettingsView />
        </div>
      {/if}

      {#if mountedTabs.has('history')}
        <div class="flex-1 h-full flex flex-col overflow-hidden {currentTab === 'history' ? '' : 'hidden'}">
          <HistoryView />
        </div>
      {/if}
      {#if !isMobileView && mountedTabs.has('now_playing')}
        <div class="flex-1 h-full flex flex-col overflow-hidden {currentTab === 'now_playing' && !navigationStore.activeDetail ? '' : 'hidden'}">
          <NowPlayingView onClose={toggleNowPlaying} isVisible={currentTab === 'now_playing' && !navigationStore.activeDetail} />
        </div>
      {/if}

      <!-- Active Album / Curated Playlist Detail Layer inside main -->
      {#if activeDetail && !isFullBleedDetail}
        {@const detail = activeDetail}
        <div class="absolute inset-0 z-20 bg-black flex flex-col overflow-hidden">
          {#key `${detail.kind}:${detail.browseId}`}
            {#if detail.kind === 'album'}
              <AlbumView
                browseId={detail.browseId}
                initialTitle={detail.title}
                initialArtist={detail.artist}
                initialThumb={detail.thumb}
                fallbackPlaylist={detail.fallbackPlaylist}
              />
            {:else if detail.kind === 'playlist'}
              <CuratedPlaylistView
                browseId={detail.browseId}
                initialTitle={detail.title}
                initialThumb={detail.thumb}
              />
            {/if}
          {/key}
        </div>
      {/if}
    </main>
  </div>

  <!-- Full-Bleed Top-Bar Artist & Profile Detail Layer (extends behind status/top bar) -->
  {#if activeDetail && isFullBleedDetail}
    {@const detail = activeDetail}
    <div class="absolute top-0 bottom-0 right-0 {isMobileView ? 'left-0' : 'left-16'} z-30 bg-black flex flex-col overflow-hidden">
      {#key `${detail.kind}:${detail.browseId}`}
        {#if detail.kind === 'artist'}
          <ArtistView
            browseId={detail.browseId}
            initialName={detail.name}
            initialThumb={detail.thumb}
          />
        {:else if detail.kind === 'friend'}
          <FriendView
            sub={detail.browseId}
            initialFriend={detail.initialFriend}
          />
        {/if}
      {/key}
    </div>
  {/if}
  </div>

  <!-- Bottom Floating Player (Stretching from left edge to right edge, floating on top) -->
  <BottomPlayer
    {currentTab}
    onToggleNowPlaying={toggleNowPlaying}
    onSelectTab={handleSelectTab}
  />

  {#if useBottomNav}
    <BottomNavBar
      {currentTab}
      onSelectTab={handleSelectTab}
      onGoHome={goHome}
      paused={currentTab === 'now_playing'}
    />
  {/if}

  {#if isMobileView && player.currentSong}
    <!-- Backdrop dimming layer during sheet morph -->
    <div
      bind:this={morphBackdropEl}
      class="fixed inset-0 z-[45] bg-black pointer-events-none opacity-0 invisible will-change-[opacity]"
    ></div>

    <!-- Full-Screen Morphing Bigger Player on Mobile (Unlimited FPS Spring Physics) -->
    <div
      bind:this={nowPlayingSheetEl}
      class="fixed inset-0 z-50 invisible pointer-events-none will-change-transform"
      style="transform: translate3d(0, 100%, 0);"
    >
      <NowPlayingView
        onClose={toggleNowPlaying}
        isVisible={currentTab === 'now_playing'}
      />
    </div>
  {/if}

  <!-- Global Song Context Menu & Playlist Selector (Desktop Right-Click & Mobile Long-Press) -->
  <SongContextMenuModal />

  {#if socialStore.incomingJoinRequests.length > 0}
    {@const req = socialStore.incomingJoinRequests[0]}
    <div class="fixed inset-x-0 top-[calc(env(safe-area-inset-top,0px)+3.25rem)] sm:top-4 z-[115] flex justify-center px-3 pointer-events-none select-none">
      <div class="pointer-events-auto w-full max-w-[min(94vw,380px)] rounded-2xl bg-[#101015]/96 shadow-[0_16px_44px_rgba(0,0,0,0.9)] backdrop-blur-2xl p-2.5 flex items-center gap-3 anim-toast-down">
        <div class="relative shrink-0">
          {#if req.fromPicture}
            <img
              src={req.fromPicture}
              alt={req.fromName}
              referrerpolicy="no-referrer"
              class="w-10 h-10 rounded-full object-cover bg-white/10 ring-1 ring-accent/40"
            />
          {:else}
            <div class="w-10 h-10 rounded-full bg-white/10 text-white text-sm font-semibold flex items-center justify-center uppercase ring-1 ring-accent/40">
              {(req.fromName || 'F').slice(0, 1)}
            </div>
          {/if}
          <span class="absolute -bottom-0.5 -right-0.5 w-3 h-3 rounded-full bg-accent ring-2 ring-[#101015] animate-pulse"></span>
        </div>

        <div class="flex flex-col min-w-0 flex-1 gap-0.5">
          <div class="flex items-center gap-1.5 min-w-0">
            <span class="text-[9px] font-bold uppercase tracking-wider text-accent shrink-0">
              {req.kind === 'jam_invite' ? 'Jam Invite' : 'Join Request'}
            </span>
            {#if socialStore.incomingJoinRequests.length > 1}
              <span class="text-[9px] font-mono text-neutral-500">+{socialStore.incomingJoinRequests.length - 1}</span>
            {/if}
          </div>
          <span class="text-xs sm:text-[13px] text-white font-semibold truncate">
            {req.fromName} <span class="text-neutral-400 font-normal">{req.kind === 'jam_invite' ? 'invited you to jam' : 'wants to join'}</span>
          </span>
          {#if req.songTitle || player.currentSong}
            <span class="text-[10.5px] text-neutral-400 truncate">
              ♪ {req.songTitle || player.currentSong?.title}
            </span>
          {/if}
        </div>

        <div class="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            onclick={() => socialStore.respondJoinRequest(req, true)}
            class="h-8 px-3 rounded-full bg-white text-black hover:bg-neutral-200 active:scale-95 text-[11px] font-semibold transition-all cursor-pointer shrink-0"
          >
            {req.kind === 'jam_invite' ? 'Join' : 'Accept'}
          </button>

          <button
            type="button"
            onclick={() => socialStore.respondJoinRequest(req, false)}
            class="w-8 h-8 rounded-full bg-white/[0.06] hover:bg-white/15 active:scale-95 text-neutral-400 hover:text-white flex items-center justify-center transition-colors cursor-pointer shrink-0"
            aria-label={req.kind === 'jam_invite' ? 'Decline jam invite' : 'Decline join request'}
          >
            <svg class="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2.5">
              <path stroke-linecap="round" stroke-linejoin="round" d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>
      </div>
    </div>
  {/if}

  {#if navigationStore.showToast}
    {@const isMobileNowPlaying = isMobileView && currentTab === 'now_playing'}
    {@const toastPositionClass = isMobileNowPlaying
      ? 'top-[calc(env(safe-area-inset-top,0px)+3.25rem)]'
      : useBottomNav
        ? player.currentSong
          ? 'bottom-[calc(9.25rem+env(safe-area-inset-bottom,0px))]'
          : 'bottom-[calc(4.75rem+env(safe-area-inset-bottom,0px))]'
        : 'bottom-24 sm:bottom-24'}
    <div
      class="fixed inset-x-0 z-[110] flex justify-center pointer-events-none px-4 select-none {toastPositionClass}"
    >
      <div
        class="flex items-center gap-2 max-w-[min(88vw,320px)] px-3.5 py-1.5 rounded-full bg-[#121216]/92 text-neutral-100 text-[11px] font-medium shadow-[0_8px_24px_rgba(0,0,0,0.75)] backdrop-blur-xl tracking-wide {isMobileNowPlaying ? 'anim-toast-down' : 'anim-toast-up'}"
      >
        <span
          class="w-1.5 h-1.5 rounded-full flex-shrink-0 {navigationStore.toastTone === 'accent' ? 'bg-accent' : navigationStore.toastTone === 'error' ? 'bg-red-400' : 'bg-white/45'}"
        ></span>
        <span class="truncate">{navigationStore.toastMessage}</span>
      </div>
    </div>
  {/if}
</div>

<style>
  @keyframes toastUp {
    from {
      opacity: 0;
      transform: translateY(6px) scale(0.96);
    }
    to {
      opacity: 1;
      transform: translateY(0) scale(1);
    }
  }
  @keyframes toastDown {
    from {
      opacity: 0;
      transform: translateY(-6px) scale(0.96);
    }
    to {
      opacity: 1;
      transform: translateY(0) scale(1);
    }
  }
  .anim-toast-up {
    animation: toastUp 0.16s cubic-bezier(0.16, 1, 0.3, 1) forwards;
  }
  .anim-toast-down {
    animation: toastDown 0.16s cubic-bezier(0.16, 1, 0.3, 1) forwards;
  }
</style>
