<script lang="ts">
  import { untrack } from 'svelte';
  import { invoke } from '@tauri-apps/api/core';
  import { isMobile } from '../platform';
  import { player } from '../player.svelte';
  import { jamStore } from '../jamStore.svelte';
  import { navigationStore } from '../navigationStore.svelte';
  import { socialStore } from '../socialStore.svelte';
  import { artistStore } from '../artistStore.svelte';
  import { playlistStore } from '../playlistStore.svelte';
  import { likedStore } from '../likedStore.svelte';
  import { tasteProfile } from '../recommendation/tasteProfile.svelte';
  import { songContextMenu } from '../songContextMenuStore.svelte';
  import { popItem } from '../popAction';
  import { cleanArtistName } from '../utils';
  import { settings, THEMES } from '../settings.svelte';
  import { renderTasteMatchCard } from '../shareCards';
  import ShareCardModal from './ShareCardModal.svelte';
  import TrackImage from './TrackImage.svelte';
  import PlayingEqualizer from './PlayingEqualizer.svelte';
  import BackIcon from './BackIcon.svelte';
  import GhostSkeletons from './GhostSkeletons.svelte';
  import type {
    FriendItem,
    FriendProfileData,
    ShowcasePlaylist,
    Song,
  } from '../types';

  interface Props {
    sub: string;
    initialFriend?: FriendItem;
  }

  let { sub, initialFriend }: Props = $props();

  let profileData = $state<FriendProfileData | null>(null);
  let isLoading = $state<boolean>(true);
  let errorMsg = $state<string | null>(null);
  let showAllTopSongs = $state<boolean>(false);
  let showAllRecent = $state<boolean>(false);
  let selectedPlaylist = $state<ShowcasePlaylist | null>(null);
  let savingPlaylistId = $state<string | null>(null);
  let savedPlaylistIds = $state<Set<string>>(new Set());
  let isMobileView = $state<boolean>(isMobile());
  let stickyHeaderEl = $state<HTMLDivElement | null>(null);
  let stickyTitleEl = $state<HTMLDivElement | null>(null);
  let heroBackdropEl = $state<HTMLDivElement | null>(null);
  let matchShareOpen = $state(false);
  let matchShareBlob = $state<Blob | null>(null);
  let matchShareGenerating = $state(false);

  async function openTasteMatchCard() {
    if (!tasteMatch) return;
    matchShareBlob = null;
    matchShareGenerating = true;
    matchShareOpen = true;
    try {
      const accentHex = THEMES.find((t) => t.id === settings.accentTheme)?.bg ?? '#a855f7';
      matchShareBlob = await renderTasteMatchCard({
        selfName: socialStore.displayName || 'You',
        selfAvatar: socialStore.avatarUrl || '',
        friendName: displayName,
        friendAvatar: avatarUrl,
        accentHex,
        percent: tasteMatch.percent,
        sharedArtists: tasteMatch.sharedArtists,
        sharedCount: tasteMatch.sharedCount,
      });
    } catch {
      navigationStore.showToastNotification('Could not render match card', 1500, 'error');
      matchShareOpen = false;
    } finally {
      matchShareGenerating = false;
    }
  }

  function handleProfileScroll(e: Event) {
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
      // ignore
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

  function fetchProfile(force = false) {
    const id = sub;
    if (!id) return;
    errorMsg = null;

    if (!force) {
      const cached = navigationStore.getCachedFriendProfile(id);
      if (cached) {
        profileData = cached;
        isLoading = false;
        return;
      }
      profileData = null;
    }

    isLoading = true;
    navigationStore
      .loadFriendProfile(id, force)
      .then((res) => {
        if (sub !== id) return;
        profileData = res;
        if (selectedPlaylist) {
          selectedPlaylist = res.playlists.find((p) => p.id === selectedPlaylist?.id) ?? null;
        }
      })
      .catch((e) => {
        if (sub !== id) return;
        console.error('[FriendView] load failed:', e);
        errorMsg = e instanceof Error ? e.message : 'Could not load friend profile.';
      })
      .finally(() => {
        if (sub === id) isLoading = false;
      });
  }

  $effect(() => {
    const id = sub;
    if (!id) return;
    selectedPlaylist = null;
    showAllTopSongs = false;
    showAllRecent = false;
    untrack(() => fetchProfile(false));
  });

  let liveFriendItem = $derived(
    socialStore.friends.find((f) => f.sub === sub) ?? initialFriend
  );

  let displayName = $derived(
    profileData?.friend.displayName || liveFriendItem?.displayName || 'Friend'
  );
  let friendCode = $derived(
    profileData?.friend.friendCode || liveFriendItem?.friendCode || ''
  );
  let avatarUrl = $derived(
    profileData?.friend.picture || liveFriendItem?.picture || ''
  );

  let livePresence = $derived(
    liveFriendItem?.presence ?? profileData?.presence
  );
  let isOnline = $derived(Boolean(livePresence?.online));
  let isGhost = $derived(
    isOnline
      ? Boolean(livePresence?.ghostMode)
      : Boolean(profileData?.isGhost)
  );
  let liveSong = $derived(
    !isGhost && isOnline ? (livePresence?.song ?? null) : null
  );

  let hasRequestedJoin = $derived(socialStore.outgoingJoinTargets.has(sub));
  let hasInvitedJam = $derived(socialStore.outgoingInviteTargets.has(sub));
  let inSameJam = $derived(
    Boolean(
      jamStore.status === 'connected' &&
        livePresence?.jamCode &&
        livePresence.jamCode === jamStore.roomCode
    )
  );

  let tasteMatch = $derived.by(() => {
    if (!profileData || !profileData.shareProfile) return null;
    const friendArtists = new Map<string, string>();
    for (const a of profileData.stats.topArtists) {
      const k = cleanArtistName(a.name).toLowerCase();
      if (k && k !== 'unknown artist') friendArtists.set(k, cleanArtistName(a.name));
    }
    for (const a of profileData.pinnedArtists) {
      const k = cleanArtistName(a.name).toLowerCase();
      if (k && !friendArtists.has(k)) friendArtists.set(k, cleanArtistName(a.name));
    }
    for (const entry of profileData.topSongs) {
      const k = cleanArtistName(entry.song.artist).toLowerCase();
      if (k && k !== 'unknown artist' && !friendArtists.has(k)) {
        friendArtists.set(k, cleanArtistName(entry.song.artist));
      }
    }

    const myArtists = new Set<string>();
    for (const aff of Object.values(tasteProfile.artistAffinities)) {
      const k = cleanArtistName(aff.artist).toLowerCase();
      if (k) myArtists.add(k);
    }
    for (const p of artistStore.pinnedArtists) {
      const k = cleanArtistName(p.name).toLowerCase();
      if (k) myArtists.add(k);
    }
    for (const s of likedStore.songs) {
      const k = cleanArtistName(s.artist).toLowerCase();
      if (k && k !== 'unknown artist') myArtists.add(k);
    }
    for (const h of tasteProfile.history.slice(0, 60)) {
      const k = cleanArtistName(h.song.artist).toLowerCase();
      if (k && k !== 'unknown artist') myArtists.add(k);
    }

    const friendSongIds = new Set(profileData.topSongs.map((t) => t.song.id));
    for (const item of profileData.recentlyPlayed) friendSongIds.add(item.song.id);
    const mySongIds = new Set<string>([
      ...likedStore.songs.map((s) => s.id),
      ...Object.keys(tasteProfile.playCounts),
    ]);

    if (friendArtists.size === 0 || myArtists.size === 0) return null;

    const sharedArtists: string[] = [];
    for (const [k, label] of friendArtists) {
      if (myArtists.has(k)) sharedArtists.push(label);
    }
    let sharedSongs = 0;
    for (const id of friendSongIds) {
      if (mySongIds.has(id)) sharedSongs += 1;
    }

    const artistDenom = Math.min(friendArtists.size, myArtists.size, 14) || 1;
    const artistRatio = Math.min(1, sharedArtists.length / artistDenom);
    const songBonus = Math.min(0.22, sharedSongs * 0.045);
    const basePct = sharedArtists.length > 0 || sharedSongs > 0
      ? Math.round(Math.min(99, Math.max(24, 28 + artistRatio * 62 + songBonus * 100)))
      : 12;

    return {
      percent: basePct,
      sharedArtists: sharedArtists.slice(0, 3),
      sharedCount: sharedArtists.length,
    };
  });

  function formatDurationTotal(seconds: number): string {
    if (!seconds || seconds < 60) return seconds > 0 ? `${seconds}s` : '0m';
    const mins = Math.round(seconds / 60);
    if (mins < 60) return `${mins}m`;
    const hours = Math.floor(mins / 60);
    const rem = mins % 60;
    return rem > 0 ? `${hours}h ${rem}m` : `${hours}h`;
  }

  function formatRelativeTime(tsMs: number): string {
    if (!tsMs) return '';
    const diffSec = Math.max(0, Math.floor((Date.now() - tsMs) / 1000));
    if (diffSec < 60) return 'just now';
    if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
    if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
    return `${Math.floor(diffSec / 86400)}d ago`;
  }

  function playSongList(songs: Song[], startIndex: number, title: string) {
    if (songs.length === 0) return;
    player.play(songs[startIndex] || songs[0], { type: 'search', title, songs }, startIndex);
  }

  function playTopSongs(startIndex = 0) {
    const songs = (profileData?.topSongs || []).map((t) => t.song);
    if (songs.length > 0) {
      playSongList(songs, startIndex, `${displayName} • Top Songs`);
    } else if (liveSong) {
      playSongList([liveSong], 0, `${displayName} • Live`);
    }
  }

  function shuffleTopSongs() {
    const songs = (profileData?.topSongs || []).map((t) => t.song);
    if (songs.length === 0) return;
    const shuffled = [...songs].sort(() => Math.random() - 0.5);
    playSongList(shuffled, 0, `${displayName} • Shuffle`);
  }

  function getJamActionFriend(): FriendItem {
    return (
      liveFriendItem ?? {
        sub,
        friendCode,
        displayName,
        picture: avatarUrl,
        isGuest: Boolean(profileData?.friend.isGuest),
        presence: livePresence ?? {
          online: false,
          song: null,
          isPlaying: false,
          jamCode: null,
          updatedAt: 0,
        },
      }
    );
  }

  async function handleSavePlaylistCopy(pl: ShowcasePlaylist) {
    if (savingPlaylistId || pl.tracks.length === 0) return;
    savingPlaylistId = pl.id;
    try {
      const saved = await playlistStore.saveShowcasePlaylistCopy(pl, displayName);
      if (saved) {
        savedPlaylistIds = new Set([...savedPlaylistIds, pl.id]);
      }
    } finally {
      savingPlaylistId = null;
    }
  }
</script>

<div
  onscroll={handleProfileScroll}
  class="flex-1 h-full overflow-y-auto overflow-x-hidden pb-32 exp-scroll-pb bg-black flex flex-col font-sans select-none relative"
>
  <!-- Floating Full-Bleed Top Bar (Occupies status bar / desktop titlebar seamlessly) -->
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div
    bind:this={stickyHeaderEl}
    data-tauri-drag-region={!isMobileView ? true : undefined}
    onmousedown={handleTopDragMouseDown}
    ondblclick={handleTopDragDblClick}
    class="sticky top-0 z-30 w-full -mb-[calc(3.5rem+env(safe-area-inset-top,0px))] sm:-mb-16 transition-[backdrop-filter] duration-150 cursor-default"
    style="padding-top: {isMobileView ? 'env(safe-area-inset-top, 0px)' : '0px'};"
  >
    <div class="h-14 sm:h-16 px-4 sm:px-6 md:px-8 {isMobileView ? '' : 'pr-40'} flex items-center justify-between gap-3">
      <button
        type="button"
        data-tauri-drag-region="false"
        onclick={() => navigationStore.popDetail()}
        class="flex items-center gap-1.5 h-9 pl-2.5 pr-3.5 rounded-full text-xs font-medium text-neutral-100 hover:text-white bg-black/50 hover:bg-black/68 backdrop-blur-xl shadow-[0_6px_20px_rgba(0,0,0,0.45)] transition-all cursor-pointer active:scale-95 flex-shrink-0"
      >
        <BackIcon size={17} strokeWidth={2.1} />
        <span>Back</span>
      </button>

      <div
        bind:this={stickyTitleEl}
        class="flex items-center gap-2 min-w-0 max-w-[46%] opacity-0 pointer-events-none will-change-[opacity,transform]"
      >
        {#if !isGhost && isOnline}
          <span class="w-1.5 h-1.5 rounded-full bg-emerald-400 flex-shrink-0"></span>
        {/if}
        <span class="text-sm font-semibold text-white tracking-tight truncate">{displayName}</span>
        {#if friendCode}
          <span class="hidden sm:inline text-[10px] font-mono text-neutral-400">#{friendCode}</span>
        {/if}
      </div>

      <button
        type="button"
        data-tauri-drag-region="false"
        onclick={() => fetchProfile(true)}
        disabled={isLoading}
        class="flex items-center gap-1.5 h-9 px-3.5 rounded-full text-xs font-medium bg-black/50 hover:bg-black/68 backdrop-blur-xl text-neutral-100 hover:text-white shadow-[0_6px_20px_rgba(0,0,0,0.4)] transition-all cursor-pointer active:scale-95 disabled:opacity-50 flex-shrink-0"
        title="Refresh friend profile"
        aria-label="Refresh friend profile"
      >
        <svg class="w-3.5 h-3.5 {isLoading ? 'animate-spin text-accent' : ''}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8" />
          <path d="M21 3v5h-5" />
        </svg>
        <span class="hidden sm:inline">Refresh</span>
      </button>
    </div>
  </div>

  <!-- Full-Bleed Atmospheric Profile Hero Stage (Extends to y = 0 behind TopBar & Status Bar) -->
  <section class="relative w-full overflow-hidden px-4 sm:px-6 md:px-8 pt-[calc(env(safe-area-inset-top,0px)+4.5rem)] sm:pt-24 pb-7">
    <!-- Multi-Layered Ambient Backdrop -->
    <div bind:this={heroBackdropEl} class="absolute inset-0 pointer-events-none will-change-transform overflow-hidden">
      {#if liveSong?.thumb}
        <div class="absolute inset-0">
          <TrackImage
            src={liveSong.thumb}
            songId={liveSong.id}
            alt=""
            highQuality
            eager
            class="w-full h-full object-cover object-center scale-125 blur-3xl opacity-50 saturate-150"
          />
        </div>
        <div
          class="absolute inset-0 opacity-30"
          style="mask-image: radial-gradient(ellipse 85% 92% at 65% 24%, rgba(0,0,0,0.95) 0%, rgba(0,0,0,0.4) 48%, transparent 78%); -webkit-mask-image: radial-gradient(ellipse 85% 92% at 65% 24%, rgba(0,0,0,0.95) 0%, rgba(0,0,0,0.4) 48%, transparent 78%);"
        >
          <TrackImage
            src={liveSong.thumb}
            songId={liveSong.id}
            alt=""
            highQuality
            eager
            class="w-full h-full object-cover object-center"
          />
        </div>
      {:else if avatarUrl}
        <div class="absolute inset-0">
          <img
            src={avatarUrl}
            alt=""
            referrerpolicy="no-referrer"
            class="w-full h-full object-cover object-center scale-125 blur-3xl opacity-45 saturate-150"
          />
        </div>
        <div
          class="absolute inset-0 opacity-28"
          style="mask-image: radial-gradient(ellipse 85% 92% at 65% 24%, rgba(0,0,0,0.95) 0%, rgba(0,0,0,0.4) 48%, transparent 78%); -webkit-mask-image: radial-gradient(ellipse 85% 92% at 65% 24%, rgba(0,0,0,0.95) 0%, rgba(0,0,0,0.4) 48%, transparent 78%);"
        >
          <img
            src={avatarUrl}
            alt=""
            referrerpolicy="no-referrer"
            class="w-full h-full object-cover object-center"
          />
        </div>
      {/if}
      <div class="absolute inset-0 bg-[radial-gradient(ellipse_at_top_left,var(--accent-glow),transparent_64%)]"></div>
      {#if isOnline && !isGhost}
        <div class="absolute inset-0 bg-[radial-gradient(ellipse_at_top_right,rgba(52,211,153,0.16),transparent_60%)]"></div>
      {:else}
        <div class="absolute inset-0 bg-[radial-gradient(ellipse_at_top_right,var(--accent-subtle),transparent_58%)]"></div>
      {/if}
      <div class="absolute inset-0 bg-gradient-to-b from-black/25 via-black/60 to-black"></div>
    </div>

    <!-- Foreground Profile Hero Header -->
    <div class="relative z-10 flex flex-col sm:flex-row sm:items-end gap-5 sm:gap-7">
      <div class="relative flex-shrink-0 self-start">
        <div class="w-28 h-28 sm:w-36 sm:h-36 rounded-full overflow-hidden bg-[#111115] {isOnline && !isGhost ? 'shadow-[0_0_40px_rgba(52,211,153,0.32)]' : 'shadow-[0_24px_60px_rgba(0,0,0,0.9)]'} flex items-center justify-center">
          {#if avatarUrl}
            <img
              src={avatarUrl}
              alt={displayName}
              referrerpolicy="no-referrer"
              class="w-full h-full object-cover"
            />
          {:else}
            <span class="text-3xl sm:text-4xl font-bold text-neutral-300 uppercase">
              {(displayName || 'F').slice(0, 1)}
            </span>
          {/if}
        </div>
        <span
          class="absolute bottom-1.5 right-1.5 w-4 h-4 rounded-full ring-[3px] ring-black {isGhost ? 'bg-neutral-400' : isOnline ? 'bg-emerald-400' : 'bg-neutral-600'}"
          title={isGhost ? 'Ghost Mode' : isOnline ? 'Online' : 'Offline'}
        ></span>
      </div>

      <div class="flex flex-col gap-2.5 min-w-0 flex-1">
        <div class="flex items-center gap-2 flex-wrap">
          <span class="text-[10px] font-mono tracking-widest uppercase px-2.5 py-0.5 rounded-full bg-white/[0.12] backdrop-blur-md text-neutral-100">
            Friend
          </span>
          {#if friendCode}
            <span class="text-xs text-neutral-300/80 font-mono">#{friendCode}</span>
          {/if}
          {#if isGhost}
            <span class="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-white/[0.1] backdrop-blur-md text-neutral-200 text-[10px] font-medium">
              Ghost Mode
            </span>
          {:else if isOnline}
            <span class="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-emerald-500/20 backdrop-blur-md text-emerald-300 text-[10px] font-medium">
              <span class="w-1.5 h-1.5 rounded-full bg-emerald-400"></span>
              Live
            </span>
          {/if}
          {#if tasteMatch}
            <button
              type="button"
              onclick={openTasteMatchCard}
              class="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-accent/20 hover:bg-accent/30 backdrop-blur-md text-accent text-[10px] font-semibold transition-all cursor-pointer active:scale-95"
              title="Share Taste Match story card"
            >
              <span>{tasteMatch.percent}% Match</span>
              <svg class="w-2.5 h-2.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round">
                <path d="M4 12v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8"></path>
                <polyline points="16 6 12 2 8 6"></polyline>
                <line x1="12" y1="2" x2="12" y2="15"></line>
              </svg>
            </button>
          {/if}
        </div>

        <h1 class="text-3xl sm:text-5xl font-bold text-white tracking-tight leading-[1.06] drop-shadow-[0_6px_24px_rgba(0,0,0,0.65)]">
          {displayName}
        </h1>

        {#if tasteMatch && tasteMatch.sharedArtists.length > 0}
          <p class="text-xs text-neutral-300/85 truncate drop-shadow">
            Both listen to <span class="text-white font-medium">{tasteMatch.sharedArtists.join(', ')}</span>{#if tasteMatch.sharedCount > tasteMatch.sharedArtists.length} +{tasteMatch.sharedCount - tasteMatch.sharedArtists.length} more{/if}
          </p>
        {/if}

        <!-- Action Buttons Row -->
        <div class="flex items-center gap-2.5 pt-1 flex-wrap">
          {#if (profileData?.topSongs && profileData.topSongs.length > 0) || liveSong}
            <button
              type="button"
              onclick={() => playTopSongs(0)}
              class="px-5 py-2.5 rounded-full bg-accent text-accent-contrast text-xs font-semibold flex items-center gap-2 cursor-pointer hover:opacity-90 active:scale-95 transition-all shadow-[0_8px_24px_rgba(0,0,0,0.45)]"
            >
              <svg class="w-3.5 h-3.5 fill-current" viewBox="0 0 24 24">
                <path d="M8 5v14l11-7z" />
              </svg>
              {profileData?.topSongs?.length ? 'Play Top Songs' : 'Play Live Track'}
            </button>

            {#if profileData?.topSongs && profileData.topSongs.length > 1}
              <button
                type="button"
                onclick={shuffleTopSongs}
                class="p-2.5 rounded-full bg-white/[0.12] hover:bg-white/[0.2] backdrop-blur-md text-neutral-100 hover:text-white transition-all cursor-pointer active:scale-95"
                title="Shuffle friend's top songs"
                aria-label="Shuffle friend's top songs"
              >
                <svg class="w-4 h-4 stroke-current" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                  <path d="M2 18h1.4c1.3 0 2.5-.6 3.3-1.7l6.1-8.6c.7-1.1 2-1.7 3.3-1.7H22"/>
                  <path d="m18 2 4 4-4 4"/>
                  <path d="M2 6h1.4c1.3 0 2.5.6 3.3 1.7l2.8 4"/>
                  <path d="m15.5 13.7 1.3 1.8c.7 1.1 2 1.7 3.3 1.7H22"/>
                  <path d="m18 14 4 4-4 4"/>
                </svg>
              </button>
            {/if}
          {/if}

          {#if inSameJam}
            <span class="px-3.5 py-2 rounded-full bg-accent/18 backdrop-blur-md text-accent text-xs font-medium">
              In Jam Together
            </span>
          {:else if isOnline}
            <button
              type="button"
              onclick={() => socialStore.inviteFriendToJam(getJamActionFriend())}
              disabled={hasInvitedJam}
              class="px-4 py-2 rounded-full text-xs font-medium transition-all cursor-pointer active:scale-95 {hasInvitedJam
                ? 'bg-white/[0.06] text-neutral-400 backdrop-blur-md'
                : 'bg-white text-black hover:bg-neutral-200 shadow-[0_8px_24px_rgba(0,0,0,0.35)]'}"
            >
              {hasInvitedJam ? 'Invited' : 'Invite to Jam'}
            </button>
            {#if jamStore.status !== 'connected'}
              <button
                type="button"
                onclick={() => socialStore.requestJoinFriend(getJamActionFriend())}
                disabled={hasRequestedJoin}
                class="px-4 py-2 rounded-full text-xs font-medium transition-all cursor-pointer active:scale-95 backdrop-blur-md {hasRequestedJoin
                  ? 'bg-white/[0.06] text-neutral-400'
                  : 'bg-white/[0.12] text-white hover:bg-white/[0.2]'}"
              >
                {hasRequestedJoin ? 'Requested' : 'Join Jam'}
              </button>
            {/if}
          {/if}
        </div>
      </div>
    </div>
  </section>

  <!-- Main Content Body -->
  <div class="px-4 sm:px-6 md:px-8 flex flex-col gap-6 pt-2">

  <!-- Live Listening Banner (if online and sharing listening status) -->
  {#if liveSong}
    <div
      role="button"
      tabindex="0"
      use:songContextMenu={liveSong}
      onpointerenter={() => player.prefetchStream(liveSong!)}
      onclick={() => playSongList([liveSong!], 0, `${displayName} • Live`)}
      onkeydown={(e) => { if (e.key === 'Enter') playSongList([liveSong!], 0, `${displayName} • Live`); }}
      class="flex items-center justify-between gap-4 p-3.5 sm:p-4 rounded-2xl bg-gradient-to-r from-[#15151d] via-[#101016] to-[#0a0a0e] hover:from-[#1b1b25] transition-all cursor-pointer group shadow-[0_12px_32px_rgba(0,0,0,0.5)]"
    >
      <div class="flex items-center gap-3.5 min-w-0 flex-1">
        <div class="w-14 h-14 rounded-xl overflow-hidden bg-neutral-900 flex-shrink-0 relative shadow-lg">
          <TrackImage src={liveSong.thumb} songId={liveSong.id} alt={liveSong.title} eager class="w-full h-full object-cover" />
        </div>
        <div class="flex flex-col min-w-0 flex-1">
          <div class="flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wider text-accent">
            <PlayingEqualizer isPlaying={Boolean(livePresence?.isPlaying)} />
            <span>{livePresence?.isPlaying ? 'Listening Now' : 'Paused Track'}</span>
            {#if livePresence?.jamCode}
              <span class="px-1.5 py-0.2 rounded bg-accent/15 text-accent">Jam</span>
            {/if}
          </div>
          <span class="text-sm sm:text-base font-semibold text-white truncate group-hover:text-accent transition-colors mt-0.5">
            {liveSong.title}
          </span>
          <span class="text-xs text-neutral-400 truncate">{liveSong.artist}</span>
        </div>
      </div>

      <span class="px-3.5 py-1.5 rounded-full bg-white/[0.08] group-hover:bg-accent group-hover:text-accent-contrast text-xs font-medium text-white transition-all flex-shrink-0">
        Play
      </span>
    </div>
  {/if}

  <!-- Body Content States -->
  {#if isLoading && !profileData}
    <GhostSkeletons variant="friend_body" />
  {:else if errorMsg && !profileData}
    <div class="py-14 flex flex-col items-center justify-center gap-3 text-center rounded-2xl bg-white/[0.03]">
      <p class="text-sm text-neutral-400">{errorMsg}</p>
      <button
        type="button"
        onclick={() => fetchProfile(true)}
        class="px-4 py-1.5 rounded-full bg-white/[0.08] hover:bg-white/[0.14] text-xs text-white cursor-pointer"
      >
        Retry
      </button>
    </div>
  {:else if profileData}
    {#if !profileData.shareProfile}
      <div class="py-14 px-6 flex flex-col items-center justify-center gap-2 text-center rounded-2xl bg-white/[0.03]">
        <div class="w-11 h-11 rounded-full bg-white/[0.06] flex items-center justify-center text-neutral-400 mb-1">
          <svg class="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
            <rect width="18" height="11" x="3" y="11" rx="2" ry="2" />
            <path d="M7 11V7a5 5 0 0 1 10 0v4" />
          </svg>
        </div>
        <h2 class="text-sm font-semibold text-white">Listening Showcase Private</h2>
        <p class="text-xs text-neutral-500 max-w-xs">
          {displayName} keeps their top songs, playlists, and pinned artists private in Settings.
        </p>
      </div>
    {:else}
      <!-- Minimalist Listening Stats Strip -->
      {#if profileData.stats.totalPlays > 0 || profileData.stats.totalSecondsAllTime > 0}
        <div class="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
          <div class="p-3.5 rounded-2xl bg-white/[0.045] flex flex-col gap-1">
            <span class="text-[10px] font-mono uppercase tracking-wider text-neutral-500">This Week</span>
            <span class="text-lg font-bold text-white tracking-tight">{formatDurationTotal(profileData.stats.totalSecondsWeek)}</span>
          </div>
          <div class="p-3.5 rounded-2xl bg-white/[0.045] flex flex-col gap-1">
            <span class="text-[10px] font-mono uppercase tracking-wider text-neutral-500">All-Time</span>
            <span class="text-lg font-bold text-white tracking-tight">{formatDurationTotal(profileData.stats.totalSecondsAllTime)}</span>
          </div>
          <div class="p-3.5 rounded-2xl bg-white/[0.045] flex flex-col gap-1">
            <span class="text-[10px] font-mono uppercase tracking-wider text-neutral-500">Tracked Plays</span>
            <span class="text-lg font-bold text-white tracking-tight">{profileData.stats.totalPlays.toLocaleString()}</span>
          </div>
          <div class="p-3.5 rounded-2xl bg-white/[0.045] flex flex-col gap-1">
            <span class="text-[10px] font-mono uppercase tracking-wider text-neutral-500">Artists Heard</span>
            <span class="text-lg font-bold text-white tracking-tight">{profileData.stats.uniqueArtists.toLocaleString()}</span>
          </div>
        </div>
      {/if}

      <!-- On Heavy Rotation (Top Songs) -->
      {#if profileData.topSongs.length > 0}
        {@const visibleTop = showAllTopSongs ? profileData.topSongs : profileData.topSongs.slice(0, 6)}
        <section class="flex flex-col gap-2">
          <div class="flex items-center justify-between">
            <h2 class="text-base sm:text-lg font-bold text-white tracking-tight">On Heavy Rotation</h2>
            {#if profileData.topSongs.length > 6}
              <button
                type="button"
                onclick={() => { showAllTopSongs = !showAllTopSongs; }}
                class="text-xs font-medium text-neutral-400 hover:text-accent transition-colors cursor-pointer"
              >
                {showAllTopSongs ? 'Show less' : `Show all (${profileData.topSongs.length})`}
              </button>
            {/if}
          </div>

          <div class="flex flex-col gap-1">
            {#each visibleTop as entry, i (`top_${entry.song.id}_${i}`)}
              {@const song = entry.song}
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

                <span class="px-2 py-0.5 rounded-full bg-white/[0.05] text-[10px] font-mono text-neutral-400 flex-shrink-0">
                  {entry.playCount}×
                </span>
              </div>
            {/each}
          </div>
        </section>
      {/if}

      <!-- Pinned Artists Shelf -->
      {#if profileData.pinnedArtists.length > 0}
        <section class="flex flex-col gap-3">
          <div class="flex items-center justify-between">
            <h2 class="text-base sm:text-lg font-bold text-white tracking-tight">Pinned Artists</h2>
            <span class="text-xs font-mono text-neutral-500">{profileData.pinnedArtists.length}</span>
          </div>
          <div class="flex gap-3.5 overflow-x-auto pb-2 -mx-4 px-4 sm:mx-0 sm:px-0">
            {#each profileData.pinnedArtists as artist (artist.browseId)}
              <button
                type="button"
                onpointerenter={() => navigationStore.prefetchArtist(artist.browseId)}
                onclick={() => navigationStore.openArtist(artist.browseId, { name: artist.name, thumb: artist.thumb })}
                class="w-24 sm:w-28 flex-shrink-0 flex flex-col items-center text-center gap-2 p-2 rounded-2xl hover:bg-white/[0.05] active:scale-[0.98] transition-all cursor-pointer group"
              >
                <div class="w-20 h-20 sm:w-24 sm:h-24 rounded-full overflow-hidden bg-neutral-900">
                  <TrackImage src={artist.thumb} alt={artist.name} class="w-full h-full object-cover group-hover:scale-105 transition-transform duration-300" />
                </div>
                <span class="text-xs font-semibold text-white truncate w-full group-hover:text-accent transition-colors">
                  {artist.name}
                </span>
              </button>
            {/each}
          </div>
        </section>
      {/if}

      <!-- Playlists Shelf + Expandable Track Inspector -->
      {#if profileData.playlists.length > 0}
        <section class="flex flex-col gap-3">
          <div class="flex items-center justify-between">
            <h2 class="text-base sm:text-lg font-bold text-white tracking-tight">Playlists</h2>
            <span class="text-xs font-mono text-neutral-500">{profileData.playlists.length}</span>
          </div>

          <div class="flex gap-3.5 overflow-x-auto pb-2 -mx-4 px-4 sm:mx-0 sm:px-0">
            {#each profileData.playlists as pl (pl.id)}
              {@const isSelected = selectedPlaylist?.id === pl.id}
              <button
                type="button"
                onclick={() => {
                  selectedPlaylist = isSelected ? null : pl;
                }}
                class="w-36 sm:w-44 flex-shrink-0 flex flex-col gap-2 text-left p-2 rounded-2xl transition-all cursor-pointer group {isSelected
                  ? 'bg-accent/18 shadow-[0_8px_24px_rgba(0,0,0,0.5)]'
                  : 'hover:bg-white/[0.05]'}"
              >
                <div class="w-full aspect-square rounded-xl overflow-hidden bg-neutral-900 relative">
                  {#if pl.coverThumb}
                    <TrackImage src={pl.coverThumb} alt={pl.name} class="w-full h-full object-cover group-hover:scale-105 transition-transform duration-300" />
                  {:else}
                    <div class="w-full h-full flex items-center justify-center text-neutral-600 text-xs font-mono">
                      Playlist
                    </div>
                  {/if}
                </div>
                <div class="flex flex-col min-w-0">
                  <span class="text-xs sm:text-sm font-semibold truncate {isSelected ? 'text-accent' : 'text-white group-hover:text-accent'} transition-colors">
                    {pl.name}
                  </span>
                  <span class="text-[11px] text-neutral-500 truncate">
                    {pl.songCount} {pl.songCount === 1 ? 'track' : 'tracks'}
                  </span>
                </div>
              </button>
            {/each}
          </div>

          {#if selectedPlaylist}
            {@const pl = selectedPlaylist}
            {@const isCopied = savedPlaylistIds.has(pl.id)}
            <div class="p-4 rounded-2xl bg-[#0e0e14]/90 shadow-[0_14px_36px_rgba(0,0,0,0.65)] flex flex-col gap-3">
              <div class="flex items-center justify-between gap-3 flex-wrap">
                <div class="flex flex-col min-w-0">
                  <span class="text-sm font-bold text-white truncate">{pl.name}</span>
                  <span class="text-[11px] text-neutral-400">
                    {pl.tracks.length} tracks synced • by {displayName}
                  </span>
                </div>
                <div class="flex items-center gap-2">
                  {#if pl.tracks.length > 0}
                    <button
                      type="button"
                      onclick={() => playSongList(pl.tracks, 0, `${displayName} • ${pl.name}`)}
                      class="px-3.5 py-1.5 rounded-full bg-accent text-accent-contrast text-xs font-semibold cursor-pointer hover:opacity-90 active:scale-95 transition-all"
                    >
                      Play All
                    </button>
                    <button
                      type="button"
                      onclick={() => handleSavePlaylistCopy(pl)}
                      disabled={savingPlaylistId === pl.id || isCopied}
                      class="px-3.5 py-1.5 rounded-full text-xs font-medium transition-all cursor-pointer active:scale-95 {isCopied
                        ? 'bg-emerald-500/18 text-emerald-300'
                        : 'bg-white/[0.08] text-white hover:bg-white/[0.15]'}"
                    >
                      {savingPlaylistId === pl.id ? 'Saving...' : isCopied ? 'Saved' : 'Save Copy'}
                    </button>
                  {/if}
                  <button
                    type="button"
                    onclick={() => { selectedPlaylist = null; }}
                    class="w-7 h-7 rounded-full bg-white/[0.05] hover:bg-white/[0.12] text-neutral-400 hover:text-white flex items-center justify-center cursor-pointer"
                    aria-label="Close playlist preview"
                  >
                    <svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                      <path stroke-linecap="round" stroke-linejoin="round" d="M6 18L18 6M6 6l12 12" />
                    </svg>
                  </button>
                </div>
              </div>

              {#if pl.tracks.length > 0}
                <div class="flex flex-col gap-0.5 max-h-72 overflow-y-auto pr-1">
                  {#each pl.tracks as song, idx (`${pl.id}_${song.id}_${idx}`)}
                    <div
                      role="button"
                      tabindex="0"
                      use:songContextMenu={song}
                      onpointerenter={() => player.prefetchStream(song)}
                      onclick={() => playSongList(pl.tracks, idx, `${displayName} • ${pl.name}`)}
                      onkeydown={(e) => { if (e.key === 'Enter') playSongList(pl.tracks, idx, `${displayName} • ${pl.name}`); }}
                      class="flex items-center justify-between gap-3 px-2 py-1.5 rounded-xl hover:bg-white/[0.05] cursor-pointer group {player.currentSong?.id === song.id ? 'bg-accent/15' : ''}"
                    >
                      <div class="flex items-center gap-2.5 min-w-0 flex-1">
                        <span class="w-5 text-center text-[11px] font-mono text-neutral-500 flex-shrink-0">{idx + 1}</span>
                        <div class="w-9 h-9 rounded-md overflow-hidden bg-neutral-900 flex-shrink-0">
                          <TrackImage src={song.thumb} songId={song.id} alt={song.title} class="w-full h-full object-cover" />
                        </div>
                        <div class="flex flex-col min-w-0 flex-1">
                          <span class="text-xs sm:text-sm font-medium truncate {player.currentSong?.id === song.id ? 'text-accent' : 'text-white'}">{song.title}</span>
                          <span class="text-[11px] text-neutral-400 truncate">{song.artist}</span>
                        </div>
                      </div>
                      {#if song.duration}
                        <span class="text-[11px] font-mono text-neutral-500 flex-shrink-0">{song.duration}</span>
                      {/if}
                    </div>
                  {/each}
                </div>
              {:else}
                <p class="text-xs text-neutral-500 py-3">This playlist has no tracks yet.</p>
              {/if}
            </div>
          {/if}
        </section>
      {/if}

      <!-- Saved Albums Shelf -->
      {#if profileData.savedAlbums.length > 0}
        <section class="flex flex-col gap-3">
          <div class="flex items-center justify-between">
            <h2 class="text-base sm:text-lg font-bold text-white tracking-tight">Saved Albums</h2>
            <span class="text-xs font-mono text-neutral-500">{profileData.savedAlbums.length}</span>
          </div>
          <div class="flex gap-3.5 overflow-x-auto pb-2 -mx-4 px-4 sm:mx-0 sm:px-0">
            {#each profileData.savedAlbums as album (album.browseId)}
              <button
                type="button"
                onpointerenter={() => navigationStore.prefetchAlbum(album.browseId)}
                onclick={() => navigationStore.openAlbum(album.browseId, { title: album.title, artist: album.artist, thumb: album.thumb })}
                class="w-36 sm:w-44 flex-shrink-0 flex flex-col gap-2 text-left p-2 rounded-2xl hover:bg-white/[0.05] active:scale-[0.98] transition-all cursor-pointer group"
              >
                <div class="w-full aspect-square rounded-xl overflow-hidden bg-neutral-900">
                  <TrackImage src={album.thumb} alt={album.title} class="w-full h-full object-cover group-hover:scale-105 transition-transform duration-300" />
                </div>
                <div class="flex flex-col min-w-0">
                  <span class="text-xs sm:text-sm font-semibold text-white truncate group-hover:text-accent transition-colors">
                    {album.title}
                  </span>
                  <span class="text-[11px] text-neutral-400 truncate">
                    {album.artist}{#if album.year} • {album.year}{/if}
                  </span>
                </div>
              </button>
            {/each}
          </div>
        </section>
      {/if}

      <!-- Recently Played -->
      {#if profileData.recentlyPlayed.length > 0}
        {@const visibleRecent = showAllRecent ? profileData.recentlyPlayed : profileData.recentlyPlayed.slice(0, 8)}
        {@const recentSongs = profileData.recentlyPlayed.map((r) => r.song)}
        <section class="flex flex-col gap-2">
          <div class="flex items-center justify-between">
            <h2 class="text-base sm:text-lg font-bold text-white tracking-tight">Recently Played</h2>
            {#if profileData.recentlyPlayed.length > 8}
              <button
                type="button"
                onclick={() => { showAllRecent = !showAllRecent; }}
                class="text-xs font-medium text-neutral-400 hover:text-accent transition-colors cursor-pointer"
              >
                {showAllRecent ? 'Show less' : `Show all (${profileData.recentlyPlayed.length})`}
              </button>
            {/if}
          </div>

          <div class="flex flex-col gap-1">
            {#each visibleRecent as item, i (`rec_${item.song.id}_${i}`)}
              {@const song = item.song}
              <div
                role="button"
                tabindex="0"
                use:songContextMenu={song}
                use:popItem={i}
                onpointerenter={() => player.prefetchStream(song)}
                onclick={() => playSongList(recentSongs, i, `${displayName} • Recently Played`)}
                onkeydown={(e) => { if (e.key === 'Enter') playSongList(recentSongs, i, `${displayName} • Recently Played`); }}
                class="flex items-center justify-between gap-3 px-2.5 py-2 rounded-xl hover:bg-white/[0.05] active:bg-white/[0.08] transition-colors cursor-pointer group {player.currentSong?.id === song.id ? 'bg-accent/15' : ''}"
              >
                <div class="flex items-center gap-3 min-w-0 flex-1">
                  <div class="w-11 h-11 rounded-lg overflow-hidden bg-neutral-900 flex-shrink-0">
                    <TrackImage src={song.thumb} songId={song.id} alt={song.title} class="w-full h-full object-cover" />
                  </div>
                  <div class="flex flex-col min-w-0 flex-1">
                    <span class="text-sm font-medium truncate {player.currentSong?.id === song.id ? 'text-accent' : 'text-white'}">
                      {song.title}
                    </span>
                    <span class="text-xs text-neutral-400 truncate mt-0.5">{song.artist}</span>
                  </div>
                </div>
                {#if item.playedAt}
                  <span class="text-[11px] font-mono text-neutral-500 flex-shrink-0">{formatRelativeTime(item.playedAt)}</span>
                {/if}
              </div>
            {/each}
          </div>
        </section>
      {:else if isGhost && profileData.topSongs.length > 0}
        <p class="text-[11px] text-neutral-500 px-1">
          Live recently played feed is hidden while {displayName} is in Ghost Mode.
        </p>
      {/if}

      {#if profileData.topSongs.length === 0 && profileData.pinnedArtists.length === 0 && profileData.playlists.length === 0 && profileData.savedAlbums.length === 0 && profileData.recentlyPlayed.length === 0 && !liveSong}
        <div class="py-12 px-6 text-center rounded-2xl bg-white/[0.03] flex flex-col items-center gap-2">
          <p class="text-sm font-medium text-neutral-300">No listening showcase yet</p>
          <p class="text-xs text-neutral-500 max-w-xs">
            Once {displayName} plays music or saves playlists on Vibes, their top songs and library will appear here.
          </p>
        </div>
      {/if}
    {/if}
  {/if}
  </div>
</div>

<ShareCardModal
  open={matchShareOpen}
  title={`${displayName} · Taste Match`}
  filename={`vibes-match-${(displayName || 'friend').toLowerCase().replace(/[^a-z0-9]+/g, '-')}.png`}
  blob={matchShareBlob}
  isGenerating={matchShareGenerating}
  onClose={() => {
    matchShareOpen = false;
  }}
/>
