<script lang="ts">
  import { onMount } from 'svelte';
  import { isMobile } from '../platform';
  import { settings } from '../settings.svelte';
  import { jamStore } from '../jamStore.svelte';
  import { player } from '../player.svelte';
  import { navigationStore } from '../navigationStore.svelte';
  import { googleAuthStore } from '../googleAuthStore.svelte';
  import { socialStore } from '../socialStore.svelte';
  import { copyTextWithFallback } from '../clipboard';
  import { rewardsStore, ROOM_CARD_REWARDS } from '../rewardsStore.svelte';
  import type { RoomCardTheme } from '../settings.svelte';
  import type { FriendItem } from '../types';
  import TrackImage from './TrackImage.svelte';
  import PlayingEqualizer from './PlayingEqualizer.svelte';
  import JamIcon from './JamIcon.svelte';
  import SquishSwitch from './SquishSwitch.svelte';

  let isMobileView = $state(isMobile());
  let useExpMobile = $derived(isMobileView && settings.experimentalUi);
  let friendInput = $state<string>('');
  let serverUrlInput = $state<string>('');
  let isCopied = $state<boolean>(false);
  let showAddFriend = $state<boolean>(false);
  let isSubmittingFriend = $state<boolean>(false);
  let isConnectingServer = $state<boolean>(false);
  let confirmRemoveSub = $state<string | null>(null);
  let copyTimeout: ReturnType<typeof setTimeout> | null = null;
  let confirmRemoveTimer: ReturnType<typeof setTimeout> | null = null;

  onMount(() => {
    isMobileView = isMobile();
  });

  let isSelfOnline = $derived(socialStore.connectionState === 'connected');
  let isSelfGhostMode = $derived(!(socialStore.profile?.shareListening ?? socialStore.shareListeningLocal));

  let sortedFriends = $derived.by(() => {
    const rank = (f: FriendItem) => {
      if (f.presence.isPlaying) return 0;
      if (f.presence.song || f.presence.jamCode) return 1;
      if (f.presence.online) return 2;
      return 3;
    };
    return [...socialStore.friends].sort((a, b) => {
      const rDiff = rank(a) - rank(b);
      if (rDiff !== 0) return rDiff;
      const tDiff = (b.presence.updatedAt || 0) - (a.presence.updatedAt || 0);
      if (tDiff !== 0) return tDiff;
      return (a.displayName || '').localeCompare(b.displayName || '');
    });
  });

  async function copyRoomCodeWithToast() {
    if (!jamStore.roomCode) return;
    const ok = await copyTextWithFallback(jamStore.roomCode);
    if (ok) {
      isCopied = true;
      if (copyTimeout) clearTimeout(copyTimeout);
      copyTimeout = setTimeout(() => {
        isCopied = false;
      }, 2000);
      navigationStore.showToastNotification(`Code ${jamStore.roomCode} copied`, 1600, 'accent');
    } else {
      navigationStore.showToastNotification('Could not copy code', 1500, 'error');
    }
  }

  async function copyJamShareLink() {
    if (!jamStore.roomCode) return;
    const url = jamStore.getShareUrl(jamStore.roomCode);
    const ok = await copyTextWithFallback(url);
    if (ok) {
      rewardsStore.recordInviteShared();
      navigationStore.showToastNotification('Jam invite link copied', 1700, 'accent');
    } else {
      navigationStore.showToastNotification('Could not copy link', 1500, 'error');
    }
  }

  function handleSelectRoomCard(theme: RoomCardTheme) {
    const def = ROOM_CARD_REWARDS.find((r) => r.id === theme);
    if (!def) return;
    if (!rewardsStore.isRoomCardUnlocked(theme)) {
      const req = rewardsStore.getRequirementLabel(def.requiredFriends, def.allowSentInvite);
      navigationStore.showToastNotification(`${def.label} unlocks with ${req}`, 1900, 'neutral');
      return;
    }
    settings.setRoomCardTheme(theme);
  }

  async function copyFriendCodeWithToast() {
    const code = socialStore.profile?.friendCode;
    if (!code) return;
    const ok = await copyTextWithFallback(code);
    if (ok) {
      navigationStore.showToastNotification(`Friend code #${code} copied`, 1600, 'accent');
    } else {
      navigationStore.showToastNotification('Could not copy friend code', 1500, 'error');
    }
  }

  async function handleStartHost() {
    await jamStore.startHostFromUi();
  }

  async function handleJoin() {
    await jamStore.joinFromDraftUi();
  }

  function handleCopyCode() {
    if (!jamStore.roomCode) return;
    navigator.clipboard.writeText(jamStore.roomCode);
    isCopied = true;
    navigationStore.showToastNotification('Code copied', 1300, 'accent');
    if (copyTimeout) clearTimeout(copyTimeout);
    copyTimeout = setTimeout(() => {
      isCopied = false;
    }, 2000);
  }

  function handleCopyFriendCode() {
    const code = socialStore.profile?.friendCode;
    if (!code) return;
    navigator.clipboard.writeText(code);
    navigationStore.showToastNotification(`Friend code ${code} copied`, 1400, 'accent');
  }

  function handleLeave() {
    jamStore.leaveJam();
    navigationStore.showToastNotification('Left Jam', 1300, 'neutral');
  }

  async function handleSendFriendRequest() {
    if (!friendInput.trim() || isSubmittingFriend) return;
    isSubmittingFriend = true;
    try {
      const res = await socialStore.sendFriendRequest(friendInput);
      navigationStore.showToastNotification(res.message, 1700, res.ok ? 'accent' : 'error');
      if (res.ok) {
        friendInput = '';
        showAddFriend = false;
      }
    } finally {
      isSubmittingFriend = false;
    }
  }

  async function handleSaveServerUrl() {
    if (!serverUrlInput.trim() || isConnectingServer) return;
    isConnectingServer = true;
    try {
      const ok = await socialStore.setEndpointUrl(serverUrlInput);
      if (ok) {
        serverUrlInput = '';
        showAddFriend = false;
      }
    } finally {
      isConnectingServer = false;
    }
  }

  function formatPresenceSubtitle(f: FriendItem): string {
    if (f.presence.ghostMode) {
      return 'Ghost mode';
    }
    if (f.presence.song) {
      return `${f.presence.song.title} · ${f.presence.song.artist}`;
    }
    if (f.presence.jamCode) {
      return 'Hosting a Jam';
    }
    if (f.presence.online) {
      return 'Online';
    }
    return 'Offline';
  }

  function handleRemoveFriendTap(sub: string) {
    if (confirmRemoveSub === sub) {
      if (confirmRemoveTimer) clearTimeout(confirmRemoveTimer);
      confirmRemoveSub = null;
      void socialStore.removeFriend(sub);
      return;
    }
    confirmRemoveSub = sub;
    if (confirmRemoveTimer) clearTimeout(confirmRemoveTimer);
    confirmRemoveTimer = setTimeout(() => {
      confirmRemoveSub = null;
    }, 3000);
  }
