<script lang="ts">
  import { onMount } from 'svelte';
  import { jamStore } from '../jamStore.svelte';
  import { socialStore } from '../socialStore.svelte';
  import { playlistStore } from '../playlistStore.svelte';
  import { mobilePlayerMorph } from '../mobilePlayerMorph';
  import JamIcon from './JamIcon.svelte';

  type Tab = 'search' | 'liked' | 'saved' | 'playlists' | 'jam' | 'settings' | 'history' | 'now_playing';

  interface Props {
    currentTab: Tab;
    onSelectTab: (tab: Tab) => void;
    onGoHome: () => void;
    paused?: boolean;
  }

  let { currentTab, onSelectTab, onGoHome, paused = false }: Props = $props();

  let navEl = $state<HTMLElement | null>(null);

  let isPlaylistsActive = $derived(
    currentTab === 'playlists' || currentTab === 'liked' || currentTab === 'saved'
  );
  let hasFriendBadge = $derived(
    socialStore.incomingFriendRequests.length > 0 && currentTab !== 'jam'
  );
  let activeSlotIndex = $derived(
    currentTab === 'search'
      ? 0
      : isPlaylistsActive
        ? 1
        : currentTab === 'jam'
          ? 2
          : currentTab === 'settings' || currentTab === 'history'
            ? 3
            : 0
  );

  onMount(() => {
    return () => {
      mobilePlayerMorph.setBottomNavElement(null);
    };
  });

  $effect(() => {
    mobilePlayerMorph.setBottomNavElement(navEl);
  });

  function handleHomeTap() {
    if (currentTab === 'search') {
      onGoHome();
    } else {
      onSelectTab('search');
    }
  }

  function handlePlaylistsTap() {
    if (currentTab === 'playlists') {
      playlistStore.clearSelection();
    } else {
      onSelectTab('playlists');
    }
  }
</script>

<nav
  bind:this={navEl}
  aria-label="Primary"
  class="fixed bottom-0 left-0 right-0 z-[42] bg-black select-none font-sans will-change-[transform,opacity]"
  style="height: calc(3.5rem + env(safe-area-inset-bottom, 0px)); padding-bottom: env(safe-area-inset-bottom, 0px);"
>
  <!-- Subtle upward AMOLED fade scrim so floating miniplayer pops cleanly above nav -->
  <div
    aria-hidden="true"
    class="pointer-events-none absolute -top-7 left-0 right-0 h-7 bg-gradient-to-t from-black via-black/60 to-transparent"
  ></div>
  <div class="relative grid grid-cols-4 h-14 max-w-lg mx-auto px-2">
    <!-- Sliding GPU active capsule indicator -->
    <div
      aria-hidden="true"
      class="absolute top-1.5 bottom-1.5 left-2 w-[calc((100%-1rem)/4)] flex items-center justify-center pointer-events-none transition-transform duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] will-change-transform"
      style="transform: translate3d({activeSlotIndex * 100}%, 0, 0);"
    >
      <div class="w-12 h-9 rounded-2xl vibes-squircle bg-accent/14"></div>
    </div>

    <!-- 1. Home -->
    <button
      type="button"
      onclick={handleHomeTap}
      class="relative z-10 flex flex-col items-center justify-center gap-0.5 cursor-pointer active:scale-90 transition-all duration-200 {currentTab === 'search' ? 'text-accent scale-105' : 'text-neutral-500 hover:text-white'}"
      aria-label="Home"
      title="Home"
    >
      <svg class="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2">
        <path
          stroke-linecap="round"
          stroke-linejoin="round"
          d="M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6h-6v6H4a1 1 0 0 1-1-1v-9.5Z"
        />
      </svg>
    </button>

    <!-- 2. Playlists (Includes Liked Songs & Downloads inside) -->
    <button
      type="button"
      onclick={handlePlaylistsTap}
      class="relative z-10 flex flex-col items-center justify-center gap-0.5 cursor-pointer active:scale-90 transition-all duration-200 {isPlaylistsActive ? 'text-accent scale-105' : 'text-neutral-500 hover:text-white'}"
      aria-label="Playlists"
      title="Playlists"
    >
      <svg class="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2">
        <path stroke-linecap="round" stroke-linejoin="round" d="M4 6h16M4 12h16M4 18h10" />
      </svg>
    </button>

    <!-- 3. Friends / Jam -->
    <button
      type="button"
      onclick={() => onSelectTab('jam')}
      class="relative z-10 flex flex-col items-center justify-center gap-0.5 cursor-pointer active:scale-90 transition-all duration-200 overflow-visible {currentTab === 'jam' || jamStore.status === 'connected' ? 'text-accent scale-105' : 'text-neutral-500 hover:text-white'}"
      aria-label="Friends"
      title="Friends"
    >
      <div class="relative w-5 h-5 flex items-center justify-center overflow-visible">
        <JamIcon
          active={jamStore.status === 'connected'}
          {paused}
          size={20}
          strokeWidth={2}
        />
        {#if hasFriendBadge}
          <span class="absolute -top-0.5 -right-1 w-2 h-2 rounded-full bg-accent ring-2 ring-black"></span>
        {/if}
      </div>
    </button>

    <!-- 4. Settings -->
    <button
      type="button"
      onclick={() => onSelectTab('settings')}
      class="relative z-10 flex flex-col items-center justify-center gap-0.5 cursor-pointer active:scale-90 transition-all duration-200 {currentTab === 'settings' || currentTab === 'history' ? 'text-accent scale-105' : 'text-neutral-500 hover:text-white'}"
      aria-label="Settings"
      title="Settings"
    >
      <svg class="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2">
        <path
          stroke-linecap="round"
          stroke-linejoin="round"
          d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.065 2.572c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.572 1.065c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.065-2.572c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z"
        />
        <path stroke-linecap="round" stroke-linejoin="round" d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
      </svg>
    </button>
  </div>
</nav>
