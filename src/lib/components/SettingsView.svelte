<script lang="ts">
  import { invoke } from '@tauri-apps/api/core';
  import { isMobile } from '../platform';
  import { settings, THEMES, AUDIO_QUALITY_OPTIONS, VIDEO_QUALITY_OPTIONS } from '../settings.svelte';
  import { rewardsStore, BG_PATTERN_REWARDS } from '../rewardsStore.svelte';
  import { savedStore } from '../savedStore.svelte';
  import { googleAuthStore } from '../googleAuthStore.svelte';
  import { spotifyStore } from '../spotifyStore.svelte';
  import { socialStore } from '../socialStore.svelte';
  import { navigationStore } from '../navigationStore.svelte';
  import { tasteProfile } from '../recommendation/tasteProfile.svelte';
  import type { CacheStats } from '../types';
  import SquishSwitch from './SquishSwitch.svelte';

  interface BgPermStatus {
    isAndroid: boolean;
    notificationsGranted: boolean;
    batteryUnrestricted: boolean;
    manufacturer: string;
    needsOemAutostartHint: boolean;
  }

  let stats = $state<CacheStats>({ total_songs: 0, total_size_mb: 0 });
  let isClearing = $state(false);
  let avatarFailed = $state(false);
  let bgPermStatus = $state<BgPermStatus | null>(null);
  let showDiscordIdInput = $state(false);
  let showSpotifyIdInput = $state(false);
  let spotifyClientDraft = $state('');
  const isMobileView = isMobile();

  $effect(() => {
    if (showSpotifyIdInput && !spotifyClientDraft && spotifyStore.status.client_id) {
      spotifyClientDraft = spotifyStore.status.client_id;
    }
  });

  function refreshBgPermissionStatus() {
    if (typeof window === 'undefined') return;
    const bridge = (window as any).AndroidMediaNotification;
    if (!bridge?.getBackgroundPermissionStatus) return;
    try {
      const raw = bridge.getBackgroundPermissionStatus();
      if (raw) {
        bgPermStatus = JSON.parse(raw) as BgPermStatus;
      }
    } catch {
      // ignore
    }
  }

  $effect(() => {
    refreshBgPermissionStatus();
    if (typeof window === 'undefined') return;
    (window as any).__onAndroidPermissionChange = () => {
      refreshBgPermissionStatus();
    };
    const onVis = () => {
      if (document.visibilityState === 'visible') refreshBgPermissionStatus();
    };
    document.addEventListener('visibilitychange', onVis);
    return () => {
      document.removeEventListener('visibilitychange', onVis);
    };
  });

  $effect(() => {
    void googleAuthStore.status.user?.picture;
    avatarFailed = false;
  });

  async function loadStats() {
    try {
      const s = await invoke<CacheStats>('get_stats');
      stats = s;
    } catch (e) {
      console.error(e);
    }
  }

  $effect(() => {
    loadStats();
  });

  async function openFolder() {
    try {
      const bridge = typeof window !== 'undefined' ? (window as any).AndroidMediaNotification : null;
      if (bridge?.openOfflineStorageFolder) {
        const opened = Boolean(bridge.openOfflineStorageFolder());
        if (opened) {
          navigationStore.showToastNotification('Opened Offline Storage', 1300, 'accent');
          return;
        }
        navigationStore.recordTab('saved');
        navigationStore.showToastNotification('Opened Downloads library', 1500, 'neutral');
        return;
      }
      await invoke('open_cache_dir');
      navigationStore.showToastNotification('Opened folder', 1200, 'neutral');
    } catch (e) {
      console.error(e);
      navigationStore.showToastNotification('Unavailable', 1500, 'error');
    }
  }

  async function handleClear() {
    isClearing = true;
    try {
      await invoke('clear_cache');
      await Promise.all([loadStats(), savedStore.refresh()]);
      navigationStore.showToastNotification('Downloads cleared', 1500, 'neutral');
    } catch (e) {
      console.error(e);
      navigationStore.showToastNotification('Clear failed', 1500, 'error');
    } finally {
      isClearing = false;
    }
  }
</script>

