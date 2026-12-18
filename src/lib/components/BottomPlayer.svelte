<script lang="ts">
  import { onMount } from 'svelte';
  import { isMobile } from '../platform';
  import { player } from '../player.svelte';
  import { settings } from '../settings.svelte';
  import { playlistStore } from '../playlistStore.svelte';
  import { jamStore } from '../jamStore.svelte';
  import { navigationStore } from '../navigationStore.svelte';
  import { formatTime, MAX_PLAYLIST_NAME_LENGTH } from '../utils';
  import { mobilePlayerMorph } from '../mobilePlayerMorph';
  import { clamp, evaluateCriticalSpring, lerp } from '../spring';
  import WaveProgressBar from './WaveProgressBar.svelte';
  import LiquidProgressFill from './LiquidProgressFill.svelte';
  import TrackImage from './TrackImage.svelte';
  import RepeatIcon from './RepeatIcon.svelte';
  import PlayPauseIcon from './PlayPauseIcon.svelte';
  import HeartIcon from './HeartIcon.svelte';
  import DownloadIcon from './DownloadIcon.svelte';
  import PrevIcon from './PrevIcon.svelte';
  import NextIcon from './NextIcon.svelte';

  interface Props {
    currentTab?: 'search' | 'liked' | 'saved' | 'playlists' | 'jam' | 'settings' | 'history' | 'now_playing';
    onToggleNowPlaying: () => void;
    onSelectTab?: (tab: 'search' | 'liked' | 'saved' | 'playlists' | 'jam' | 'settings' | 'history' | 'now_playing') => void;
  }

  let { currentTab, onToggleNowPlaying, onSelectTab }: Props = $props();

  let isMobilePlayer = $state(isMobile());
  let isExperimental = $derived(settings.experimentalUi);
  let useBottomNav = $derived(isMobilePlayer && isExperimental);
  let bottomBarEl = $state<HTMLDivElement | null>(null);
  let miniDiscEl = $state<HTMLDivElement | null>(null);
  let miniSpinEl = $state<HTMLDivElement | null>(null);
  let miniTitleEl = $state<HTMLDivElement | null>(null);
  let miniArtistEl = $state<HTMLParagraphElement | null>(null);
  let miniPlayEl = $state<HTMLDivElement | null>(null);
  let miniWaveEl = $state<HTMLDivElement | null>(null);

  $effect(() => {
    const _ = useBottomNav;
    mobilePlayerMorph.invalidateGeometry();
  });

  let barSwipeMode: 'none' | 'up' | 'dismiss-x' | 'ignored' = 'none';
  let barStartX = 0;
  let barStartY = 0;
  let barLastX = 0;
  let barLastTime = 0;
  let barSmoothedVelX = 0;
  let dismissOffsetX = 0;
  let dismissVelX = 0;
  let dismissDragRafId: number | null = null;
  let dismissSpringRafId: number | null = null;
  let isDismissAnimatingOut = false;
  let suppressClickUntil = 0;

  let isDesktopScrubbing = $state(false);
  let desktopScrubRatio = $state<number | null>(null);
  let desktopHoverRatio = $state<number | null>(null);

  function computeBarRatio(clientX: number): number | null {
    if (!bottomBarEl) return null;
    const rect = bottomBarEl.getBoundingClientRect();
    if (rect.width <= 0) return null;
    return clamp((clientX - rect.left) / rect.width, 0, 1);
  }

  function isInteractiveBarTarget(target: EventTarget | null): boolean {
    const el = target as HTMLElement | null;
    if (!el) return false;
    return Boolean(el.closest('button, input, a, [role="button"], [data-no-scrub]'));
  }

  function handleDesktopPointerDown(e: PointerEvent) {
    if (isMobilePlayer || !isExperimental || e.button !== 0 || isInteractiveBarTarget(e.target)) return;
    if (!bottomBarEl || player.duration <= 0) return;
    const r = computeBarRatio(e.clientX);
    if (r === null) return;
    isDesktopScrubbing = true;
    desktopScrubRatio = r;
    desktopHoverRatio = r;
    try { bottomBarEl.setPointerCapture(e.pointerId); } catch {}
  }

  function handleDesktopPointerMove(e: PointerEvent) {
    if (isMobilePlayer || !isExperimental) return;
    if (isDesktopScrubbing) {
      const r = computeBarRatio(e.clientX);
      if (r !== null) {
        desktopScrubRatio = r;
        desktopHoverRatio = r;
      }
      return;
    }
    if (isInteractiveBarTarget(e.target)) {
      desktopHoverRatio = null;
      return;
    }
    desktopHoverRatio = computeBarRatio(e.clientX);
  }

  function handleDesktopPointerUp(e: PointerEvent) {
    if (!isDesktopScrubbing) return;
    const r = computeBarRatio(e.clientX) ?? desktopScrubRatio;
    isDesktopScrubbing = false;
    desktopScrubRatio = null;
    try { bottomBarEl?.releasePointerCapture(e.pointerId); } catch {}
    if (r !== null && player.duration > 0) {
      player.seek(r * player.duration);
    }
  }

  function handleDesktopPointerLeave() {
    if (!isDesktopScrubbing) {
      desktopHoverRatio = null;
    }
  }

  function cancelDismissAnimations() {
    if (dismissDragRafId !== null) {
      cancelAnimationFrame(dismissDragRafId);
      dismissDragRafId = null;
    }
    if (dismissSpringRafId !== null) {
      cancelAnimationFrame(dismissSpringRafId);
      dismissSpringRafId = null;
    }
    isDismissAnimatingOut = false;
  }

  function applyDismissPose(offsetX: number) {
    if (!bottomBarEl) return;
    if (Math.abs(offsetX) < 0.25 && barSwipeMode !== 'dismiss-x' && dismissSpringRafId === null) {
      bottomBarEl.style.transform = '';
      bottomBarEl.style.opacity = '';
      return;
    }
    const barW = bottomBarEl.offsetWidth || (typeof window !== 'undefined' ? window.innerWidth : 360);
    const ratio = clamp(Math.abs(offsetX) / Math.max(120, barW * 0.85), 0, 1);
    const scale = lerp(1, 0.96, ratio);
    const opacity = lerp(1, 0.08, ratio);
    bottomBarEl.style.transform = `translate3d(${offsetX.toFixed(2)}px, 0, 0) scale(${scale.toFixed(4)})`;
    bottomBarEl.style.opacity = opacity.toFixed(3);
  }

  function animateDismissTo(targetX: number, initialVelX: number, commitRemove: boolean) {
    cancelDismissAnimations();
    isDismissAnimatingOut = commitRemove;
    const startX = dismissOffsetX;
    const startTime = performance.now();
    const omega = commitRemove ? 22.0 : 19.5;
    const barW = bottomBarEl?.offsetWidth || (typeof window !== 'undefined' ? window.innerWidth : 360);

    const tick = (now: number) => {
      const elapsedSec = (now - startTime) / 1000;
      const sample = evaluateCriticalSpring(startX, initialVelX, targetX, omega, elapsedSec);
      dismissOffsetX = sample.value;
      dismissVelX = sample.velocity;
      applyDismissPose(dismissOffsetX);

      const finishedDismiss =
        commitRemove && (Math.abs(dismissOffsetX) >= barW + 24 || sample.done);
      const finishedSnapBack =
        !commitRemove && (sample.done || (Math.abs(sample.value) < 0.4 && Math.abs(sample.velocity) < 5));

      if (finishedDismiss) {
        dismissSpringRafId = null;
        isDismissAnimatingOut = false;
        dismissOffsetX = 0;
        dismissVelX = 0;
        if (bottomBarEl) {
          bottomBarEl.style.transform = '';
          bottomBarEl.style.opacity = '';
        }
        mobilePlayerMorph.resetClosed();
        player.dismissCurrentSong();
        return;
      }

      if (finishedSnapBack) {
        dismissSpringRafId = null;
        dismissOffsetX = 0;
        dismissVelX = 0;
        applyDismissPose(0);
        return;
      }

      dismissSpringRafId = requestAnimationFrame(tick);
    };

    dismissSpringRafId = requestAnimationFrame(tick);
  }

  onMount(() => {
    isMobilePlayer = isMobile();
    return () => {
      cancelDismissAnimations();
      mobilePlayerMorph.setMiniPlayerElements(null, null, null);
    };
  });

  $effect(() => {
    const _songId = player.currentSong?.id;
    if (_songId) {
      cancelDismissAnimations();
      dismissOffsetX = 0;
      dismissVelX = 0;
      applyDismissPose(0);
    }
  });

  $effect(() => {
    const squircleMode = useBottomNav;
    if (isMobilePlayer && player.currentSong && bottomBarEl) {
      mobilePlayerMorph.setMiniPlayerElements(
        bottomBarEl,
        miniDiscEl,
        squircleMode ? null : miniSpinEl,
        squircleMode,
        squircleMode
          ? { titleEl: miniTitleEl, artistEl: miniArtistEl, playEl: miniPlayEl, waveEl: miniWaveEl }
          : undefined
      );
    } else {
      mobilePlayerMorph.setMiniPlayerElements(null, null, null, false);
    }
  });

  function handleBarTouchStart(e: TouchEvent) {
    if (!isMobilePlayer || e.touches.length !== 1 || isDismissAnimatingOut) {
      barSwipeMode = 'none';
      return;
    }
    const target = e.target as HTMLElement | null;
    if (target?.closest('[data-no-card-swipe], canvas')) {
      barSwipeMode = 'none';
      return;
    }
    if (dismissSpringRafId !== null) {
      cancelDismissAnimations();
    }
    const touch = e.touches[0];
    barStartX = touch.clientX;
    barStartY = touch.clientY;
    barLastX = touch.clientX;
    barLastTime = performance.now();
    barSmoothedVelX = 0;
    barSwipeMode = 'none';
  }

  function handleBarTouchMove(e: TouchEvent) {
    if (!isMobilePlayer || e.touches.length !== 1 || barSwipeMode === 'ignored' || isDismissAnimatingOut) return;
    const touch = e.touches[0];
    const dx = touch.clientX - barStartX;
    const dy = touch.clientY - barStartY;
    const now = performance.now();
    const dtMs = now - barLastTime;
    if (dtMs >= 2) {
      const instVx = ((touch.clientX - barLastX) / dtMs) * 1000;
      barSmoothedVelX = barSmoothedVelX * 0.45 + instVx * 0.55;
      barLastX = touch.clientX;
      barLastTime = now;
    }

    if (barSwipeMode === 'none') {
      if (Math.hypot(dx, dy) < 8) return;
      if (dy < -8 && Math.abs(dy) > Math.abs(dx) * 1.08 && Math.abs(dismissOffsetX) < 4) {
        barSwipeMode = 'up';
        mobilePlayerMorph.beginDrag(touch.clientY);
        if (e.cancelable) e.preventDefault();
      } else if (
        Math.abs(dx) > 8 &&
        Math.abs(dx) > Math.abs(dy) * 1.15 &&
        currentTab !== 'now_playing' &&
        mobilePlayerMorph.getProgress() < 0.05
      ) {
        barSwipeMode = 'dismiss-x';
        dismissOffsetX = dx;
        applyDismissPose(dismissOffsetX);
        if (e.cancelable) e.preventDefault();
      } else if (Math.hypot(dx, dy) > 12) {
        barSwipeMode = 'ignored';
      }
      return;
    }

    if (barSwipeMode === 'up') {
      mobilePlayerMorph.updateDrag(touch.clientY);
      if (e.cancelable) e.preventDefault();
    } else if (barSwipeMode === 'dismiss-x') {
      const barW = bottomBarEl?.offsetWidth || 380;
      dismissOffsetX = clamp(dx, -barW * 1.15, barW * 1.15);
      if (dismissDragRafId === null) {
        dismissDragRafId = requestAnimationFrame(() => {
          dismissDragRafId = null;
          if (barSwipeMode === 'dismiss-x') {
            applyDismissPose(dismissOffsetX);
          }
        });
      }
      if (e.cancelable) e.preventDefault();
    }
  }

  function handleBarTouchEnd(e: TouchEvent) {
    if (barSwipeMode === 'up') {
      suppressClickUntil = Date.now() + 280;
      mobilePlayerMorph.endDrag(e.type === 'touchcancel');
    } else if (barSwipeMode === 'dismiss-x') {
      suppressClickUntil = Date.now() + 300;
      if (dismissDragRafId !== null) {
        cancelAnimationFrame(dismissDragRafId);
        dismissDragRafId = null;
      }
      applyDismissPose(dismissOffsetX);
      const barW = bottomBarEl?.offsetWidth || (typeof window !== 'undefined' ? window.innerWidth : 360);
      const staleMs = performance.now() - barLastTime;
      const releaseVx = staleMs < 95 ? clamp(barSmoothedVelX, -3200, 3200) : 0;
      const cancelled = e.type === 'touchcancel';
      const threshold = Math.min(110, barW * 0.3);
      const flickLeft = releaseVx < -420 && dismissOffsetX < -12;
      const flickRight = releaseVx > 420 && dismissOffsetX > 12;
      const draggedEnough = Math.abs(dismissOffsetX) > threshold;
      const shouldDismiss = !cancelled && (flickLeft || flickRight || draggedEnough);

      if (shouldDismiss) {
        const dir = flickRight ? 1 : flickLeft ? -1 : (dismissOffsetX >= 0 ? 1 : -1);
        const exitTargetX = dir * (barW + 48);
        const launchVel = dir > 0 ? Math.max(releaseVx, 680) : Math.min(releaseVx, -680);
        animateDismissTo(exitTargetX, launchVel, true);
      } else {
        animateDismissTo(0, releaseVx, false);
      }
    }
    barSwipeMode = 'none';
  }

  function handleBarClickCapture(e: MouseEvent) {
    if (Date.now() < suppressClickUntil) {
      e.preventDefault();
      e.stopPropagation();
    }
  }

  let showPlaylistMenu = $state(false);
  let showCreateInput = $state(false);
  let newPlaylistInput = $state('');
  let playlistPopupEl = $state<HTMLDivElement | null>(null);
  let playlistButtonEl = $state<HTMLButtonElement | null>(null);
  let createInputEl = $state<HTMLInputElement | null>(null);

  let isCurrentSongInAnyPlaylist = $derived(
    player.currentSong ? playlistStore.isSongInAnyPlaylist(player.currentSong.id) : false
  );

  $effect(() => {
    if (showCreateInput) {
      return navigationStore.register('bp_create_input', 60, () => {
        showCreateInput = false;
        return true;
      });
    }
  });

  $effect(() => {
    if (showPlaylistMenu) {
      return navigationStore.register('bp_playlist_menu', 50, () => {
        showPlaylistMenu = false;
        showCreateInput = false;
        return true;
      });
    }
  });

  function toggleCreateInput() {
    showCreateInput = !showCreateInput;
    if (showCreateInput) {
      requestAnimationFrame(() => {
        createInputEl?.focus();
      });
    }
  }

  function onWindowClick(e: MouseEvent) {
    if (
      showPlaylistMenu &&
      playlistPopupEl &&
      !playlistPopupEl.contains(e.target as Node) &&
      !playlistButtonEl?.contains(e.target as Node)
    ) {
      showPlaylistMenu = false;
      showCreateInput = false;
    }
  }

  function onWindowKeydown(e: KeyboardEvent) {
    if (e.key === 'Escape' && showPlaylistMenu) {
      showPlaylistMenu = false;
      showCreateInput = false;
    }
  }

  async function handleCreatePlaylistInMenu() {
    const pl = await playlistStore.create(newPlaylistInput);
    if (!pl) return;
    if (player.currentSong) {
      await playlistStore.toggleSong(pl.id, player.currentSong);
    }
    newPlaylistInput = '';
    showCreateInput = false;
  }

  let titleContainerEl = $state<HTMLDivElement | null>(null);
  let measureSpanEl = $state<HTMLSpanElement | null>(null);
  let isTitleOverflowing = $state<boolean>(false);
  let marqueeDuration = $state<number>(10);

  function getCleanArtist(song: { title: string; artist: string; album?: string }): string {
    const art = (song.artist || '').trim();
    if (!art || art.toLowerCase() === 'song' || art.toLowerCase() === 'unknown artist') {
      if (song.title.includes(' - ')) {
        const p0 = song.title.split(' - ')[0].trim();
        if (p0) return p0;
      }
      if (song.album && song.album.toLowerCase() !== 'song') {
        return song.album;
      }
      return 'Unknown Artist';
    }
    return art;
  }

  function getCleanTitle(song: { title: string; artist: string }): string {
    const t = (song.title || '').trim();
    if (t.includes(' - ')) {
      const parts = t.split(' - ');
      if (parts.length === 2 && parts[1].trim()) {
        return parts[1].trim();
      }
    }
    return t;
  }

  function checkTitleOverflow() {
    if (!titleContainerEl || !measureSpanEl || !player.currentSong) {
      isTitleOverflowing = false;
      return;
    }
    const textWidth = measureSpanEl.offsetWidth;
    const containerWidth = titleContainerEl.clientWidth;
    if (containerWidth > 0 && textWidth > containerWidth) {
      isTitleOverflowing = true;
      // Constant velocity scrolling: ~35px per second
      marqueeDuration = Math.max(6, (textWidth + 32) / 35);
    } else {
      isTitleOverflowing = false;
    }
  }

  $effect(() => {
    const title = player.currentSong ? getCleanTitle(player.currentSong) : '';
    if (title) {
      requestAnimationFrame(() => {
        checkTitleOverflow();
      });
    }
  });

  $effect(() => {
    if (!titleContainerEl) return;
    const ro = new ResizeObserver(() => {
      checkTitleOverflow();
    });
    ro.observe(titleContainerEl);
    return () => ro.disconnect();
  });