</script>

<div class="flex-1 h-full overflow-y-auto px-3 sm:px-6 pt-2 sm:pt-3 pb-28 flex flex-col gap-4 select-none font-sans bg-black w-full smooth-scroll-container">
  {#if jamStore.status === 'connecting'}
    <!-- Connecting State -->
    <div class="flex-1 flex flex-col items-center justify-center min-h-[260px] sm:min-h-[300px] gap-5 sm:gap-6 my-auto">
      <div class="relative w-14 h-14 sm:w-16 sm:h-16 flex items-center justify-center">
        <div class="absolute inset-0 rounded-full border-2 border-accent/20 animate-ping"></div>
        <div class="w-9 h-9 sm:w-10 sm:h-10 border-2 border-accent border-t-transparent rounded-full animate-spin"></div>
      </div>
      <button
        type="button"
        onclick={handleLeave}
        class="w-9 h-9 sm:w-10 sm:h-10 rounded-full bg-white/5 hover:bg-white/10 active:scale-95 text-neutral-400 hover:text-white flex items-center justify-center transition-all cursor-pointer"
        aria-label="Cancel"
      >
        <svg class="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2.5">
          <path stroke-linecap="round" stroke-linejoin="round" d="M6 18L18 6M6 6l12 12" />
        </svg>
      </button>
    </div>
  {:else if jamStore.status === 'error'}
    <!-- Error State -->
    <div class="flex-1 flex flex-col items-center justify-center min-h-[260px] sm:min-h-[300px] gap-4 sm:gap-5 my-auto">
      <div class="w-12 h-12 sm:w-14 sm:h-14 rounded-xl sm:rounded-2xl bg-red-500/10 text-red-400 flex items-center justify-center">
        <svg class="w-6 h-6 sm:w-7 sm:h-7" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2">
          <path stroke-linecap="round" stroke-linejoin="round" d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" />
        </svg>
      </div>
      <button
        type="button"
        onclick={handleLeave}
        class="w-9 h-9 sm:w-10 sm:h-10 rounded-full bg-white/5 hover:bg-white/10 active:scale-95 text-neutral-400 hover:text-white flex items-center justify-center transition-all cursor-pointer"
        aria-label="Dismiss"
      >
        <svg class="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2.5">
          <path stroke-linecap="round" stroke-linejoin="round" d="M6 18L18 6M6 6l12 12" />
        </svg>
      </button>
    </div>
  {:else}
    <!-- Unified Minimalist Jam + Persistent Friends View -->
    <div class="flex flex-col gap-4 w-full max-w-xl mx-auto pb-4">
      {#if jamStore.status === 'connected'}
        <!-- Connected Jam Room (Clean Unboxed Surface) -->
        <div class="w-full pt-1">
          <div class="w-full rounded-2xl vibes-squircle {rewardsStore.getRoomCardClass(settings.roomCardTheme)} px-4 py-3.5 sm:px-5 sm:py-4 flex flex-col gap-3.5 transition-colors duration-300">
            <!-- Header: Green Dot + Count + Code on Left, Copy Link & Leave on Right -->
            <div class="flex items-center justify-between gap-3 w-full">
              <div class="flex items-center gap-3 min-w-0">
                <div class="inline-flex items-center gap-1.5 text-xs font-mono font-semibold text-emerald-400 tabular-nums shrink-0">
                  <span class="w-2 h-2 rounded-full bg-emerald-400"></span>
                  <span>{jamStore.peerCount}</span>
                </div>

                <button
                  type="button"
                  onclick={copyRoomCodeWithToast}
                  class="inline-flex items-center gap-2 min-w-0 text-left group cursor-pointer active:scale-[0.98] transition-all select-none"
                  aria-label="Copy room code"
                  title="Copy room code"
                >
                  <span class="text-xl sm:text-2xl font-black font-mono tracking-[0.2em] text-white group-hover:text-accent transition-colors truncate">
                    {jamStore.roomCode}
                  </span>
                  {#if isCopied}
                    <svg class="w-4 h-4 text-emerald-400 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2.5">
                      <path stroke-linecap="round" stroke-linejoin="round" d="M5 13l4 4L19 7" />
                    </svg>
                  {:else}
                    <svg class="w-3.5 h-3.5 text-neutral-500 group-hover:text-white transition-colors shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2">
                      <path stroke-linecap="round" stroke-linejoin="round" d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z" />
                    </svg>
                  {/if}
                </button>
              </div>

              <div class="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  onclick={copyJamShareLink}
                  class="h-8 px-2.5 rounded-full bg-white/[0.08] hover:bg-accent/20 text-neutral-200 hover:text-accent active:scale-95 text-[11px] font-medium inline-flex items-center gap-1.5 transition-all cursor-pointer"
                  aria-label="Copy invite link"
                  title="Copy shareable web preview link"
                >
                  <svg class="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2">
                    <path stroke-linecap="round" stroke-linejoin="round" d="M13.828 10.172a4 4 0 00-5.656 0l-4 4a4 4 0 105.656 5.656l1.102-1.101m-.758-4.899a4 4 0 005.656 0l4-4a4 4 0 00-5.656-5.656l-1.1 1.1" />
                  </svg>
                  <span class="hidden sm:inline">Link</span>
                </button>

                <button
                  type="button"
                  onclick={handleLeave}
                  class="w-8 h-8 rounded-full bg-white/[0.06] hover:bg-red-500/20 active:scale-95 text-neutral-400 hover:text-red-400 flex items-center justify-center transition-all cursor-pointer shrink-0"
                  aria-label="Disconnect"
                  title="Leave Jam"
                >
                  <svg class="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2.5">
                    <path stroke-linecap="round" stroke-linejoin="round" d="M6 18L18 6M6 6l12 12" />
                  </svg>
                </button>
              </div>
            </div>

            {#if player.currentSong}
              <div class="flex items-center justify-between gap-3 w-full pt-0.5">
                <div class="flex items-center gap-3 min-w-0">
                  <div class="w-11 h-11 rounded-xl overflow-hidden bg-neutral-900 flex-shrink-0">
                    <TrackImage src={player.currentSong.thumb} songId={player.currentSong.id} alt={player.currentSong.title} class="w-full h-full object-cover" />
                  </div>
                  <div class="flex flex-col min-w-0">
                    <div class="flex items-center gap-1.5 min-w-0">
                      {#if player.isPlaying}
                        <PlayingEqualizer isPlaying={player.isPlaying} />
                      {/if}
                      <h4 class="text-xs sm:text-sm font-semibold text-white truncate">{player.currentSong.title}</h4>
                    </div>
                    <p class="text-[11px] text-neutral-400 truncate mt-0.5">{player.currentSong.artist}</p>
                  </div>
                </div>

                {#if player.currentSong.duration}
                  <span class="text-xs font-mono text-neutral-500 flex-shrink-0 tabular-nums">
                    {player.currentSong.duration}
                  </span>
                {/if}
              </div>
            {/if}

            {#if jamStore.role === 'host'}
              <div class="flex items-center justify-between gap-4 w-full pt-1">
                <div class="flex flex-col gap-0.5 min-w-0">
                  <span class="text-xs sm:text-[13px] font-medium text-white">Allow participant controls</span>
                  <span class="text-[11px] text-neutral-500">Let members play, pause &amp; skip tracks</span>
                </div>
                <SquishSwitch
                  checked={jamStore.allowGuestControls}
                  onChange={() => {
                    void jamStore.toggleGuestControls();
                  }}
                  ariaLabel="Allow participant controls"
                  width={50}
                  height={26}
                  radius={13}
                  speed={55}
                  stretch={40}
                  hoverScale={1.04}
                />
              </div>
            {/if}

            {#if jamStore.members.length > 0}
              <div class="flex items-center flex-wrap gap-1.5 w-full pt-0.5">
                {#each jamStore.members as m}
                  <div class="flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-white/[0.05]">
                    {#if m.picture}
                      <img
                        src={m.picture}
                        alt={m.name}
                        referrerpolicy="no-referrer"
                        class="w-4 h-4 rounded-full object-cover bg-white/10 shrink-0"
                      />
                    {:else}
                      <div class="w-4 h-4 rounded-full bg-white/10 text-neutral-300 flex items-center justify-center shrink-0 text-[9px] font-semibold uppercase">
                        {(m.name || 'V').slice(0, 1)}
                      </div>
                    {/if}
                    <span class="text-[11px] font-medium text-neutral-200 max-w-[110px] truncate">{m.name}</span>
                    {#if m.isHost}
                      <svg class="w-2.5 h-2.5 text-accent shrink-0" fill="currentColor" viewBox="0 0 24 24">
                        <path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" />
                      </svg>
                    {/if}
                  </div>
                {/each}
              </div>
            {/if}

            <!-- Live Room Card Style Selector (Invite Rewards) -->
            <div class="flex items-center justify-between gap-2 w-full pt-0.5">
              <span class="text-[10px] font-medium uppercase tracking-wider text-neutral-400/90 shrink-0">
                Room card
              </span>
              <div class="flex items-center gap-1.5 overflow-x-auto no-scrollbar">
                {#each ROOM_CARD_REWARDS as card (card.id)}
                  {@const unlocked = rewardsStore.isRoomCardUnlocked(card.id)}
                  {@const selected = settings.roomCardTheme === card.id}
                  <button
                    type="button"
                    onclick={() => handleSelectRoomCard(card.id)}
                    class="relative h-6 px-2 rounded-full text-[10px] font-medium inline-flex items-center gap-1 transition-all cursor-pointer active:scale-95 shrink-0 {card.previewClass} {selected
                      ? 'text-white ring-1 ring-white/50'
                      : unlocked
                        ? 'text-neutral-200 hover:text-white opacity-80 hover:opacity-100'
                        : 'text-neutral-500 opacity-55'}"
                    title={unlocked ? card.label : `${card.label} · ${rewardsStore.getRequirementLabel(card.requiredFriends, card.allowSentInvite)}`}
                    aria-label={card.label}
                  >
                    {#if !unlocked}
                      <svg class="w-2.5 h-2.5 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2.4">
                        <rect x="4" y="11" width="16" height="10" rx="2"></rect>
                        <path stroke-linecap="round" d="M8 11V7a4 4 0 018 0v4"></path>
                      </svg>
                    {/if}
                    <span>{card.label}</span>
                  </button>
                {/each}
              </div>
            </div>
          </div>
        </div>
      {:else if !useExpMobile}
        <!-- Top Search-Style Code Entry + Compact Start Button (Desktop / Classic; Morphed into TopBar on Mobile Experimental) -->
        <div class="sticky top-0 z-20 bg-black pt-1 pb-2 -mx-1 px-1">
        <div class="flex items-center gap-2 w-full">
          <form
            onsubmit={(e) => { e.preventDefault(); handleJoin(); }}
            class="relative flex-1 h-10"
          >
            <div class="absolute inset-y-0 left-0 pl-3.5 flex items-center pointer-events-none text-neutral-500">
              <svg class="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2">
                <path stroke-linecap="round" stroke-linejoin="round" d="M13.828 10.172a4 4 0 00-5.656 0l-4 4a4 4 0 105.656 5.656l1.102-1.101m-.758-4.899a4 4 0 005.656 0l4-4a4 4 0 00-5.656-5.656l-1.1 1.1" />
              </svg>
            </div>
            <input
              type="text"
              maxlength="8"
              bind:value={jamStore.joinCodeDraft}
              oninput={() => { jamStore.joinCodeDraft = jamStore.joinCodeDraft.toUpperCase(); }}
              placeholder="Enter jam code"
              autocapitalize="characters"
              autocorrect="off"
              spellcheck="false"
              class="w-full h-10 bg-[#0e0e11] text-white pl-10 pr-10 rounded-xl border-none outline-none focus:outline-none focus:ring-0 focus:border-none focus-visible:outline-none transition-colors placeholder:text-neutral-500 placeholder:font-sans placeholder:tracking-normal placeholder:normal-case shadow-none {jamStore.joinCodeDraft.trim() ? 'font-mono text-xs sm:text-sm uppercase tracking-[0.2em]' : 'font-sans text-xs sm:text-sm'}"
            />
            {#if jamStore.joinCodeDraft.trim()}
              <button
                type="submit"
                disabled={jamStore.isJoiningAction}
                class="absolute right-1.5 top-1/2 -translate-y-1/2 w-7 h-7 rounded-lg bg-white text-black hover:bg-neutral-200 active:scale-95 disabled:opacity-40 flex items-center justify-center transition-all cursor-pointer"
                aria-label="Join Jam"
              >
                {#if jamStore.isJoiningAction}
                  <div class="w-3.5 h-3.5 border-2 border-black border-t-transparent rounded-full animate-spin"></div>
                {:else}
                  <svg class="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2.5">
                    <path stroke-linecap="round" stroke-linejoin="round" d="M13.5 4.5L21 12m0 0l-7.5 7.5M21 12H3" />
                  </svg>
                {/if}
              </button>
            {/if}
          </form>

          <button
            type="button"
            onclick={handleStartHost}
            disabled={jamStore.isHostingAction}
            class="h-10 px-3.5 rounded-xl bg-accent/12 hover:bg-accent/20 text-accent active:scale-95 disabled:opacity-50 text-xs sm:text-sm font-medium flex items-center gap-1.5 transition-all cursor-pointer shrink-0"
            aria-label="Start Jam"
          >
            {#if jamStore.isHostingAction}
              <div class="w-4 h-4 border-2 border-current border-t-transparent rounded-full animate-spin"></div>
            {:else}
              <JamIcon active={false} class="w-4 h-4" strokeWidth={2} />
            {/if}
            <span>Start</span>
          </button>
        </div>
      </div>
      {/if}

      <!-- Unified Always-Open List (#1 = Self row identical to Friend rows) -->
      <div class="flex flex-col gap-1 w-full">
        <!-- Row #1: Self -->
        <div
          class="group px-2 py-2 rounded-2xl hover:bg-white/[0.03] flex items-center justify-between gap-2.5 transition-all"
        >
          <div class="flex items-center gap-3 min-w-0">
            <div class="relative shrink-0">
              {#if socialStore.avatarUrl}
                <img
                  src={socialStore.avatarUrl}
                  alt={socialStore.displayName}
                  referrerpolicy="no-referrer"
                  class="w-9 h-9 rounded-full object-cover bg-white/10"
                />
              {:else}
                <div class="w-9 h-9 rounded-full bg-white/10 text-neutral-300 text-xs font-semibold flex items-center justify-center uppercase">
                  {(socialStore.displayName || 'G').slice(0, 1)}
                </div>
              {/if}
              <span
                class="absolute -bottom-0.5 -right-0.5 w-2.5 h-2.5 rounded-full ring-2 ring-black {isSelfOnline ? 'bg-emerald-400' : 'bg-neutral-600'}"
              ></span>
            </div>

            <div class="flex flex-col min-w-0">
              <div class="flex items-center gap-1.5 min-w-0">
                <span class="text-sm font-medium text-white truncate">{socialStore.displayName}</span>
                {#if jamStore.status === 'connected'}
                  <span class="px-1.5 py-0.5 rounded bg-accent/15 text-accent text-[9px] font-semibold uppercase tracking-wider shrink-0">
                    Jam
                  </span>
                {/if}
                {#if socialStore.profile?.friendCode}
                  <button
                    type="button"
                    onclick={copyFriendCodeWithToast}
                    class="px-1.5 py-0.5 rounded bg-white/[0.06] hover:bg-white/10 active:scale-95 text-[10px] font-mono text-neutral-300 tracking-wider cursor-pointer transition-all shrink-0"
                    title="Copy friend code"
                  >
                    #{socialStore.profile.friendCode}
                  </button>
                {/if}
              </div>

              <div class="flex items-center gap-1.5 text-xs text-neutral-400 truncate mt-0.5">
                {#if socialStore.connectionState === 'offline'}
                  <button
                    type="button"
                    onclick={() => socialStore.ensureConnected()}
                    class="text-xs text-neutral-400 hover:text-white text-left transition-colors cursor-pointer truncate"
                  >
                    Offline · Retry
                  </button>
                {:else if socialStore.connectionState === 'connecting'}
                  <span class="truncate">Connecting…</span>
                {:else if isSelfGhostMode}
                  <span class="truncate">Ghost mode</span>
                {:else if player.currentSong}
                  {#if player.isPlaying}
                    <PlayingEqualizer isPlaying={true} />
                  {/if}
                  <span class="truncate">{player.currentSong.title} · {player.currentSong.artist}</span>
                {:else if jamStore.status === 'connected'}
                  <span class="truncate">Hosting a Jam</span>
                {:else}
                  <span class="truncate">Online</span>
                {/if}
              </div>
            </div>
          </div>

          <div class="flex items-center gap-1.5 shrink-0">
            {#if socialStore.isGuest}
              <button
                type="button"
                onclick={() => googleAuthStore.signIn()}
                disabled={googleAuthStore.isSigningIn}
                class="h-7 px-3 rounded-full bg-white/10 hover:bg-white/15 text-white text-xs font-medium transition-all cursor-pointer active:scale-95"
              >
                {googleAuthStore.isSigningIn ? '…' : 'Sign in'}
              </button>
            {/if}

            <button
              type="button"
              onclick={() => { showAddFriend = !showAddFriend; }}
              class="w-7 h-7 rounded-full {showAddFriend ? 'bg-white text-black' : 'bg-white/10 hover:bg-white/15 text-white'} flex items-center justify-center transition-all cursor-pointer active:scale-95"
              title={socialStore.endpointUrl ? 'Add friend' : 'Connect Friends Server'}
              aria-label="Add friend"
            >
              <svg class="w-3.5 h-3.5 transition-transform duration-200 {showAddFriend ? 'rotate-45' : ''}" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2.2">
                <path stroke-linecap="round" stroke-linejoin="round" d="M12 5v14m-7-7h14" />
              </svg>
            </button>
          </div>
        </div>

        <!-- Collapsible Single-Line Add Friend / Server Endpoint Bar -->
        {#if showAddFriend}
          <div class="px-2 py-1">
            {#if !socialStore.endpointUrl}
              <form onsubmit={(e) => { e.preventDefault(); void handleSaveServerUrl(); }} class="flex items-center gap-2 w-full">
                <input
                  type="url"
                  bind:value={serverUrlInput}
                  placeholder="Paste Cloudflare Worker URL (https://vibes-social....workers.dev)"
                  class="flex-1 h-10 bg-[#0e0e11] text-white rounded-xl px-3.5 text-xs sm:text-sm placeholder:text-neutral-500 border-none outline-none focus:ring-0"
                />
                <button
                  type="submit"
                  disabled={!serverUrlInput.trim() || isConnectingServer}
                  class="h-10 px-4 rounded-xl bg-white text-black hover:bg-neutral-200 active:scale-95 disabled:opacity-40 text-xs font-medium transition-all cursor-pointer shrink-0"
                >
                  {isConnectingServer ? '…' : 'Connect'}
                </button>
              </form>
            {:else}
              <form onsubmit={(e) => { e.preventDefault(); void handleSendFriendRequest(); }} class="flex items-center gap-2 w-full">
                <input
                  type="text"
                  bind:value={friendInput}
                  placeholder="Friend code (#ABC234) or Google email"
                  autocapitalize="off"
                  autocorrect="off"
                  spellcheck="false"
                  class="flex-1 h-10 bg-[#0e0e11] text-white rounded-xl px-3.5 text-xs sm:text-sm placeholder:text-neutral-500 border-none outline-none focus:ring-0"
                />
                <button
                  type="submit"
                  disabled={!friendInput.trim() || isSubmittingFriend}
                  class="h-10 px-4 rounded-xl bg-white text-black hover:bg-neutral-200 active:scale-95 disabled:opacity-40 text-xs font-medium transition-all cursor-pointer shrink-0"
                >
                  {isSubmittingFriend ? '…' : 'Add'}
                </button>
              </form>
            {/if}
          </div>
        {/if}

        <!-- Incoming Friend Requests -->
        {#if socialStore.incomingFriendRequests.length > 0}
          <div class="flex flex-col gap-1.5 w-full px-1 py-1">
            {#each socialStore.incomingFriendRequests as req (req.id)}
              <div class="px-3 py-2 rounded-xl bg-[#0e0e11] flex items-center justify-between gap-3">
                <div class="flex items-center gap-2.5 min-w-0">
                  {#if req.picture}
                    <img src={req.picture} alt={req.displayName} referrerpolicy="no-referrer" class="w-8 h-8 rounded-full object-cover bg-white/10 shrink-0" />
                  {:else}
                    <div class="w-8 h-8 rounded-full bg-white/10 text-neutral-300 text-xs font-semibold flex items-center justify-center shrink-0 uppercase">
                      {(req.displayName || 'V').slice(0, 1)}
                    </div>
                  {/if}
                  <div class="flex flex-col min-w-0">
                    <span class="text-xs font-medium text-white truncate">{req.displayName}</span>
                    <span class="text-[11px] text-neutral-500">Friend request · #{req.friendCode}</span>
                  </div>
                </div>

                <div class="flex items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    onclick={() => socialStore.respondFriendRequest(req.id, true)}
                    class="w-7 h-7 rounded-full bg-white text-black hover:bg-neutral-200 flex items-center justify-center cursor-pointer active:scale-95"
                    aria-label="Accept friend"
                  >
                    <svg class="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2.5">
                      <path stroke-linecap="round" stroke-linejoin="round" d="M5 13l4 4L19 7" />
                    </svg>
                  </button>
                  <button
                    type="button"
                    onclick={() => socialStore.respondFriendRequest(req.id, false)}
                    class="w-7 h-7 rounded-full bg-white/5 hover:bg-white/15 text-neutral-400 hover:text-white flex items-center justify-center cursor-pointer active:scale-95"
                    aria-label="Decline friend"
                  >
                    <svg class="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2.5">
                      <path stroke-linecap="round" stroke-linejoin="round" d="M6 18L18 6M6 6l12 12" />
                    </svg>
                  </button>
                </div>
              </div>
            {/each}
          </div>
        {/if}

        <!-- Always-Open Friends Rows (#2+) -->
        {#if socialStore.endpointUrl}
          {#if sortedFriends.length > 0}
            {#each sortedFriends as friend (friend.sub)}
              {@const hasActivity = Boolean(friend.presence.song || friend.presence.jamCode)}
              {@const isOnline = Boolean(friend.presence.online || hasActivity)}
              {@const inThisJam = jamStore.status === 'connected' && (jamStore.members.some((m) => m.peerId === friend.sub) || Boolean(jamStore.roomCode && friend.presence.jamCode === jamStore.roomCode))}
              {@const requested = socialStore.outgoingJoinTargets.has(friend.sub)}
              {@const invited = socialStore.outgoingInviteTargets.has(friend.sub)}
              {@const confirmingRemove = confirmRemoveSub === friend.sub}
              <div
                class="group px-2 py-2 rounded-2xl hover:bg-white/[0.03] flex items-center justify-between gap-2.5 transition-all {isOnline ? 'opacity-100' : 'opacity-60 hover:opacity-90'}"
              >
                <button
                  type="button"
                  onpointerenter={() => navigationStore.prefetchFriend(friend.sub)}
                  onclick={() => navigationStore.openFriend(friend)}
                  class="flex items-center gap-3 min-w-0 flex-1 text-left cursor-pointer group/profile active:scale-[0.99] transition-transform"
                  title="View {friend.displayName}'s music profile"
                >
                  <div class="relative shrink-0">
                    {#if friend.picture}
                      <img
                        src={friend.picture}
                        alt={friend.displayName}
                        referrerpolicy="no-referrer"
                        class="w-9 h-9 rounded-full object-cover bg-white/10 group-hover/profile:ring-2 group-hover/profile:ring-accent/50 transition-all"
                      />
                    {:else}
                      <div class="w-9 h-9 rounded-full bg-white/10 text-neutral-300 text-xs font-semibold flex items-center justify-center uppercase group-hover/profile:ring-2 group-hover/profile:ring-accent/50 transition-all">
                        {(friend.displayName || 'G').slice(0, 1)}
                      </div>
                    {/if}
                    <span
                      class="absolute -bottom-0.5 -right-0.5 w-2.5 h-2.5 rounded-full ring-2 ring-black {isOnline ? 'bg-emerald-400' : 'bg-neutral-600'}"
                    ></span>
                  </div>

                  <div class="flex flex-col min-w-0 flex-1">
                    <div class="flex items-center gap-1.5 min-w-0">
                      <span class="text-sm font-medium text-white truncate group-hover/profile:text-accent transition-colors">{friend.displayName}</span>
                      {#if friend.presence.jamCode}
                        <span class="px-1.5 py-0.5 rounded bg-accent/15 text-accent text-[9px] font-semibold uppercase tracking-wider shrink-0">
                          Jam
                        </span>
                      {/if}
                    </div>
                    <div class="flex items-center gap-1.5 text-xs text-neutral-400 truncate mt-0.5">
                      {#if friend.presence.isPlaying}
                        <PlayingEqualizer isPlaying={true} />
                      {/if}
                      <span class="truncate">{formatPresenceSubtitle(friend)}</span>
                    </div>
                  </div>
                </button>

                <div class="flex items-center gap-1.5 shrink-0">
                  {#if inThisJam}
                    <span class="h-7 px-3 rounded-full bg-accent/15 text-accent text-xs font-medium inline-flex items-center">
                      In Jam
                    </span>
                  {:else if isOnline}
                    <button
                      type="button"
                      onclick={() => socialStore.inviteFriendToJam(friend)}
                      disabled={invited}
                      class="h-7 px-3 rounded-full text-xs font-medium transition-all cursor-pointer active:scale-95 {invited ? 'bg-white/10 text-neutral-400' : jamStore.status === 'connected' ? 'bg-white text-black hover:bg-neutral-200' : 'bg-white/10 text-white hover:bg-white/15'}"
                    >
                      {invited ? 'Invited' : 'Invite'}
                    </button>
                    {#if jamStore.status !== 'connected'}
                      <button
                        type="button"
                        onclick={() => socialStore.requestJoinFriend(friend)}
                        disabled={requested}
                        class="h-7 px-3 rounded-full text-xs font-medium transition-all cursor-pointer active:scale-95 {requested ? 'bg-white/10 text-neutral-400' : 'bg-white text-black hover:bg-neutral-200'}"
                      >
                        {requested ? 'Asked' : 'Join'}
                      </button>
                    {/if}
                  {/if}

                  <button
                    type="button"
                    onclick={() => handleRemoveFriendTap(friend.sub)}
                    class="transition-all cursor-pointer active:scale-95 {confirmingRemove ? 'h-7 px-2.5 rounded-full bg-red-500/20 text-red-300 text-[11px] font-medium opacity-100' : 'w-7 h-7 rounded-full opacity-55 sm:opacity-0 sm:group-hover:opacity-100 hover:bg-red-500/15 text-neutral-500 hover:text-red-300 flex items-center justify-center'}"
                    aria-label={confirmingRemove ? 'Confirm remove friend' : 'Remove friend'}
                    title={confirmingRemove ? 'Tap again to remove' : 'Remove friend'}
                  >
                    {#if confirmingRemove}
                      Remove?
                    {:else}
                      <svg class="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2">
                        <path stroke-linecap="round" stroke-linejoin="round" d="M6 18L18 6M6 6l12 12" />
                      </svg>
                    {/if}
                  </button>
                </div>
              </div>
            {/each}
          {:else if socialStore.isLoadingFriends}
            <div class="py-6 flex items-center justify-center">
              <div class="w-4 h-4 border-2 border-neutral-600 border-t-transparent rounded-full animate-spin"></div>
            </div>
          {:else}
            <div class="py-6 text-xs text-neutral-600 text-center">
              Tap <span class="text-neutral-400">+</span> to add friends or share <span class="font-mono text-neutral-400">#{socialStore.profile?.friendCode || '------'}</span>
            </div>
          {/if}
        {/if}
      </div>
    </div>
  {/if}
</div>