<div class="flex-1 h-full overflow-y-auto px-3 sm:px-6 pt-2 sm:pt-3 pb-28 flex flex-col gap-4 select-none font-sans w-full bg-black">
  <!-- Settings List (Unboxed, Container-Free, No Partition Lines, Direct on Pitch-Black Canvas) -->
  <div class="flex flex-col gap-1 w-full">
    <!-- Setting Row: Google Account (1-Tap Sign In & Cloud Sync) -->
    {#if googleAuthStore.status.signed_in && googleAuthStore.status.user}
      {@const user = googleAuthStore.status.user}
      <div class="py-2.5 min-h-10 flex items-center justify-between gap-4 w-full">
        <div class="flex items-center gap-3 min-w-0">
          {#if user.picture && !avatarFailed}
            <img
              src={user.picture}
              alt={user.name || user.email}
              referrerpolicy="no-referrer"
              onerror={() => (avatarFailed = true)}
              class="w-8 h-8 rounded-full object-cover bg-white/10 shrink-0"
            />
          {:else}
            <div class="w-8 h-8 rounded-full bg-white/10 text-white text-xs font-semibold flex items-center justify-center shrink-0 uppercase">
              {(user.name || user.email || 'V').slice(0, 1)}
            </div>
          {/if}

          <div class="flex flex-col gap-0.5 min-w-0">
            <span class="text-sm font-medium text-white truncate">
              {user.name || user.email}
            </span>
            <span class="text-xs truncate {googleAuthStore.status.needs_reauth ? 'text-amber-400' : 'text-neutral-500'}">
              {#if googleAuthStore.isSyncing}
                Syncing…
              {:else if googleAuthStore.status.needs_reauth}
                Tap sync to reconnect
              {:else}
                {user.email} · {googleAuthStore.formatLastSynced(googleAuthStore.status.last_synced_at)}
              {/if}
            </span>
          </div>
        </div>

        <div class="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onclick={() => googleAuthStore.syncNow(false)}
            disabled={googleAuthStore.isSyncing}
            class="w-8 h-8 rounded-lg {googleAuthStore.status.needs_reauth ? 'bg-amber-500/15 text-amber-300 hover:bg-amber-500/25' : 'bg-white/5 hover:bg-white/10 text-neutral-300 hover:text-white'} flex items-center justify-center transition-colors cursor-pointer active:scale-95 disabled:opacity-50"
            title={googleAuthStore.status.needs_reauth ? 'Reconnect & sync' : 'Sync now'}
            aria-label="Sync now"
          >
            <svg class="w-4 h-4 {googleAuthStore.isSyncing ? 'animate-spin' : ''}" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
            </svg>
          </button>

          <button
            type="button"
            onclick={() => googleAuthStore.signOut()}
            class="w-8 h-8 rounded-lg bg-white/5 hover:bg-red-500/15 text-neutral-400 hover:text-red-300 flex items-center justify-center transition-colors cursor-pointer active:scale-95"
            title="Sign out"
            aria-label="Sign out"
          >
            <svg class="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M17 16l4-4m0 0l-4-4m4 4H7m6 4v1a3 3 0 01-3 3H6a3 3 0 01-3-3V7a3 3 0 013-3h4a3 3 0 013 3v1" />
            </svg>
          </button>
        </div>
      </div>
    {:else}
      <div class="py-2.5 min-h-10 flex items-center justify-between gap-4 w-full">
        <div class="flex flex-col gap-0.5 min-w-0">
          <span class="text-sm font-medium text-white">Google Account</span>
          <span class="text-xs truncate {googleAuthStore.lastError ? 'text-red-400' : 'text-neutral-500'}">
            {googleAuthStore.lastError || (!googleAuthStore.status.is_configured ? 'Add OAuth Client IDs to enable sync' : 'Sync likes, playlists & taste')}
          </span>
        </div>

        <button
          type="button"
          onclick={() => googleAuthStore.signIn()}
          disabled={googleAuthStore.isSigningIn}
          class="h-8 px-3.5 rounded-full bg-white text-black hover:bg-neutral-200 text-xs font-medium flex items-center gap-2 transition-all cursor-pointer active:scale-95 shrink-0 disabled:opacity-60"
          aria-label="Continue with Google"
        >
          {#if googleAuthStore.isSigningIn}
            <div class="w-3.5 h-3.5 border-2 border-black/70 border-t-transparent rounded-full animate-spin"></div>
            <span>Signing in…</span>
          {:else}
            <svg class="w-3.5 h-3.5 shrink-0" viewBox="0 0 24 24" aria-hidden="true">
              <path fill="#4285F4" d="M23.745 12.27c0-.7-.06-1.4-.19-2.07H12v4.51h6.6c-.29 1.52-1.14 2.82-2.4 3.68v3.05h3.88c2.27-2.09 3.665-5.17 3.665-9.17Z" />
              <path fill="#34A853" d="M12 24c3.24 0 5.95-1.08 7.93-2.91l-3.88-3.05c-1.08.72-2.45 1.16-4.05 1.16-3.12 0-5.77-2.11-6.72-4.96H1.29v3.14C3.26 21.3 7.31 24 12 24Z" />
              <path fill="#FBBC05" d="M5.28 14.24c-.24-.72-.38-1.49-.38-2.24s.14-1.52.38-2.24V6.62H1.29C.47 8.24 0 10.06 0 12s.47 3.76 1.29 5.38l3.99-3.14Z" />
              <path fill="#EA4335" d="M12 4.75c1.77 0 3.35.61 4.6 1.8l3.42-3.42C17.95 1.19 15.24 0 12 0 7.31 0 3.26 2.7 1.29 6.62l3.99 3.14c.95-2.85 3.6-4.96 6.72-4.96Z" />
            </svg>
            <span>Sign in</span>
          {/if}
        </button>
      </div>
    {/if}

    <!-- Setting Row: YouTube Auto-Import Playlists -->
    {#if googleAuthStore.status.signed_in}
      <div class="py-2.5 min-h-10 flex items-center justify-between gap-4 w-full">
        <div class="flex flex-col gap-0.5 min-w-0">
          <span class="text-sm font-medium text-white">YouTube Playlists</span>
          <span class="text-xs truncate {googleAuthStore.youtubeNeedsReauth ? 'text-amber-400' : 'text-neutral-500'}">
            {googleAuthStore.isImportingYouTube
              ? 'Importing playlists from YouTube…'
              : googleAuthStore.youtubeImportMessage || 'Auto-imports your playlists on Google login'}
          </span>
        </div>

        <button
          type="button"
          onclick={() => {
            if (googleAuthStore.youtubeNeedsReauth) {
              void googleAuthStore.signIn();
            } else {
              void googleAuthStore.importYouTubePlaylists(false, false);
            }
          }}
          disabled={googleAuthStore.isImportingYouTube}
          class="h-8 px-3.5 rounded-full bg-white/[0.08] hover:bg-white/[0.14] text-xs font-medium text-white transition-all cursor-pointer active:scale-95 shrink-0 disabled:opacity-50"
        >
          {#if googleAuthStore.isImportingYouTube}
            Importing…
          {:else if googleAuthStore.youtubeNeedsReauth}
            Grant access
          {:else}
            Sync
          {/if}
        </button>
      </div>
    {/if}

    <!-- Setting Row: Spotify Account Auto-Import -->
    <div class="py-2.5 flex flex-col gap-2 w-full">
      <div class="min-h-10 flex items-center justify-between gap-4 w-full">
        <div class="flex flex-col gap-0.5 min-w-0">
          <span class="text-sm font-medium text-white">Spotify Auto-Import</span>
          <span class="text-xs truncate {spotifyStore.lastError ? 'text-amber-400' : 'text-neutral-500'}">
            {#if spotifyStore.isImporting}
              Importing playlists & liked songs…
            {:else if spotifyStore.status.signed_in}
              {spotifyStore.status.user_name || 'Connected'} · {spotifyStore.lastMessage || 'Synced'}
            {:else}
              {spotifyStore.lastError || (spotifyStore.status.is_configured ? 'Auto-import playlists & liked songs on login' : 'Tap Setup to add your Spotify Client ID')}
            {/if}
          </span>
        </div>

        <div class="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onclick={() => (showSpotifyIdInput = !showSpotifyIdInput)}
            class="h-7 px-2.5 rounded-full bg-white/[0.06] hover:bg-white/[0.11] text-[11px] font-medium text-neutral-300 hover:text-white transition-colors cursor-pointer"
          >
            {showSpotifyIdInput ? 'Done' : 'Setup'}
          </button>

          {#if spotifyStore.status.signed_in}
            <button
              type="button"
              onclick={() => void spotifyStore.importPlaylists(false, false)}
              disabled={spotifyStore.isImporting}
              class="h-8 px-3 rounded-full bg-[#1DB954]/20 hover:bg-[#1DB954]/30 text-[#1DB954] text-xs font-medium transition-all cursor-pointer active:scale-95 disabled:opacity-50"
            >
              {spotifyStore.isImporting ? 'Syncing…' : 'Sync'}
            </button>
            <button
              type="button"
              onclick={() => void spotifyStore.signOut()}
              class="w-8 h-8 rounded-lg bg-white/5 hover:bg-red-500/15 text-neutral-400 hover:text-red-300 flex items-center justify-center transition-colors cursor-pointer active:scale-95"
              title="Disconnect Spotify"
              aria-label="Disconnect Spotify"
            >
              <svg class="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M17 16l4-4m0 0l-4-4m4 4H7m6 4v1a3 3 0 01-3 3H6a3 3 0 01-3-3V7a3 3 0 013-3h4a3 3 0 013 3v1" />
              </svg>
            </button>
          {:else}
            <button
              type="button"
              onclick={() => {
                if (!spotifyStore.status.is_configured) {
                  showSpotifyIdInput = true;
                  navigationStore.showToastNotification('Add Spotify Client ID first', 1700, 'neutral');
                  return;
                }
                void spotifyStore.signIn();
              }}
              disabled={spotifyStore.isConnecting}
              class="h-8 px-3.5 rounded-full bg-[#1DB954] text-black hover:opacity-90 text-xs font-semibold transition-all cursor-pointer active:scale-95 disabled:opacity-60"
            >
              {spotifyStore.isConnecting ? 'Connecting…' : 'Connect'}
            </button>
          {/if}
        </div>
      </div>

      {#if showSpotifyIdInput}
        <div class="flex flex-col gap-1.5">
          <div class="flex items-center gap-2">
            <input
              type="text"
              bind:value={spotifyClientDraft}
              placeholder="Spotify Client ID (from developer.spotify.com)"
              class="flex-1 bg-white/[0.06] focus:bg-white/[0.1] rounded-xl px-3.5 py-2 text-xs text-white placeholder:text-neutral-500 focus:outline-none font-mono transition-colors"
            />
            <button
              type="button"
              onclick={() => void spotifyStore.setClientId(spotifyClientDraft)}
              class="h-8 px-3.5 rounded-xl bg-white/[0.1] hover:bg-white/[0.16] text-xs font-medium text-white cursor-pointer active:scale-95 shrink-0"
            >
              Save
            </button>
          </div>
          <span class="text-[11px] text-neutral-500 font-mono">
            Redirect URIs: http://127.0.0.1:43821/callback · vibes://spotify-callback
          </span>
        </div>
      {/if}
    </div>

    <!-- Setting Row: Share Listening Activity with Jam Friends -->
    <div class="py-2.5 min-h-10 flex items-center justify-between gap-6 w-full">
      <div class="flex flex-col gap-0.5 min-w-0">
        <span class="text-sm font-medium text-white">Share Listening Status</span>
        <span class="text-xs text-neutral-500">Show current track to Jam friends</span>
      </div>

      <SquishSwitch
        checked={socialStore.shareListeningLocal}
        onChange={(val) => {
          void socialStore.setShareListening(val);
          navigationStore.showToastNotification(
            val ? 'Listening status shared' : 'Listening status hidden',
            1300,
            val ? 'accent' : 'neutral'
          );
        }}
        ariaLabel="Toggle sharing listening status with friends"
        width={50}
        height={26}
        radius={13}
        speed={55}
        stretch={40}
        hoverScale={1.04}
      />
    </div>

    <!-- Setting Row: Share Music Profile Showcase with Friends -->
    <div class="py-2.5 min-h-10 flex items-center justify-between gap-6 w-full">
      <div class="flex flex-col gap-0.5 min-w-0">
        <span class="text-sm font-medium text-white">Share Music Profile</span>
        <span class="text-xs text-neutral-500">Let friends browse top songs, playlists & albums</span>
      </div>

      <SquishSwitch
        checked={socialStore.shareProfileLocal}
        onChange={(val) => {
          void socialStore.setShareProfile(val);
          navigationStore.showToastNotification(
            val ? 'Friend profile visible' : 'Friend profile private',
            1300,
            val ? 'accent' : 'neutral'
          );
        }}
        ariaLabel="Toggle sharing creator-style music profile with friends"
        width={50}
        height={26}
        radius={13}
        speed={55}
        stretch={40}
        hoverScale={1.04}
      />
    </div>

    <!-- Setting Row: Accent Theme -->
    <div class="py-2.5 min-h-10 flex flex-col sm:flex-row sm:items-center justify-between gap-4 w-full">
      <span class="text-sm font-medium text-white">Accent Theme</span>

      <!-- Colorful circles with selected indicator, NO text -->
      <div class="flex items-center gap-3 flex-wrap">
        {#each THEMES as theme}
          <button
            type="button"
            onclick={() => {
              settings.setAccentTheme(theme.id);
              navigationStore.showToastNotification(`Theme • ${theme.name}`, 1200, 'accent');
            }}
            class="w-7 h-7 rounded-full flex items-center justify-center transition-all duration-150 cursor-pointer hover:scale-110 active:scale-95 {settings.accentTheme === theme.id ? 'ring-2 ring-white ring-offset-2 ring-offset-black scale-105 shadow-sm' : 'opacity-70 hover:opacity-100'}"
            style="background-color: {theme.bg};"
            title={theme.name}
            aria-label={theme.name}
          >
            {#if settings.accentTheme === theme.id}
              <svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke={theme.contrast} stroke-width="3" stroke-linecap="round" stroke-linejoin="round">
                <polyline points="20 6 9 17 4 12"></polyline>
              </svg>
            {/if}
          </button>
        {/each}
      </div>
    </div>

    <!-- Setting Row: Song Audio Quality -->
    <div class="py-2.5 min-h-10 flex flex-col sm:flex-row sm:items-center justify-between gap-3 w-full">
      <div class="flex flex-col gap-0.5 min-w-0">
        <span class="text-sm font-medium text-white">Song Quality</span>
        <span class="text-xs text-neutral-500">
          {AUDIO_QUALITY_OPTIONS.find((o) => o.id === settings.audioQuality)?.hint || 'Best available adaptive stream'}
        </span>
      </div>

      <div class="flex items-center gap-1.5 flex-wrap">
        {#each AUDIO_QUALITY_OPTIONS as opt (opt.id)}
          {@const active = settings.audioQuality === opt.id}
          <button
            type="button"
            onclick={() => {
              settings.setAudioQuality(opt.id);
              navigationStore.showToastNotification(`Audio • ${opt.label}`, 1200, 'accent');
            }}
            class="px-3 py-1.5 rounded-full text-xs font-medium transition-all cursor-pointer active:scale-95 {active
              ? 'bg-accent text-accent-contrast shadow-sm'
              : 'bg-white/[0.06] text-neutral-300 hover:bg-white/[0.11] hover:text-white'}"
          >
            {opt.label}
          </button>
        {/each}
      </div>
    </div>

    <!-- Setting Row: Background Video Quality -->
    <div class="py-2.5 min-h-10 flex flex-col sm:flex-row sm:items-center justify-between gap-3 w-full">
      <div class="flex flex-col gap-0.5 min-w-0">
        <span class="text-sm font-medium text-white">Background Video Quality</span>
        <span class="text-xs text-neutral-500">Ambient music video resolution in Now Playing</span>
      </div>

      <div class="flex items-center gap-1.5 flex-wrap">
        {#each VIDEO_QUALITY_OPTIONS as opt (opt.id)}
          {@const active = settings.videoQuality === opt.id}
          <button
            type="button"
            onclick={() => {
              settings.setVideoQuality(opt.id);
              navigationStore.showToastNotification(`Video • ${opt.label}`, 1200, 'accent');
            }}
            class="px-2.5 py-1.5 rounded-full text-xs font-medium transition-all cursor-pointer active:scale-95 {active
              ? 'bg-accent text-accent-contrast shadow-sm'
              : 'bg-white/[0.06] text-neutral-300 hover:bg-white/[0.11] hover:text-white'}"
          >
            {opt.label}
          </button>
        {/each}
      </div>
    </div>

    <!-- Setting Row: Invite Reward — Custom Background Patterns -->
    <div class="py-2.5 flex flex-col gap-2.5 w-full">
      <div class="flex items-center justify-between gap-3">
        <div class="flex flex-col gap-0.5 min-w-0">
          <span class="text-sm font-medium text-white">Background Pattern</span>
          <span class="text-xs text-neutral-500">
            Invite friends to unlock custom AMOLED textures ({rewardsStore.friendCount} {rewardsStore.friendCount === 1 ? 'friend' : 'friends'})
          </span>
        </div>
      </div>

      <div class="flex items-center gap-2 overflow-x-auto pb-1 no-scrollbar">
        {#each BG_PATTERN_REWARDS as pat (pat.id)}
          {@const unlocked = rewardsStore.isPatternUnlocked(pat.id)}
          {@const active = settings.bgPattern === pat.id}
          <button
            type="button"
            onclick={() => {
              if (!unlocked) {
                navigationStore.showToastNotification(
                  `Unlock with: ${rewardsStore.getRequirementLabel(pat.requiredFriends, pat.allowSentInvite)}`,
                  1600,
                  'neutral'
                );
                return;
              }
              settings.setBgPattern(pat.id);
              navigationStore.showToastNotification(`Pattern • ${pat.label}`, 1200, 'accent');
            }}
            class="flex flex-col items-center gap-1.5 p-2 rounded-2xl transition-all cursor-pointer active:scale-95 flex-shrink-0 w-[86px] {active
              ? 'bg-accent/18'
              : 'bg-[#0e0e13] hover:bg-[#16161e]'} {unlocked ? '' : 'opacity-55'}"
          >
            <div
              class="w-full h-10 rounded-xl bg-black relative overflow-hidden flex items-center justify-center"
              style={pat.id === 'dots'
                ? 'background-image: radial-gradient(rgba(255,255,255,0.28) 1px, transparent 1px); background-size: 9px 9px;'
                : pat.id === 'stripes'
                  ? 'background-image: repeating-linear-gradient(-45deg, rgba(255,255,255,0.16) 0px, rgba(255,255,255,0.16) 1px, transparent 1px, transparent 8px);'
                  : pat.id === 'grid'
                    ? 'background-image: linear-gradient(rgba(255,255,255,0.16) 1px, transparent 1px), linear-gradient(90deg, rgba(255,255,255,0.16) 1px, transparent 1px); background-size: 12px 12px;'
                    : pat.id === 'grain'
                      ? 'background-image: radial-gradient(rgba(255,255,255,0.22) 0.8px, transparent 0.8px), radial-gradient(var(--accent-subtle) 1px, transparent 1px); background-size: 6px 6px, 11px 11px;'
                      : ''}
            >
              {#if !unlocked}
                <svg class="w-3.5 h-3.5 text-neutral-300" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                  <rect width="14" height="10" x="5" y="11" rx="2" />
                  <path d="M8 11V7a4 4 0 0 1 8 0v4" />
                </svg>
              {:else if active}
                <span class="w-2 h-2 rounded-full bg-accent shadow-sm"></span>
              {/if}
            </div>
            <span class="text-[11px] font-medium truncate w-full text-center {active ? 'text-accent' : 'text-neutral-200'}">
              {pat.label}
            </span>
            {#if !unlocked}
              <span class="text-[9px] text-neutral-500 truncate w-full text-center -mt-1">
                {rewardsStore.getRequirementLabel(pat.requiredFriends, pat.allowSentInvite)}
              </span>
            {/if}
          </button>
        {/each}
      </div>
    </div>

    <!-- Setting Row: Discord Rich Presence (Desktop Only) -->
    {#if !isMobileView}
      <div class="py-2.5 flex flex-col gap-2 w-full">
        <div class="min-h-10 flex items-center justify-between gap-6 w-full">
          <div class="flex flex-col gap-0.5 min-w-0">
            <span class="text-sm font-medium text-white">Discord Rich Presence</span>
            <span class="text-xs text-neutral-500 truncate">
              {settings.discordStatusText || 'Show live song & Jam link on Discord'}
            </span>
          </div>

          <div class="flex items-center gap-2.5 shrink-0">
            <button
              type="button"
              onclick={() => (showDiscordIdInput = !showDiscordIdInput)}
              class="h-7 px-2.5 rounded-full bg-white/[0.06] hover:bg-white/[0.11] text-[11px] font-medium text-neutral-300 hover:text-white transition-colors cursor-pointer"
            >
              {showDiscordIdInput ? 'Done' : 'Configure'}
            </button>
            <SquishSwitch
              checked={settings.discordRpcEnabled}
              onChange={(val) => {
                settings.setDiscordRpcEnabled(val);
                navigationStore.showToastNotification(
                  val ? 'Discord Presence on' : 'Discord Presence off',
                  1300,
                  val ? 'accent' : 'neutral'
                );
              }}
              ariaLabel="Toggle Discord Rich Presence"
              width={50}
              height={26}
              radius={13}
              speed={55}
              stretch={40}
              hoverScale={1.04}
            />
          </div>
        </div>

        {#if showDiscordIdInput}
          <input
            type="text"
            value={settings.discordClientId}
            oninput={(e) => settings.setDiscordClientId((e.currentTarget as HTMLInputElement).value)}
            placeholder="Discord Application ID (18 digits from Discord Developer Portal)"
            class="w-full max-w-md bg-white/[0.06] focus:bg-white/[0.1] rounded-xl px-3.5 py-2 text-xs text-white placeholder:text-neutral-500 focus:outline-none font-mono transition-colors"
          />
        {/if}
      </div>
    {/if}

    <!-- Setting Row: Android Background Playback & Battery Protection -->
    {#if bgPermStatus?.isAndroid}
      {@const allGranted = bgPermStatus.notificationsGranted && bgPermStatus.batteryUnrestricted}
      <div class="py-2.5 min-h-10 flex items-center justify-between gap-4 w-full">
        <div class="flex flex-col gap-0.5 min-w-0">
          <span class="text-sm font-medium text-white">Background Playback</span>
          <span class="text-xs truncate {allGranted ? 'text-neutral-500' : 'text-amber-400'}">
            {#if !bgPermStatus.notificationsGranted}
              Allow notifications for background playback & Jam invites
            {:else if !bgPermStatus.batteryUnrestricted}
              Battery optimization can stop audio · Tap Allow
            {:else if bgPermStatus.needsOemAutostartHint}
              Protected · Tap OEM setup if {bgPermStatus.manufacturer} pauses audio
            {:else}
              Unrestricted background & notifications active
            {/if}
          </span>
        </div>

        <div class="flex items-center gap-2 shrink-0">
          {#if !allGranted}
            <button
              type="button"
              onclick={() => (window as any).AndroidMediaNotification?.requestAllBackgroundPermissions?.()}
              class="h-8 px-3.5 rounded-full bg-white text-black hover:bg-neutral-200 text-xs font-medium transition-all cursor-pointer active:scale-95 shrink-0"
            >
              Allow
            </button>
          {:else}
            <button
              type="button"
              onclick={() => (window as any).AndroidMediaNotification?.openOemBackgroundSettings?.()}
              class="h-8 px-3 rounded-full bg-white/5 hover:bg-white/10 text-xs font-medium text-neutral-300 hover:text-white transition-all cursor-pointer active:scale-95 shrink-0"
            >
              {bgPermStatus.needsOemAutostartHint ? 'OEM setup' : 'Settings'}
            </button>
          {/if}
        </div>
      </div>
    {/if}

    <!-- Setting Row: History & Listening Stats -->
    <button
      type="button"
      onclick={() => navigationStore.recordTab('history')}
      class="py-2.5 min-h-10 flex items-center justify-between gap-6 w-full text-left group cursor-pointer active:opacity-80 transition-opacity"
    >
      <div class="flex flex-col gap-0.5">
        <span class="text-sm font-medium text-white group-hover:text-accent transition-colors">History</span>
        <span class="text-xs text-neutral-500">
          {#if tasteProfile.history.length > 0}
            Usage time graph &amp; last {Math.min(100, tasteProfile.history.length)} played songs
          {:else}
            Usage time graph &amp; recently played songs
          {/if}
        </span>
      </div>

      <span class="w-8 h-8 rounded-lg bg-white/5 group-hover:bg-white/10 text-neutral-400 group-hover:text-white flex items-center justify-center transition-colors shrink-0">
        <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
          <polyline points="9 18 15 12 9 6"></polyline>
        </svg>
      </span>
    </button>

    <!-- Setting Row: Experimental Mobile UI -->
    <div class="py-2.5 min-h-10 flex items-center justify-between gap-6 w-full">
      <div class="flex flex-col gap-0.5 min-w-0">
        <span class="text-sm font-medium text-white">Experimental UI</span>
        <span class="text-xs text-neutral-500">Dynamic video backdrop, Spotify library & mobile bar</span>
      </div>

      <SquishSwitch
        checked={settings.experimentalUi}
        onChange={(val) => {
          settings.setExperimentalUi(val);
          navigationStore.showToastNotification(
            val ? 'Experimental UI on' : 'Experimental UI off',
            1300,
            val ? 'accent' : 'neutral'
          );
        }}
        ariaLabel="Toggle experimental mobile UI"
        width={50}
        height={26}
        radius={13}
        speed={55}
        stretch={40}
        hoverScale={1.04}
      />
    </div>

    <!-- Setting Row: Auto-Save -->
    <div class="py-2.5 min-h-10 flex items-center justify-between gap-6 w-full">
      <span class="text-sm font-medium text-white">Auto-Save Tracks</span>

      <SquishSwitch
        checked={settings.autoSave}
        onChange={(val) => {
          settings.setAutoSave(val);
          navigationStore.showToastNotification(
            val ? 'Auto-save on' : 'Auto-save off',
            1300,
            val ? 'accent' : 'neutral'
          );
        }}
        ariaLabel="Toggle auto-save tracks"
        width={50}
        height={26}
        radius={13}
        speed={55}
        stretch={40}
        hoverScale={1.04}
      />
    </div>

    <!-- Setting Row: Storage -->
    <div class="py-2.5 min-h-10 flex flex-col sm:flex-row sm:items-center justify-between gap-4 w-full">
      <div class="flex flex-col gap-0.5">
        <span class="text-sm font-medium text-white">Offline Storage</span>
        <span class="text-xs text-neutral-500 font-mono">
          {stats.total_size_mb.toFixed(1)} MB
        </span>
      </div>

      <div class="flex items-center gap-2">
        <button
          type="button"
          onclick={openFolder}
          class="w-8 h-8 rounded-lg bg-white/5 hover:bg-white/10 text-neutral-400 hover:text-white flex items-center justify-center transition-colors cursor-pointer active:scale-95"
          title="Open in Explorer"
          aria-label="Open in Explorer"
        >
          <svg class="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M3 7v10a2 2 0 002 2h14a2 2 0 002-2V9a2 2 0 00-2-2h-6l-2-2H5a2 2 0 00-2 2z" />
          </svg>
        </button>

        <button
          type="button"
          onclick={handleClear}
          disabled={isClearing || stats.total_songs === 0}
          class="w-8 h-8 rounded-lg bg-red-500/10 hover:bg-red-500/20 text-red-400 hover:text-red-300 flex items-center justify-center transition-colors cursor-pointer active:scale-95 disabled:opacity-30 disabled:pointer-events-none"
          title="Clear all saved files"
          aria-label="Clear all saved files"
        >
          {#if isClearing}
            <div class="w-3.5 h-3.5 border-2 border-red-400 border-t-transparent rounded-full animate-spin"></div>
          {:else}
            <svg class="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
            </svg>
          {/if}
        </button>
      </div>
    </div>
  </div>
</div>
