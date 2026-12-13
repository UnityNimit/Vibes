<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { invoke } from '@tauri-apps/api/core';
  import { isMobile } from '$lib/platform';
  import { settings } from '$lib/settings.svelte';
  import { searchStore } from '$lib/searchStore.svelte';
  import { navigationStore } from '$lib/navigationStore.svelte';
  import { playlistStore } from '$lib/playlistStore.svelte';
  import { jamStore } from '$lib/jamStore.svelte';
  import Logo from './Logo.svelte';
  import JamIcon from './JamIcon.svelte';

  interface Props {
    currentTab?: 'search' | 'liked' | 'saved' | 'playlists' | 'jam' | 'settings' | 'history' | 'now_playing';
    onGoHome?: () => void;
    transparentOverlay?: boolean;
  }

  let { currentTab = 'search', onGoHome, transparentOverlay = false }: Props = $props();

  let isMaximized = $state(false);
  let isMobilePlatform = $state(false);
  let headerSearchInputEl = $state<HTMLInputElement | null>(null);
  let headerJamInputEl = $state<HTMLInputElement | null>(null);
  let jamInputFocused = $state(false);

  const TAB_TITLES: Record<string, string> = {
    search: 'Search',
    liked: 'Liked Songs',
    saved: 'Saved',
    playlists: 'Playlists',
    jam: 'Jamming',
    settings: 'Settings',
    history: 'History',
    now_playing: 'Now Playing'
  };

  let currentTitle = $derived(TAB_TITLES[currentTab] ?? 'Search');
  let useMobileExpSearch = $derived(
    isMobilePlatform && settings.experimentalUi && currentTab === 'search'
  );
  let mobileInputExpanded = $derived(
    useMobileExpSearch &&
      !navigationStore.activeDetail &&
      (searchStore.mobileSearchOpen || searchStore.hasSearched || searchStore.query.length > 0)
  );
  let useMobileExpPlaylists = $derived(
    isMobilePlatform &&
      settings.experimentalUi &&
      currentTab === 'playlists' &&
      !navigationStore.activeDetail &&
      !playlistStore.selectedPlaylistId &&
      !playlistStore.selectedSystemId
  );
  let useMobileExpJam = $derived(
    isMobilePlatform &&
      settings.experimentalUi &&
      currentTab === 'jam' &&
      !navigationStore.activeDetail &&
      jamStore.status === 'idle'
  );
  let jamInputExpanded = $derived(
    useMobileExpJam && (jamInputFocused || jamStore.joinCodeDraft.trim().length > 0)
  );

  let lastFocusSeq = searchStore.mobileInputFocusSeq;
  $effect(() => {
    const seq = searchStore.mobileInputFocusSeq;
    if (seq !== lastFocusSeq) {
      lastFocusSeq = seq;
      if (useMobileExpSearch && searchStore.mobileSearchOpen) {
        void tick().then(() => {
          headerSearchInputEl?.focus();
        });
      }
    }
  });

  $effect(() => {
    if (jamInputExpanded) {
      return navigationStore.register('topbar_jam_input', 9, () => {
        jamInputFocused = false;
        headerJamInputEl?.blur();
        if (jamStore.joinCodeDraft.length > 0) {
          jamStore.joinCodeDraft = '';
        }
        return true;
      });
    }
  });

  function handleHeaderJamInput(e: Event) {
    jamStore.joinCodeDraft = (e.target as HTMLInputElement).value.toUpperCase();
  }

  async function handleHeaderJamSubmit(e?: Event) {
    e?.preventDefault();
    if (!jamStore.joinCodeDraft.trim() || jamStore.isJoiningAction) return;
    headerJamInputEl?.blur();
    jamInputFocused = false;
    await jamStore.joinFromDraftUi();
  }

  async function handleHeaderStartJam() {
    headerJamInputEl?.blur();
    jamInputFocused = false;
    await jamStore.startHostFromUi();
  }

  function handleClearJamDraft() {
    jamStore.joinCodeDraft = '';
    jamInputFocused = false;
    headerJamInputEl?.blur();
  }

  async function handleOpenMobileSearch() {
    navigationStore.clearDetails();
    searchStore.openMobileSearch();
    await tick();
    headerSearchInputEl?.focus();
  }

  function handleHeaderSearchInput(e: Event) {
    const val = (e.target as HTMLInputElement).value;
    searchStore.mobileSearchOpen = true;
    searchStore.onQueryInput(val, true);
  }

  async function handleHeaderSearchKeyDown(e: KeyboardEvent) {
    if (e.key === 'Enter') {
      e.preventDefault();
      headerSearchInputEl?.blur();
      searchStore.mobileSearchOpen = false;
      await searchStore.search();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      headerSearchInputEl?.blur();
      searchStore.closeMobileSearch();
    }
  }

  async function handleHeaderClearOrClose() {
    if (searchStore.query.length > 0 || searchStore.hasSearched) {
      searchStore.clear();
      searchStore.openMobileSearch();
      await tick();
      headerSearchInputEl?.focus();
    } else {
      headerSearchInputEl?.blur();
      searchStore.closeMobileSearch();
    }
  }

  async function checkMaximized() {
    try {
      isMaximized = await invoke<boolean>('is_window_maximized');
    } catch {
      // ignore
    }
  }

  onMount(() => {
    isMobilePlatform = isMobile();
    if (!isMobilePlatform) {
      checkMaximized();
    }
  });

  async function handleMouseDown(e: MouseEvent) {
    if (e.button === 0 && !(e.target as HTMLElement).closest('button')) {
      try {
        await invoke('start_drag');
      } catch (err) {
        console.error(err);
      }
    }
  }

  async function minimize() {
    try {
      await invoke('minimize_window');
    } catch (e) {
      console.error(e);
    }
  }

  function handleHeaderDblClick(e: MouseEvent) {
    if ((e.target as HTMLElement).closest('button')) return;
    toggleMaximize();
  }

  function handleLogoClick() {
    onGoHome?.();
  }

  async function toggleMaximize() {
    try {
      isMaximized = await invoke<boolean>('toggle_maximize_window');
    } catch (e) {
      console.error(e);
    }
  }

  async function close() {
    try {
      await invoke('close_window');
    } catch (e) {
      console.error(e);
    }
  }