</script>

<svelte:window onclick={onWindowClick} onkeydown={onWindowKeydown} />

{#if player.currentSong}
  <!-- Hidden measuring element to detect exact title overflow in pixels -->
  <span
    bind:this={measureSpanEl}
    class="text-xs sm:text-sm font-medium whitespace-nowrap pointer-events-none"
    style="position: fixed; top: -9999px; left: -9999px; visibility: hidden; opacity: 0;"
  >
    {getCleanTitle(player.currentSong)}
  </span>

  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div
    bind:this={bottomBarEl}
    ontouchstart={handleBarTouchStart}
    ontouchmove={handleBarTouchMove}
    ontouchend={handleBarTouchEnd}
    ontouchcancel={handleBarTouchEnd}
    onpointerdown={handleDesktopPointerDown}
    onpointermove={handleDesktopPointerMove}
    onpointerup={handleDesktopPointerUp}
    onpointercancel={handleDesktopPointerUp}
    onpointerleave={handleDesktopPointerLeave}
    onclickcapture={handleBarClickCapture}
    class="fixed z-40 flex select-none font-sans overflow-visible {useBottomNav
      ? 'left-3 right-3 h-[4.65rem] flex-col justify-between rounded-2xl vibes-squircle bg-[#101016]/96 shadow-[0_14px_38px_rgba(0,0,0,0.88),inset_0_1px_0_rgba(255,255,255,0.10)] px-3.5 pt-1.5 pb-1 will-change-[transform,opacity]'
      : isMobilePlayer
        ? 'left-0 right-0 bottom-0 items-center justify-between bg-[#0a0a0c] will-change-[transform,opacity] px-4 shadow-2xl'
        : isExperimental
          ? 'left-[4.75rem] right-4 bottom-3 h-[4.75rem] items-center justify-between rounded-3xl vibes-squircle bg-[#0f0f15]/92 shadow-[0_18px_48px_rgba(0,0,0,0.84),inset_0_1px_0_rgba(255,255,255,0.10)] px-5 transition-[transform,opacity] duration-300 ' + (desktopHoverRatio !== null || isDesktopScrubbing ? 'cursor-ew-resize' : '')
          : 'left-0 right-0 bottom-0 h-20 items-center justify-between bg-black/95 transition-[transform,opacity] duration-300 px-4 sm:px-6 shadow-2xl'}"
    style="{useBottomNav ? 'bottom: calc(3.5rem + env(safe-area-inset-bottom, 0px) + 0.55rem); touch-action: none;' : isMobilePlayer ? 'height: calc(5rem + env(safe-area-inset-bottom, 0px)); padding-bottom: env(safe-area-inset-bottom, 0px); touch-action: none;' : ''}"
  >
    {#if isExperimental && !isMobilePlayer}
      <!-- Liquid Water Progress Fill (Desktop Experimental only; Mobile uses unified 1:1 WaveProgressBar) -->
      <div
        class="absolute inset-0 rounded-3xl vibes-squircle overflow-hidden pointer-events-none z-0"
      >
        <LiquidProgressFill
          variant="desktop"
          overrideRatio={desktopScrubRatio}
          hoverRatio={desktopHoverRatio}
          active={currentTab !== 'now_playing'}
        />
      </div>
    {/if}

    {#if isMobilePlayer}
      {#if !useBottomNav}
        <!-- Animated Wave Progress Bar for Classic Mobile -->
        <div
          data-no-card-swipe="true"
          class="absolute flex items-center z-30 select-none overflow-hidden top-0 right-0 h-4 -translate-y-2"
          style="left: 84px;"
        >
          <WaveProgressBar
            height={16}
            amplitude={2.0}
            wavelength={18}
            thumbRadius={3.5}
            class="w-full"
            active={isMobilePlayer && currentTab !== 'now_playing'}
          />
        </div>
      {/if}

      <!-- Android Mobile Bottom Player Layout -->
      <!-- svelte-ignore a11y_click_events_have_key_events -->
      <!-- svelte-ignore a11y_no_static_element_interactions -->
      <div
        onclick={onToggleNowPlaying}
        class="flex items-center justify-between w-full {useBottomNav ? 'flex-1 min-h-0' : 'h-full'} relative z-10 cursor-pointer"
      >
        <!-- Left: Clean Squircle (Experimental) or Rotating Disc (Classic) + Title + Artist -->
        <div class="flex items-center {useBottomNav ? 'gap-3 pr-2' : 'gap-3 pr-3'} min-w-0 flex-1">
          {#if useBottomNav}
            <!-- Clean Apple G2 Squircle Artwork (Experimental UI) -->
            <div
              bind:this={miniDiscEl}
              class="relative w-11 h-11 rounded-xl vibes-squircle vibes-squircle-art overflow-hidden bg-[#14141c] shadow-[0_6px_18px_rgba(0,0,0,0.55)] flex items-center justify-center flex-shrink-0 will-change-[transform,opacity]"
              aria-label="Open Now Playing"
            >
              <TrackImage
                src={player.currentSong.thumb}
                songId={player.currentSong.id}
                alt={player.currentSong.title}
                class="w-full h-full object-cover select-none pointer-events-none"
                iconClass="w-5 h-5 text-neutral-500"
                highQuality={false}
                eager={true}
              />

              {#if player.isLoading}
                <div class="absolute inset-0 bg-black/65 rounded-xl vibes-squircle flex items-center justify-center z-10">
                  <div class="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin"></div>
                </div>
              {/if}
            </div>
          {:else}
            <!-- Classic Rotating Vinyl/CD Artwork -->
            <div
              bind:this={miniDiscEl}
              class="relative w-16 h-16 -translate-y-3 shadow-[0_8px_24px_rgba(0,0,0,0.85)] rounded-full flex items-center justify-center flex-shrink-0 will-change-[transform,opacity]"
              aria-label="Open Now Playing"
            >
              <div
                bind:this={miniSpinEl}
                class="relative w-full h-full rounded-full overflow-hidden cd-disc {player.isPlaying && currentTab !== 'now_playing' ? '' : 'cd-paused'}"
              >
                <TrackImage
                  src={player.currentSong.thumb}
                  songId={player.currentSong.id}
                  alt={player.currentSong.title}
                  class="w-full h-full object-cover select-none pointer-events-none"
                  iconClass="w-6 h-6 text-neutral-500"
                  highQuality={false}
                />

                <div class="absolute inset-0 rounded-full bg-gradient-to-tr from-white/15 via-transparent to-white/20 pointer-events-none"></div>
                <div class="absolute inset-2 rounded-full border border-white/10 pointer-events-none"></div>
                <div class="absolute inset-4 rounded-full border border-white/[0.07] pointer-events-none"></div>
                <div class="absolute inset-0 flex items-center justify-center pointer-events-none">
                  <div class="w-4 h-4 rounded-full bg-black/95 flex items-center justify-center shadow-lg">
                    <div class="w-1.5 h-1.5 rounded-full bg-neutral-200 shadow-sm"></div>
                  </div>
                </div>
              </div>

              {#if player.isLoading}
                <div class="absolute inset-0 bg-black/70 rounded-full flex items-center justify-center z-10">
                  <div class="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin"></div>
                </div>
              {/if}
            </div>
          {/if}

          <!-- Title & Artist -->
          <div class="flex flex-col min-w-0 flex-1 overflow-hidden">
            <div class="flex items-center min-w-0">
              <div
                bind:this={miniTitleEl}
                class="flex-1 min-w-0 overflow-hidden relative text-sm leading-tight"
              >
                <div
                  bind:this={titleContainerEl}
                  class="w-full min-w-0 overflow-hidden relative"
                  style={isTitleOverflowing ? 'mask-image: linear-gradient(to right, black calc(100% - 16px), transparent 100%); -webkit-mask-image: linear-gradient(to right, black calc(100% - 16px), transparent 100%);' : ''}
                >
                  {#if isTitleOverflowing}
                    <div
                      class="inline-flex marquee-track will-change-transform cursor-pointer"
                      style="animation-duration: {marqueeDuration}s; animation-play-state: {isMobilePlayer && currentTab === 'now_playing' ? 'paused' : 'running'};"
                    >
                      <span class="pr-8 whitespace-nowrap text-sm {useBottomNav ? 'font-semibold' : 'font-medium'} text-white">{getCleanTitle(player.currentSong)}</span>
                      <span class="pr-8 whitespace-nowrap text-sm {useBottomNav ? 'font-semibold' : 'font-medium'} text-white" aria-hidden="true">{getCleanTitle(player.currentSong)}</span>
                    </div>
                  {:else}
                    <p class="text-sm {useBottomNav ? 'font-semibold' : 'font-medium'} text-white truncate text-left block w-full">
                      {getCleanTitle(player.currentSong)}
                    </p>
                  {/if}
                </div>
              </div>
            </div>
            <div class="flex items-center gap-2 mt-0.5 min-w-0">
              <p
                bind:this={miniArtistEl}
                class="text-xs {useBottomNav ? 'text-neutral-400 font-medium' : 'text-neutral-400 font-normal'} truncate"
              >
                {getCleanArtist(player.currentSong)}
              </p>
              {#if jamStore.status === 'connected'}
                <button
                  type="button"
                  onclick={(e) => { e.stopPropagation(); onSelectTab ? onSelectTab('jam') : jamStore.open(); }}
                  class="inline-flex items-center gap-1 text-[11px] font-semibold font-mono text-accent tabular-nums flex-shrink-0 cursor-pointer hover:opacity-80 active:scale-95 transition-opacity"
                  title="Jam"
                  aria-label="Jam"
                >
                  <span class="w-1.5 h-1.5 rounded-full bg-accent"></span>
                  <span>{jamStore.peerCount}</span>
                </button>
              {/if}
            </div>
          </div>
        </div>

        <!-- Right: Play/Pause Only in Minimal Experimental UI (Next preserved only in Classic) -->
        <!-- svelte-ignore a11y_click_events_have_key_events -->
        <!-- svelte-ignore a11y_no_static_element_interactions -->
        <div
          data-no-card-swipe="true"
          class="flex items-center {useBottomNav ? 'gap-1' : 'gap-2.5'} flex-shrink-0"
          onclick={(e) => e.stopPropagation()}
        >
          <!-- Play / Pause -->
          <button
            onclick={(e) => { e.stopPropagation(); player.togglePlay(); }}
            class="text-white active:scale-90 transition-transform duration-150 cursor-pointer flex items-center justify-center flex-shrink-0 {useBottomNav ? 'w-10 h-10 rounded-full hover:bg-white/10' : 'p-1'}"
            aria-label={player.isPlaying ? 'Pause' : 'Play'}
          >
            <div bind:this={miniPlayEl} class="inline-flex items-center justify-center flex-shrink-0">
              <PlayPauseIcon
                isPlaying={player.isPlaying}
                isLoading={player.isLoading}
                paused={isMobilePlayer && currentTab === 'now_playing'}
                size={useBottomNav ? 28 : 30}
              />
            </div>
          </button>

          {#if !useBottomNav}
            <!-- Next (Classic mode only) -->
            <button
              onclick={(e) => { e.stopPropagation(); player.next(); }}
              class="w-10 h-10 rounded-full flex items-center justify-center text-neutral-300 hover:text-white hover:bg-white/10 active:scale-90 transition-[transform,color] duration-150 cursor-pointer flex-shrink-0"
              aria-label="Next track"
            >
              <NextIcon size={20} />
            </button>
          {/if}
        </div>
      </div>

      {#if useBottomNav}
        <!-- Exact same unified WaveProgressBar tucked cleanly along bottom of floating capsule -->
        <div
          bind:this={miniWaveEl}
          class="w-full h-[16px] flex items-center pointer-events-none flex-shrink-0 relative z-10"
        >
          <WaveProgressBar
            height={16}
            interactive={false}
            class="w-full"
            active={isMobilePlayer && currentTab !== 'now_playing'}
          />
        </div>
      {/if}
    {:else}
      <!-- Left Section: Track Artwork & Info (Expanded width for song name) -->
      <div class="relative z-10 flex items-center gap-4 min-w-0 w-72 sm:w-80 md:w-96 flex-shrink-0">
      {#if isExperimental}
        <!-- Clean Apple G2 Squircle Artwork (Experimental Desktop UI) -->
        <button
          onclick={onToggleNowPlaying}
          class="relative w-12 h-12 sm:w-14 sm:h-14 rounded-2xl vibes-squircle vibes-squircle-art overflow-hidden bg-[#14141c] flex items-center justify-center flex-shrink-0 cursor-pointer group shadow-[0_8px_24px_rgba(0,0,0,0.65)] hover:scale-105 transition-transform duration-200"
          title="Open Now Playing"
        >
          <TrackImage
            src={player.currentSong.thumb}
            songId={player.currentSong.id}
            alt={player.currentSong.title}
            class="w-full h-full object-cover select-none pointer-events-none"
            iconClass="w-6 h-6 text-neutral-500"
            highQuality={false}
          />

          {#if player.isLoading}
            <div class="absolute inset-0 bg-black/65 rounded-2xl vibes-squircle flex items-center justify-center z-10">
              <div class="w-5 h-5 border-2 border-white border-t-transparent rounded-full animate-spin"></div>
            </div>
          {/if}

          <div class="absolute inset-0 bg-black/40 rounded-2xl vibes-squircle opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center z-10 pointer-events-none">
            <svg class="w-5 h-5 text-white" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 8V4m0 0h4M4 4l5 5m11-1V4m0 0h-4m4 0l-5 5M4 16v4m0 0h4m-4 0l5-5m11 5l-5-5m5 5v-4m0 4h-4" />
            </svg>
          </div>
        </button>
      {:else}
        <!-- Classic Floating Vinyl/CD Artwork Poking Out of the Bottom Player Bar -->
        <button
          onclick={onToggleNowPlaying}
          class="relative w-16 h-16 sm:w-[72px] sm:h-[72px] -translate-y-3 sm:-translate-y-4 rounded-full flex items-center justify-center flex-shrink-0 cursor-pointer group shadow-[0_8px_24px_rgba(0,0,0,0.85)] hover:scale-105 transition-transform duration-200"
          title="Open Now Playing"
        >
          <!-- The Spinning Circular Disc -->
          <div class="relative w-full h-full rounded-full overflow-hidden cd-disc {player.isPlaying ? '' : 'cd-paused'}">
            <TrackImage
              src={player.currentSong.thumb}
              songId={player.currentSong.id}
              alt={player.currentSong.title}
              class="w-full h-full object-cover select-none pointer-events-none"
              iconClass="w-6 h-6 text-neutral-500"
              highQuality={false}
            />

            <div class="absolute inset-0 rounded-full bg-gradient-to-tr from-white/15 via-transparent to-white/20 pointer-events-none"></div>
            <div class="absolute inset-2 rounded-full border border-white/10 pointer-events-none"></div>
            <div class="absolute inset-4 rounded-full border border-white/[0.07] pointer-events-none"></div>
            <div class="absolute inset-0 flex items-center justify-center pointer-events-none">
              <div class="w-4 h-4 rounded-full bg-black/95 flex items-center justify-center shadow-lg">
                <div class="w-1.5 h-1.5 rounded-full bg-neutral-200 shadow-sm"></div>
              </div>
            </div>
          </div>

          {#if player.isLoading}
            <div class="absolute inset-0 bg-black/70 rounded-full flex items-center justify-center z-10">
              <div class="w-5 h-5 border-2 border-white border-t-transparent rounded-full animate-spin"></div>
            </div>
          {/if}

          <div class="absolute inset-0 bg-black/40 rounded-full opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center z-10 pointer-events-none">
            <svg class="w-5 h-5 text-white" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 8V4m0 0h4M4 4l5 5m11-1V4m0 0h-4m4 0l-5 5M4 16v4m0 0h4m-4 0l5-5m11 5l-5-5m5 5v-4m0 4h-4" />
            </svg>
          </div>
        </button>
      {/if}

      <!-- Metadata with Wide Space & Smooth Marquee for Long Names -->
      <div class="flex flex-col min-w-0 flex-1 overflow-hidden {isExperimental ? '[text-shadow:0_1px_2px_rgba(0,0,0,0.85)]' : ''}">
        <div class="flex items-center gap-1.5 min-w-0">
          <div
            bind:this={titleContainerEl}
            class="flex-1 min-w-0 overflow-hidden relative"
            style={isTitleOverflowing ? 'mask-image: linear-gradient(to right, black calc(100% - 16px), transparent 100%); -webkit-mask-image: linear-gradient(to right, black calc(100% - 16px), transparent 100%);' : ''}
          >
            {#if isTitleOverflowing}
              <div
                class="inline-flex marquee-track will-change-transform cursor-pointer"
                style="animation-duration: {marqueeDuration}s;"
                onclick={onToggleNowPlaying}
                role="button"
                tabindex="0"
                onkeydown={(e) => { if (e.key === 'Enter' || e.key === ' ') onToggleNowPlaying(); }}
                title={getCleanTitle(player.currentSong)}
              >
                <span class="pr-8 whitespace-nowrap text-xs sm:text-sm font-medium text-white">{getCleanTitle(player.currentSong)}</span>
                <span class="pr-8 whitespace-nowrap text-xs sm:text-sm font-medium text-white" aria-hidden="true">{getCleanTitle(player.currentSong)}</span>
              </div>
            {:else}
              <button
                onclick={onToggleNowPlaying}
                class="text-xs sm:text-sm font-medium text-white truncate text-left hover:underline cursor-pointer block w-full"
                title={getCleanTitle(player.currentSong)}
              >
                {getCleanTitle(player.currentSong)}
              </button>
            {/if}
          </div>
        </div>
        <div class="flex items-center gap-2 mt-0.5 min-w-0">
          <button
            type="button"
            onclick={onToggleNowPlaying}
            class="text-xs text-neutral-400 font-normal truncate hover:text-neutral-200 cursor-pointer text-left block"
            title={getCleanArtist(player.currentSong)}
          >
            {getCleanArtist(player.currentSong)}
          </button>
          {#if jamStore.status === 'connected'}
            <button
              type="button"
              onclick={() => onSelectTab ? onSelectTab('jam') : jamStore.open()}
              class="inline-flex items-center gap-1 text-[11px] font-semibold font-mono text-accent tabular-nums flex-shrink-0 cursor-pointer hover:opacity-80 active:scale-95 transition-opacity"
              title="Jam"
              aria-label="Jam"
            >
              <span class="w-1.5 h-1.5 rounded-full bg-accent"></span>
              <span>{jamStore.peerCount}</span>
            </button>
          {/if}
        </div>
      </div>
    </div>

    <!-- Center Section: Playback Controls & Wave Scrubber -->
    <div class="relative z-10 flex-1 max-w-2xl px-4 flex flex-col items-center gap-1">
      <!-- Controls Row (Unified, Ergonomic Button Spacing & Sizing) -->
      <div class="flex items-center gap-2 sm:gap-3">
        <!-- Like / Heart Button (Placed where shuffle used to be) -->
        <button
          onclick={() => player.toggleLike()}
          class="w-9 h-9 sm:w-10 sm:h-10 rounded-full flex items-center justify-center text-neutral-400 hover:text-white hover:bg-white/10 active:scale-90 transition-[transform,color] duration-150 cursor-pointer {player.isLiked ? 'text-accent' : ''}"
          title={player.isLiked ? 'Unlike' : 'Like'}
          aria-label={player.isLiked ? 'Unlike' : 'Like'}
        >
          <HeartIcon isLiked={player.isLiked} size={20} strokeWidth={2} />
        </button>

        <!-- Prev -->
        <button
          onclick={() => player.prev()}
          class="w-9 h-9 sm:w-10 sm:h-10 rounded-full flex items-center justify-center text-neutral-400 hover:text-white hover:bg-white/10 active:scale-90 transition-[transform,color] duration-150 cursor-pointer"
          title="Previous track"
          aria-label="Previous track"
        >
          <PrevIcon size={20} />
        </button>

        <!-- Play / Pause -->
        <button
          onclick={() => player.togglePlay()}
          class="text-white hover:scale-110 active:scale-95 transition-transform duration-150 cursor-pointer flex items-center justify-center flex-shrink-0 mx-1.5 p-1"
          title={player.isPlaying ? 'Pause' : 'Play'}
          aria-label={player.isPlaying ? 'Pause' : 'Play'}
        >
          <PlayPauseIcon
            isPlaying={player.isPlaying}
            isLoading={player.isLoading}
            size={32}
          />
        </button>

        <!-- Next -->
        <button
          onclick={() => player.next()}
          class="w-9 h-9 sm:w-10 sm:h-10 rounded-full flex items-center justify-center text-neutral-400 hover:text-white hover:bg-white/10 active:scale-90 transition-[transform,color] duration-150 cursor-pointer"
          title="Next track"
          aria-label="Next track"
        >
          <NextIcon size={20} />
        </button>

        <!-- Repeat / Shuffle (Custom Morphing Icon: Line -> Circle -> 8 Loop Shuffle -> Line) -->
        <button
          onclick={() => player.toggleRepeat()}
          class="w-9 h-9 sm:w-10 sm:h-10 rounded-full flex items-center justify-center text-neutral-400 hover:text-white hover:bg-white/10 active:scale-90 transition-[transform,color] duration-150 cursor-pointer {player.repeatMode !== 'off' ? 'text-accent' : ''}"
          title={player.repeatMode === 'one' ? 'Repeat One (Click for Shuffle)' : player.repeatMode === 'shuffle' ? 'Shuffle (Click for Off)' : 'Sequential (Click for Repeat One)'}
          aria-label="Toggle repeat or shuffle mode"
        >
          <RepeatIcon mode={player.repeatMode} size={30} />
        </button>
      </div>

      <!-- Scrubber Row (Classic uses WaveProgressBar; Experimental uses clean timestamps over full-capsule water fill) -->
      {#if isExperimental}
        {@const displaySec = desktopScrubRatio !== null && player.duration > 0 ? desktopScrubRatio * player.duration : desktopHoverRatio !== null && player.duration > 0 ? desktopHoverRatio * player.duration : player.currentTime}
        <div class="flex items-center justify-center gap-2 text-[11px] font-mono tabular-nums pointer-events-none select-none {desktopHoverRatio !== null || isDesktopScrubbing ? 'text-neutral-200' : 'text-neutral-400/85'} transition-colors [text-shadow:0_1px_2px_rgba(0,0,0,0.85)]">
          <span>{formatTime(displaySec)}</span>
          <span class="text-neutral-500">/</span>
          <span>{formatTime(player.duration)}</span>
        </div>
      {:else}
        <div class="flex items-center gap-2.5 w-full">
          <span class="text-xs text-neutral-500 font-mono w-9 text-right flex-shrink-0">
            {formatTime(player.currentTime)}
          </span>
          <div class="flex-1 flex flex-col justify-center">
            <WaveProgressBar
              height={20}
              amplitude={2.5}
              wavelength={20}
              thumbRadius={4}
              active={!isMobilePlayer}
            />
          </div>
          <span class="text-xs text-neutral-500 font-mono w-9 text-left flex-shrink-0">
            {formatTime(player.duration)}
          </span>
        </div>
      {/if}
    </div>

    <!-- Right Section: Playlist, Download/Saved, Like, Mute & Volume Controls -->
    <div class="relative z-10 flex items-center justify-end gap-2 sm:gap-3 w-60 sm:w-72 flex-shrink-0 text-neutral-400">
      <!-- Playlist Popover -->
      {#if showPlaylistMenu}
        <div
          bind:this={playlistPopupEl}
          data-no-scrub="true"
          class="absolute bottom-14 right-20 sm:right-28 w-60 bg-[#0e0e14]/96 rounded-2xl shadow-[0_20px_54px_rgba(0,0,0,0.9)] p-3 z-50 flex flex-col gap-2.5"
        >
          <!-- Header: Clean Plus on Top Left (No Container), Title "Playlists", No Cross Button -->
          <div class="flex items-center gap-2 px-1">
            <button
              type="button"
              onclick={toggleCreateInput}
              class="text-neutral-400 hover:text-white transition-colors cursor-pointer p-0.5 flex items-center justify-center"
              title="New playlist"
              aria-label="New playlist"
            >
              <svg class="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2">
                <path stroke-linecap="round" stroke-linejoin="round" d="M12 4v16m8-8H4" />
              </svg>
            </button>
            <span class="text-xs font-mono tracking-wider text-neutral-400 select-none">Playlists</span>
          </div>

          <!-- Quick Create Inline Input -->
          {#if showCreateInput}
            <div class="px-1">
              <input
                bind:this={createInputEl}
                type="text"
                maxlength={MAX_PLAYLIST_NAME_LENGTH}
                bind:value={newPlaylistInput}
                oninput={(e) => { newPlaylistInput = playlistStore.sanitizeNameInput((e.currentTarget as HTMLInputElement).value); }}
                onpaste={(e) => { const el = e.currentTarget as HTMLInputElement; playlistStore.notifyIfOversizedPaste(e, newPlaylistInput.length, (el.selectionEnd ?? 0) - (el.selectionStart ?? 0)); }}
                onkeydown={(e) => {
                  if (e.key === 'Enter') handleCreatePlaylistInMenu();
                  if (e.key === 'Escape') showCreateInput = false;
                }}
                placeholder="Playlist name..."
                class="w-full bg-white/[0.06] focus:bg-white/[0.1] rounded-lg px-2.5 py-1 text-xs text-white placeholder-neutral-500 focus:outline-none transition-colors"
              />
            </div>
          {/if}

          <!-- Playlists List -->
          <div class="max-h-48 overflow-y-auto flex flex-col gap-1 no-scrollbar pr-0.5">
            {#if playlistStore.playlists.length === 0}
              <p class="text-center py-4 text-[11px] font-mono text-neutral-500">NO PLAYLISTS YET</p>
            {:else}
              {#each playlistStore.playlists as pl}
                {@const inPl = player.currentSong ? playlistStore.isSongInPlaylist(pl.id, player.currentSong.id) : false}
                <button
                  type="button"
                  onclick={() => player.currentSong && playlistStore.toggleSong(pl.id, player.currentSong)}
                  class="flex items-center justify-between w-full px-2.5 py-2 rounded-lg hover:bg-white/[0.06] transition-colors cursor-pointer text-left group"
                >
                  <div class="flex-1 min-w-0 pr-2">
                    <p class="text-xs font-medium text-white truncate">{pl.name}</p>
                    <p class="text-[10px] font-mono text-neutral-500">{pl.songs.length} {pl.songs.length === 1 ? 'track' : 'tracks'}</p>
                  </div>
                  {#if inPl}
                    <svg class="w-4 h-4 text-accent flex-shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2.5">
                      <path stroke-linecap="round" stroke-linejoin="round" d="M5 13l4 4L19 7" />
                    </svg>
                  {/if}
                </button>
              {/each}
            {/if}
          </div>
        </div>
      {/if}

      <!-- Add to Playlist Action (Just left to the download button) -->
      <button
        bind:this={playlistButtonEl}
        type="button"
        onclick={() => (showPlaylistMenu = !showPlaylistMenu)}
        class="p-1.5 transition-colors cursor-pointer flex-shrink-0 {isCurrentSongInAnyPlaylist ? 'text-accent' : 'text-neutral-500 hover:text-white'}"
        title="Playlists"
        aria-label="Playlists"
      >
        <svg class="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2">
          <path stroke-linecap="round" stroke-linejoin="round" d="M4 6h16M4 12h16M4 18h10" />
        </svg>
      </button>

      <!-- Download / Saved Status (Just left to the heart like icon) -->
      <button
        onclick={() => player.toggleDownload()}
        disabled={player.isDownloading}
        class="p-1.5 transition-colors cursor-pointer flex-shrink-0 {player.isCached ? 'text-accent' : 'text-neutral-500 hover:text-white'}"
        title={player.isDownloading ? 'Downloading...' : player.isCached ? 'Saved offline (click to remove)' : 'Download for offline playback'}
        aria-label="Download or remove song"
      >
        <DownloadIcon isDownloading={player.isDownloading} isSaved={player.isCached} size={18} strokeWidth={2} />
      </button>



      <!-- Mute Toggle -->
      <button onclick={() => player.toggleMute()} class="hover:text-white transition-colors cursor-pointer" title="Mute">
        {#if player.isMuted || player.volume === 0}
          <svg class="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M5.586 15H4a1 1 0 01-1-1v-4a1 1 0 011-1h1.586l4.707-4.707C10.923 3.663 12 4.109 12 5v14c0 .891-1.077 1.337-1.707.707L5.586 15z" />
            <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M17 14l2-2m0 0l2-2m-2 2l-2-2m2 2l2 2" />
          </svg>
        {:else}
          <svg class="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M15.536 8.464a5 5 0 010 7.072m2.828-9.9a9 9 0 010 12.728M5.586 15H4a1 1 0 01-1-1v-4a1 1 0 011-1h1.586l4.707-4.707C10.923 3.663 12 4.109 12 5v14c0 .891-1.077 1.337-1.707.707L5.586 15z" />
          </svg>
        {/if}
      </button>

      <!-- Volume Bar (Identical 3px Thickness, Centered, Non-Clipping 18px Hitbox) -->
      <input
        type="range"
        min="0"
        max="1"
        step="0.01"
        value={player.volume}
        oninput={(e) => player.setVolume(parseFloat((e.target as HTMLInputElement).value))}
        style="background: linear-gradient(to right, var(--accent) 0%, var(--accent) {player.volume * 100}%, rgba(255,255,255,0.12) {player.volume * 100}%, rgba(255,255,255,0.12) 100%); background-size: 100% 3px; background-position: center; background-repeat: no-repeat;"
        class="w-20 sm:w-28 h-[18px] appearance-none cursor-pointer"
        title="Volume"
      />
    </div>
    {/if}
  </div>
{/if}

<style>
  @keyframes marquee {
    0% {
      transform: translate3d(0, 0, 0);
    }
    100% {
      transform: translate3d(-50%, 0, 0);
    }
  }

  .marquee-track {
    animation: marquee 10s linear infinite;
    will-change: transform;
  }

  @keyframes cd-spin {
    from {
      transform: rotate(0deg);
    }
    to {
      transform: rotate(360deg);
    }
  }

  .cd-disc {
    animation: cd-spin 12s linear infinite;
    will-change: transform;
  }

  .cd-paused {
    animation-play-state: paused;
  }
</style>
