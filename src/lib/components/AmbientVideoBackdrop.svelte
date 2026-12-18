<script lang="ts">
  import { onMount, untrack } from 'svelte';
  import type { SongVideoHighlight } from '../types';
  import TrackImage from './TrackImage.svelte';

  interface Props {
    enabled: boolean;
    preload?: boolean;
    highlight: SongVideoHighlight | null;
    songId?: string | null;
    fallbackThumb?: string | null;
    isLoadingHighlight?: boolean;
    isPlaying: boolean;
    roundedClass?: string;
    onVideoCameoChange?: (active: boolean) => void;
  }

  let {
    enabled,
    preload = enabled,
    highlight,
    songId = null,
    fallbackThumb = null,
    isLoadingHighlight = false,
    isPlaying,
    roundedClass = '',
    onVideoCameoChange
  }: Props = $props();

  const INITIAL_DELAY_MS = 450;
  const DEFAULT_CAMEO_MS = 15000;
  const REST_GAP_MS = 12000;
  const FADE_OUT_SETTLE_MS = 950;
  const VIDEO_READY_TIMEOUT_MS = 8500;

  let videoEl = $state<HTMLVideoElement | null>(null);
  let isFrameReady = $state(false);
  let cameoActive = $state(false);
  let hasError = $state(false);
  let isTabVisible = $state(typeof document !== 'undefined' ? document.visibilityState === 'visible' : true);

  let phaseTimer: ReturnType<typeof setTimeout> | null = null;
  let pauseTimer: ReturnType<typeof setTimeout> | null = null;
  let prepSeekTimer: ReturnType<typeof setTimeout> | null = null;
  let readyWatchdogTimer: ReturnType<typeof setTimeout> | null = null;
  let lastTrackKey = '';
  let lastStreamKey = '';
  let lastSeekCycle = -1;
  let cycleIndex = 0;

  function clearAllTimers() {
    if (phaseTimer) {
      clearTimeout(phaseTimer);
      phaseTimer = null;
    }
    if (pauseTimer) {
      clearTimeout(pauseTimer);
      pauseTimer = null;
    }
    if (prepSeekTimer) {
      clearTimeout(prepSeekTimer);
      prepSeekTimer = null;
    }
    if (readyWatchdogTimer) {
      clearTimeout(readyWatchdogTimer);
      readyWatchdogTimer = null;
    }
  }

  function safeMute(el: HTMLVideoElement | null) {
    if (!el) return;
    el.muted = true;
    el.defaultMuted = true;
    try {
      el.volume = 0;
    } catch {
      // ignore read-only volume environments
    }
  }

  function computeSeekTarget(h: SongVideoHighlight, pass = 0): number {
    const windowSpan = Math.max(0, h.end_secs - h.start_secs);
    const offset = windowSpan > 12 && pass % 2 === 1 ? Math.min(3.5, windowSpan * 0.25) : 0;
    const maxAllowed = Math.max(0, (h.duration_secs || h.end_secs) - 4);
    return Math.max(0, Math.min(h.start_secs + offset, maxAllowed));
  }

  // Strictly seeks at most ONCE per cycleIndex so keyframe rounding never triggers a seek loop
  function seekOnceForCycle(pass: number) {
    const el = videoEl;
    if (!el || !highlight || lastSeekCycle === pass) return;
    safeMute(el);
    if (el.readyState < 1) return;

    lastSeekCycle = pass;
    const target = computeSeekTarget(highlight, pass);
    if (Math.abs(el.currentTime - target) > 0.4) {
      try {
        el.currentTime = target;
      } catch {
        // ignore seek errors before metadata completes
      }
    }
    if (el.readyState >= 2 && !isFrameReady) {
      isFrameReady = true;
    }
  }

  function getCameoDurationMs(h: SongVideoHighlight | null): number {
    if (!h) return DEFAULT_CAMEO_MS;
    const spanMs = Math.max(7000, Math.round((h.end_secs - h.start_secs) * 1000));
    return Math.min(DEFAULT_CAMEO_MS, spanMs);
  }

  function startCameoWindow() {
    clearAllTimers();
    if (!enabled || !isTabVisible) return;

    cameoActive = true;

    if (highlight?.stream_url && !hasError && videoEl) {
      safeMute(videoEl);
      seekOnceForCycle(cycleIndex);
      if (isPlaying) {
        void videoEl.play().catch(() => {});
      }
      if (!isFrameReady) {
        readyWatchdogTimer = setTimeout(() => {
          readyWatchdogTimer = null;
          if (!isFrameReady && cameoActive && highlight?.stream_url) {
            hasError = true;
          }
        }, VIDEO_READY_TIMEOUT_MS);
      }
    }

    const cameoMs = getCameoDurationMs(highlight);
    phaseTimer = setTimeout(() => {
      phaseTimer = null;
      beginRestWindow();
    }, cameoMs);
  }

  function beginRestWindow() {
    clearAllTimers();
    cameoActive = false;
    cycleIndex += 1;

    pauseTimer = setTimeout(() => {
      pauseTimer = null;
      if (!cameoActive && videoEl && !videoEl.paused) {
        videoEl.pause();
      }
    }, FADE_OUT_SETTLE_MS);

    if (!enabled || !isTabVisible) return;

    if (highlight?.stream_url && !hasError) {
      prepSeekTimer = setTimeout(() => {
        prepSeekTimer = null;
        if (enabled && highlight && !hasError && isTabVisible) {
          seekOnceForCycle(cycleIndex);
        }
      }, Math.max(1500, REST_GAP_MS - 1800));
    }

    phaseTimer = setTimeout(() => {
      phaseTimer = null;
      startCameoWindow();
    }, REST_GAP_MS);
  }

  onMount(() => {
    const onVisibility = () => {
      isTabVisible = document.visibilityState === 'visible';
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      clearAllTimers();
      if (videoEl) {
        try {
          videoEl.pause();
        } catch {
          // ignore
        }
      }
    };
  });

  $effect(() => {
    const activeTrack = songId || highlight?.song_id || '';
    if (activeTrack !== lastTrackKey) {
      lastTrackKey = activeTrack;
      untrack(() => {
        clearAllTimers();
        cameoActive = false;
        isFrameReady = false;
        hasError = false;
        cycleIndex = 0;
        lastSeekCycle = -1;
      });
    }
  });

  $effect(() => {
    const nextStream = highlight?.stream_url ? `${highlight.song_id}::${highlight.stream_url}` : '';
    if (nextStream !== lastStreamKey) {
      lastStreamKey = nextStream;
      untrack(() => {
        isFrameReady = false;
        hasError = false;
        lastSeekCycle = -1;
        if (nextStream && videoEl && (preload || enabled)) {
          seekOnceForCycle(cycleIndex);
          if (cameoActive && enabled && isPlaying && isTabVisible) {
            void videoEl.play().catch(() => {});
          }
        }
      });
    }
  });

  $effect(() => {
    const activeTrack = songId || highlight?.song_id || '';
    const hasBackdropSource = Boolean(highlight?.stream_url || fallbackThumb);
    const canRun = Boolean(enabled && activeTrack && hasBackdropSource && isPlaying && isTabVisible);

    untrack(() => {
      clearAllTimers();
      if (!canRun) {
        cameoActive = false;
        if (videoEl && !videoEl.paused) {
          videoEl.pause();
        }
        return;
      }

      if (highlight?.stream_url && !hasError) {
        seekOnceForCycle(cycleIndex);
      }
      phaseTimer = setTimeout(() => {
        phaseTimer = null;
        startCameoWindow();
      }, INITIAL_DELAY_MS);
    });

    return () => {
      clearAllTimers();
      cameoActive = false;
      if (videoEl && !videoEl.paused) {
        videoEl.pause();
      }
    };
  });

  function handleLoadedMetadata() {
    safeMute(videoEl);
    seekOnceForCycle(cycleIndex);
    if (cameoActive && enabled && isPlaying && videoEl) {
      void videoEl.play().catch(() => {});
    }
  }

  function handleLoadedDataOrCanPlay() {
    safeMute(videoEl);
    if (!videoEl) return;
    if (videoEl.readyState >= 2) {
      isFrameReady = true;
      if (readyWatchdogTimer) {
        clearTimeout(readyWatchdogTimer);
        readyWatchdogTimer = null;
      }
    }
    if (cameoActive && enabled && isPlaying && videoEl.paused) {
      void videoEl.play().catch(() => {});
    }
  }

  function handleSeekedOrPlaying() {
    safeMute(videoEl);
    isFrameReady = true;
    if (readyWatchdogTimer) {
      clearTimeout(readyWatchdogTimer);
      readyWatchdogTimer = null;
    }
  }

  function handleTimeUpdate() {
    if (!videoEl) return;
    if (!isFrameReady && videoEl.readyState >= 2) {
      isFrameReady = true;
      if (readyWatchdogTimer) {
        clearTimeout(readyWatchdogTimer);
        readyWatchdogTimer = null;
      }
    }
    if (!cameoActive || !highlight) return;
    if (videoEl.currentTime >= highlight.end_secs - 0.15) {
      beginRestWindow();
    }
  }

  function handleError() {
    hasError = true;
    isFrameReady = false;
    if (readyWatchdogTimer) {
      clearTimeout(readyWatchdogTimer);
      readyWatchdogTimer = null;
    }
  }

  let hasLiveVideo = $derived(Boolean(highlight?.stream_url && !hasError));
  let showVideoLayer = $derived(Boolean(enabled && hasLiveVideo && cameoActive && isFrameReady));
  // Only activate animated artwork fallback when song truly lacks playable video (never flash blurry cover while real MV is loading/seeking)
  let showCinemaFallback = $derived(
    Boolean(
      enabled &&
        cameoActive &&
        fallbackThumb &&
        !showVideoLayer &&
        !isLoadingHighlight &&
        (!hasLiveVideo || hasError)
    )
  );
  let showAmbientContainer = $derived(Boolean(enabled && cameoActive && (showVideoLayer || showCinemaFallback)));

  $effect(() => {
    const active = showVideoLayer;
    onVideoCameoChange?.(active);
    return () => {
      if (active) onVideoCameoChange?.(false);
    };
  });