</script>

<svelte:window onresize={checkMaximized} />

{#if !(transparentOverlay && isMobilePlatform)}
<!-- svelte-ignore a11y_no_static_element_interactions -->
<header
  data-tauri-drag-region={!transparentOverlay ? true : undefined}
  onmousedown={transparentOverlay ? undefined : handleMouseDown}
  ondblclick={transparentOverlay ? undefined : handleHeaderDblClick}
  class="{transparentOverlay
    ? 'absolute top-0 left-0 right-0 h-16 bg-transparent pointer-events-none'
    : 'h-12 sm:h-16 w-full bg-black relative'} border-none flex items-center justify-between select-none z-50 flex-shrink-0 cursor-default"
>
  <!-- Left: Centered Logo precisely aligned with sidebar icon column (w-12 on mobile, w-16 on desktop) -->
  <div data-tauri-drag-region={!transparentOverlay ? true : undefined} class="w-12 sm:w-16 h-full flex items-center justify-center flex-shrink-0 {transparentOverlay ? 'pointer-events-auto' : ''}">
    <button
      type="button"
      onclick={handleLogoClick}
      data-tauri-drag-region="false"
      class="w-9 h-9 sm:w-10 sm:h-10 rounded-xl flex items-center justify-center text-white hover:opacity-80 active:scale-95 transition-all duration-150 cursor-pointer bg-transparent border-none"
      title="Home"
      aria-label="Go to Home"
    >
      <Logo class="w-6 h-6 sm:w-7 sm:h-7 pointer-events-none" />
    </button>
  </div>

  {#if transparentOverlay}
    <div class="flex-1 h-full pointer-events-none"></div>
  {:else if mobileInputExpanded}
    <!-- Inline Header Search Input replacing "Search" title on the same level -->
    <div
      data-tauri-drag-region="false"
      class="flex-1 min-w-0 ml-1.5 mr-3 h-9 rounded-full bg-[#121218] border border-white/[0.1] focus-within:border-accent/50 flex items-center pl-3 pr-1.5 gap-2 transition-colors anim-header-search"
    >
      <svg class="w-4 h-4 text-neutral-400 flex-shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2">
        <path stroke-linecap="round" stroke-linejoin="round" d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
      </svg>
      <input
        bind:this={headerSearchInputEl}
        type="text"
        value={searchStore.query}
        placeholder="Search tracks, artists, albums..."
        onfocus={() => {
          navigationStore.clearDetails();
          searchStore.mobileSearchOpen = true;
        }}
        oninput={handleHeaderSearchInput}
        onkeydown={handleHeaderSearchKeyDown}
        class="flex-1 min-w-0 bg-transparent text-[13px] text-white placeholder:text-neutral-500 border-none outline-none focus:outline-none focus:ring-0 font-sans"
        aria-label="Search music"
      />
      <button
        type="button"
        onmousedown={(e) => e.preventDefault()}
        onclick={handleHeaderClearOrClose}
        class="w-7 h-7 rounded-full flex items-center justify-center text-neutral-400 hover:text-white active:scale-90 transition-all cursor-pointer flex-shrink-0"
        title={searchStore.query.length > 0 ? 'Clear search text' : 'Close search'}
        aria-label={searchStore.query.length > 0 ? 'Clear search text' : 'Close search'}
      >
        <svg class="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2.2">
          <path stroke-linecap="round" stroke-linejoin="round" d="M6 18L18 6M6 6l12 12" />
        </svg>
      </button>
    </div>
  {:else if useMobileExpJam}
    <!-- Jamming Tab Title (Smoothly collapses while typing jam code) -->
    <div
      data-tauri-drag-region
      class="flex items-center pointer-events-none overflow-hidden transition-all duration-200 {jamInputExpanded ? 'w-0 pl-0 opacity-0' : 'pl-2.5 sm:pl-6 opacity-100 flex-shrink-0'}"
    >
      <h1 class="text-[19px] sm:text-[26px] font-bold text-white tracking-tight font-sans select-none leading-none whitespace-nowrap">
        {currentTitle}
      </h1>
    </div>

    {#if !jamInputExpanded}
      <div data-tauri-drag-region class="flex-1 h-full cursor-default"></div>
    {/if}

    <!-- Morphed TopBar Jam Code Input + Icon-Only Start Button -->
    <div
      data-tauri-drag-region="false"
      class="flex items-center gap-1.5 mr-2 transition-all duration-200 {jamInputExpanded ? 'flex-1 min-w-0 ml-1' : 'flex-shrink-0'}"
    >
      <form
        onsubmit={handleHeaderJamSubmit}
        class="flex items-center rounded-full bg-[#121218] border border-white/[0.1] focus-within:border-accent/50 transition-all duration-200 overflow-hidden {jamInputExpanded ? 'flex-1 min-w-0 h-9 pl-3 pr-1 gap-1.5' : 'w-[106px] h-8 pl-2.5 pr-2 gap-1.5'}"
      >
        <svg class="w-3.5 h-3.5 text-neutral-400 flex-shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2">
          <path stroke-linecap="round" stroke-linejoin="round" d="M13.828 10.172a4 4 0 00-5.656 0l-4 4a4 4 0 105.656 5.656l1.102-1.101m-.758-4.899a4 4 0 005.656 0l4-4a4 4 0 00-5.656-5.656l-1.1 1.1" />
        </svg>
        <input
          bind:this={headerJamInputEl}
          type="text"
          maxlength="8"
          value={jamStore.joinCodeDraft}
          placeholder={jamInputExpanded ? 'Enter jam code' : 'Jam code'}
          autocapitalize="characters"
          autocorrect="off"
          spellcheck="false"
          onfocus={() => { jamInputFocused = true; }}
          onblur={() => {
            setTimeout(() => {
              if (typeof document === 'undefined' || document.activeElement !== headerJamInputEl) {
                jamInputFocused = false;
              }
            }, 90);
          }}
          oninput={handleHeaderJamInput}
          class="flex-1 min-w-0 bg-transparent text-white placeholder:text-neutral-500 placeholder:font-sans placeholder:tracking-normal placeholder:normal-case border-none outline-none focus:outline-none focus:ring-0 {jamStore.joinCodeDraft.trim() ? 'font-mono text-xs uppercase tracking-[0.18em]' : 'font-sans text-xs'}"
          aria-label="Enter jam code"
        />
        {#if jamStore.joinCodeDraft.trim()}
          <button
            type="submit"
            disabled={jamStore.isJoiningAction}
            onmousedown={(e) => e.preventDefault()}
            class="w-7 h-7 rounded-full bg-white text-black hover:bg-neutral-200 active:scale-90 disabled:opacity-40 flex items-center justify-center transition-all cursor-pointer flex-shrink-0"
            aria-label="Join Jam"
            title="Join Jam"
          >
            {#if jamStore.isJoiningAction}
              <div class="w-3.5 h-3.5 border-2 border-black border-t-transparent rounded-full animate-spin"></div>
            {:else}
              <svg class="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2.5">
                <path stroke-linecap="round" stroke-linejoin="round" d="M13.5 4.5L21 12m0 0l-7.5 7.5M21 12H3" />
              </svg>
            {/if}
          </button>
        {:else if jamInputExpanded}
          <button
            type="button"
            onmousedown={(e) => e.preventDefault()}
            onclick={handleClearJamDraft}
            class="w-7 h-7 rounded-full flex items-center justify-center text-neutral-400 hover:text-white active:scale-90 transition-all cursor-pointer flex-shrink-0"
            aria-label="Close code input"
            title="Close"
          >
            <svg class="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2.2">
              <path stroke-linecap="round" stroke-linejoin="round" d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        {/if}
      </form>

      <button
        type="button"
        onclick={handleHeaderStartJam}
        disabled={jamStore.isHostingAction}
        class="w-9 h-9 rounded-full bg-accent/15 hover:bg-accent/25 text-accent active:scale-90 disabled:opacity-50 flex items-center justify-center transition-all cursor-pointer flex-shrink-0"
        title="Start Jam"
        aria-label="Start Jam"
      >
        {#if jamStore.isHostingAction}
          <div class="w-4 h-4 border-2 border-current border-t-transparent rounded-full animate-spin"></div>
        {:else}
          <JamIcon active={false} size={18} strokeWidth={2} />
        {/if}
      </button>
    </div>
  {:else}
    <!-- Dynamic Active Tab Title (Aligned with page content left margin: x = 60px on mobile, x = 88px on desktop) -->
    <div data-tauri-drag-region class="pl-3 sm:pl-6 flex items-center pointer-events-none flex-shrink-0">
      <h1 class="text-xl sm:text-[26px] font-bold text-white tracking-tight font-sans select-none leading-none">
        {currentTitle}
      </h1>
    </div>

    <!-- Middle: Drag area spacer (padded on right for absolute window buttons on desktop) -->
    <div data-tauri-drag-region class="flex-1 h-full cursor-default {isMobilePlatform ? '' : 'pr-36'}"></div>

    {#if useMobileExpSearch}
      <!-- Right-edge Search Icon Trigger (Experimental Mobile UI) -->
      <button
        type="button"
        onclick={handleOpenMobileSearch}
        data-tauri-drag-region="false"
        class="w-10 h-10 mr-2 rounded-full flex items-center justify-center text-neutral-300 hover:text-white hover:bg-white/[0.08] active:scale-90 transition-all cursor-pointer flex-shrink-0"
        title="Search"
        aria-label="Search"
      >
        <svg class="w-[19px] h-[19px]" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2">
          <path stroke-linecap="round" stroke-linejoin="round" d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
        </svg>
      </button>
    {:else if useMobileExpPlaylists}
      <!-- Right-edge Import & New Playlist Icons (Experimental Mobile UI) -->
      <div class="flex items-center gap-1 mr-2 flex-shrink-0" data-tauri-drag-region="false">
        <button
          type="button"
          onclick={() => playlistStore.requestOpenImportModal()}
          class="w-9 h-9 rounded-full flex items-center justify-center text-neutral-300 hover:text-white hover:bg-white/[0.08] active:scale-90 transition-all cursor-pointer"
          title="Import playlist"
          aria-label="Import playlist"
        >
          <svg class="w-[19px] h-[19px] stroke-current fill-none" viewBox="0 0 24 24" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
            <polyline points="7 10 12 15 17 10" />
            <line x1="12" y1="15" x2="12" y2="3" />
          </svg>
        </button>

        <button
          type="button"
          onclick={() => playlistStore.requestToggleCreate()}
          class="w-9 h-9 rounded-full flex items-center justify-center transition-all cursor-pointer active:scale-90 {playlistStore.isCreatingUi ? 'bg-white text-black' : 'text-neutral-200 hover:text-white hover:bg-white/[0.08]'}"
          title={playlistStore.isCreatingUi ? 'Cancel new playlist' : 'New playlist'}
          aria-label={playlistStore.isCreatingUi ? 'Cancel new playlist' : 'New playlist'}
        >
          <svg class="w-5 h-5 transition-transform duration-200 {playlistStore.isCreatingUi ? 'rotate-45' : ''}" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2.1">
            <path stroke-linecap="round" stroke-linejoin="round" d="M12 5v14M5 12h14" />
          </svg>
        </button>
      </div>
    {/if}
  {/if}

  {#if !isMobilePlatform}
  <!-- Right: Window Controls (Pinned flush to top-right corner, ZERO margin from top) -->
  <div class="absolute top-0 right-0 flex items-center h-10 sm:h-11 flex-shrink-0 z-20 pointer-events-auto" data-tauri-drag-region="false">
    <!-- Minimize -->
    <button
      type="button"
      onclick={minimize}
      class="w-12 h-full flex items-center justify-center text-neutral-400 hover:text-white hover:bg-white/10 active:bg-white/15 transition-colors duration-150 cursor-pointer"
      title="Minimize"
      aria-label="Minimize"
    >
      <svg class="w-4 h-4" viewBox="0 0 16 16" fill="none" stroke="currentColor">
        <path d="M2.5 8h11" stroke-width="1.3" stroke-linecap="round" />
      </svg>
    </button>

    <!-- Maximize / Restore -->
    <button
      type="button"
      onclick={toggleMaximize}
      class="w-12 h-full flex items-center justify-center text-neutral-400 hover:text-white hover:bg-white/10 active:bg-white/15 transition-colors duration-150 cursor-pointer"
      title={isMaximized ? "Restore Down" : "Maximize"}
      aria-label={isMaximized ? "Restore Down" : "Maximize"}
    >
      {#if isMaximized}
        <!-- Restore: Double overlapping window icon -->
        <svg class="w-3.5 h-3.5" viewBox="0 0 16 16" fill="none" stroke="currentColor">
          <path
            d="M5 3.5V2.5C5 1.94772 5.44772 1.5 6 1.5H13.5C14.0523 1.5 14.5 1.94772 14.5 2.5V10C14.5 10.5523 14.0523 11 13.5 11H12.5"
            stroke-width="1.3"
            stroke-linecap="round"
            stroke-linejoin="round"
          />
          <rect x="1.5" y="4.5" width="10" height="10" rx="1.2" stroke-width="1.3" />
        </svg>
      {:else}
        <!-- Maximize: Single window / fullscreen icon -->
        <svg class="w-3.5 h-3.5" viewBox="0 0 16 16" fill="none" stroke="currentColor">
          <rect x="2.5" y="2.5" width="11" height="11" rx="1.2" stroke-width="1.3" />
        </svg>
      {/if}
    </button>

    <!-- Close -->
    <button
      type="button"
      onclick={close}
      class="w-12 h-full flex items-center justify-center text-neutral-400 hover:text-white hover:bg-[#e81123] active:bg-[#c4101f] transition-colors duration-150 cursor-pointer"
      title="Close"
      aria-label="Close"
    >
      <svg class="w-4 h-4" viewBox="0 0 16 16" fill="none" stroke="currentColor">
        <path d="M3.5 3.5l9 9M12.5 3.5l-9 9" stroke-width="1.3" stroke-linecap="round" />
      </svg>
    </button>
  </div>
  {/if}
</header>
{/if}

<style>
  @keyframes headerSearchExpand {
    from {
      opacity: 0;
      transform: translate3d(16px, 0, 0) scaleX(0.92);
    }
    to {
      opacity: 1;
      transform: translate3d(0, 0, 0) scaleX(1);
    }
  }
  .anim-header-search {
    transform-origin: right center;
    animation: headerSearchExpand 0.18s cubic-bezier(0.16, 1, 0.3, 1) forwards;
  }
</style>