</script>

{#if (preload || enabled) && (hasLiveVideo || fallbackThumb)}
  <div
    aria-hidden="true"
    class="ambient-backdrop-root absolute inset-0 z-[1] pointer-events-none overflow-hidden {roundedClass} transition-opacity ease-in-out {showAmbientContainer ? 'opacity-100 duration-1000' : 'opacity-0 duration-700'}"
  >
    <!-- Fallback Visual Motion Layer ONLY for tracks with no YouTube video / offline -->
    {#if fallbackThumb && (!hasLiveVideo || hasError)}
      <div
        class="absolute inset-0 transition-opacity duration-700 {showCinemaFallback ? 'opacity-100' : 'opacity-0'}"
      >
        <div
          class="w-full h-full vibes-cinema-motion {showCinemaFallback && isPlaying ? '' : 'vibes-motion-paused'}"
        >
          <TrackImage
            src={fallbackThumb}
            {songId}
            alt=""
            highQuality
            eager
            class="w-full h-full object-cover scale-[1.18] blur-md brightness-[0.76] contrast-[1.12] saturate-[1.45] opacity-90"
          />
        </div>
        <div
          class="absolute -inset-1/4 vibes-orb-motion {showCinemaFallback && isPlaying ? '' : 'vibes-motion-paused'}"
          style="background: radial-gradient(circle at 28% 28%, var(--accent-glow) 0%, transparent 46%), radial-gradient(circle at 74% 72%, rgba(255,255,255,0.18) 0%, transparent 46%);"
        ></div>
      </div>
    {/if}

    <!-- Crisp HD Music Video Highlight Backdrop (Zero blur filter for sharp clarity & smooth Android MediaCodec compositing) -->
    {#if hasLiveVideo && highlight}
      {#key highlight.song_id}
        <video
          bind:this={videoEl}
          src={highlight.stream_url}
          muted
          playsinline
          disablePictureInPicture
          disableRemotePlayback
          preload={preload || enabled ? 'auto' : 'metadata'}
          onloadedmetadata={handleLoadedMetadata}
          onloadeddata={handleLoadedDataOrCanPlay}
          oncanplay={handleLoadedDataOrCanPlay}
          onseeked={handleSeekedOrPlaying}
          onplaying={handleSeekedOrPlaying}
          ontimeupdate={handleTimeUpdate}
          onerror={handleError}
          class="ambient-video-el absolute inset-0 w-full h-full object-cover scale-[1.03] brightness-[0.72] contrast-[1.08] saturate-[1.18] transition-opacity duration-700 {showVideoLayer ? 'opacity-95' : 'opacity-0'}"
        ></video>
      {/key}
    {/if}

    <!-- Subtle Theme Color Diffusion Glow -->
    <div
      class="absolute inset-0"
      style="background: radial-gradient(circle at 50% 42%, var(--accent-muted) 0%, transparent 68%);"
    ></div>

    <!-- Calibrated OLED Scrims: keep top/bottom controls legible while preserving clear mid-canvas video -->
    <div
      class="absolute inset-0"
      style="background: linear-gradient(to bottom, rgba(0,0,0,0.72) 0%, rgba(0,0,0,0.14) 24%, rgba(0,0,0,0.12) 58%, rgba(0,0,0,0.86) 100%);"
    ></div>
    <div
      class="absolute inset-0"
      style="background: radial-gradient(ellipse 92% 84% at 50% 42%, transparent 40%, rgba(0,0,0,0.40) 82%, rgba(0,0,0,0.82) 100%);"
    ></div>
  </div>
{/if}

<style>
  .ambient-backdrop-root {
    will-change: opacity;
    transform: translateZ(0);
  }

  .ambient-video-el {
    transform: scale(1.03) translateZ(0);
  }

  @keyframes vibes-cinema-drift {
    0% {
      transform: translate3d(-4%, -2.5%, 0) scale(1.16) rotate(-1deg);
    }
    50% {
      transform: translate3d(4%, 2.5%, 0) scale(1.26) rotate(1.5deg);
    }
    100% {
      transform: translate3d(-4%, -2.5%, 0) scale(1.16) rotate(-1deg);
    }
  }

  @keyframes vibes-orb-orbit {
    0% {
      transform: translate3d(-7%, 5%, 0) scale(1);
    }
    50% {
      transform: translate3d(7%, -6%, 0) scale(1.16);
    }
    100% {
      transform: translate3d(-7%, 5%, 0) scale(1);
    }
  }

  .vibes-cinema-motion {
    animation: vibes-cinema-drift 10s ease-in-out infinite;
    will-change: transform;
  }

  .vibes-orb-motion {
    animation: vibes-orb-orbit 8s ease-in-out infinite;
    will-change: transform;
  }

  .vibes-motion-paused {
    animation-play-state: paused;
  }
</style>
