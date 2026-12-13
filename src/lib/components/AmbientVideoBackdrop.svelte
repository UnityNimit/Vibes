<script lang="ts">
  import { onMount, untrack } from 'svelte';
  import type { SongVideoHighlight } from '../types';
  import TrackImage from './TrackImage.svelte';

  interface Props {
    enabled: boolean;
    highlight: SongVideoHighlight | null;
    songId?: string | null;
    fallbackThumb?: string | null;
    isLoadingHighlight?: boolean;
    isPlaying: boolean;
    roundedClass?: string;
  }

  let {
    enabled,
    highlight,
    songId = null,
    fallbackThumb = null,
    isLoadingHighlight = false,
    isPlaying,
    roundedClass = ''
  }: Props = $props();

  const INITIAL_DELAY_MS = 650;
  const DEFAULT_CAMEO_MS = 14000;
  const REST_GAP_MS = 14000;
  const FADE_OUT_SETTLE_MS = 1000;

  let videoEl = $state<HTMLVideoElement | null>(null);
  let isFrameReady = $state(false);
  let cameoActive = $state(false);
  let hasError = $state(false);
  let isTabVisible = $state(typeof document !== 'undefined' ? document.visibilityState === 'visible' : true);

  let phaseTimer: ReturnType<typeof setTimeout> | null = null;
  let pauseTimer: ReturnType<typeof setTimeout> | null = null;
  let prepSeekTimer: ReturnType<typeof setTimeout> | null = null;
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

  // Strictly seeks at most ONCE per cycleIndex so keyframe rounding (2-5s GOPs) never loops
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
        if (cameoActive && enabled && nextStream && videoEl && isPlaying && isTabVisible) {
          seekOnceForCycle(cycleIndex);
          void videoEl.play().catch(() => {});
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
    if (cameoActive && isPlaying && videoEl) {
      void videoEl.play().catch(() => {});
    }
  }

  function handleLoadedDataOrCanPlay() {
    safeMute(videoEl);
    if (!videoEl) return;
    if (videoEl.readyState >= 2) {
      isFrameReady = true;
    }
    if (cameoActive && isPlaying && videoEl.paused) {
      void videoEl.play().catch(() => {});
    }
  }

  function handleSeekedOrPlaying() {
    safeMute(videoEl);
    isFrameReady = true;
  }

  function handleTimeUpdate() {
    if (!videoEl) return;
    if (!isFrameReady && videoEl.readyState >= 2) {
      isFrameReady = true;
    }
    if (!cameoActive || !highlight) return;
    if (videoEl.currentTime >= highlight.end_secs - 0.15) {
      beginRestWindow();
    }
  }

  function handleError() {
    hasError = true;
    isFrameReady = false;
  }

  let hasLiveVideo = $derived(Boolean(highlight?.stream_url && !hasError));
  let showVideoLayer = $derived(Boolean(enabled && hasLiveVideo && cameoActive && isFrameReady));
  // Every song shows a living full-bleed cameo: real music video when decoded, or Living Album Cinema whenever no MV is active yet
  let showCinemaFallback = $derived(Boolean(enabled && cameoActive && fallbackThumb && !showVideoLayer));
  let showAmbientContainer = $derived(Boolean(enabled && cameoActive && (showVideoLayer || showCinemaFallback)));
</script>

{#if enabled && (hasLiveVideo || fallbackThumb)}
  <div
    aria-hidden="true"
    class="ambient-backdrop-root absolute inset-0 z-[1] pointer-events-none overflow-hidden {roundedClass} transition-opacity ease-in-out {showAmbientContainer ? 'opacity-100 duration-1000' : 'opacity-0 duration-700'}"
  >
    <!-- Tier 2 (100% Song Coverage): Living Atmospheric Artwork Cinema whenever real MV is unavailable/buffering/offline -->
    {#if fallbackThumb}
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
            class="w-full h-full object-cover scale-[1.24] blur-2xl brightness-[0.82] contrast-[1.08] saturate-[1.38] opacity-90"
          />
        </div>
        <div
          class="absolute -inset-1/4 vibes-orb-motion {showCinemaFallback && isPlaying ? '' : 'vibes-motion-paused'}"
          style="background: radial-gradient(circle at 30% 30%, var(--accent-glow) 0%, transparent 48%), radial-gradient(circle at 72% 68%, rgba(255,255,255,0.12) 0%, transparent 46%);"
        ></div>
      </div>
    {/if}

    <!-- Tier 1 (Music Video Highlight): Crisp hardware-composited video without blur() to preserve Android MediaCodec frame output -->
    {#if hasLiveVideo && highlight}
      {#key highlight.song_id}
        <video
          bind:this={videoEl}
          src={highlight.stream_url}
          muted
          playsinline
          disablePictureInPicture
          disableRemotePlayback
          preload={enabled ? 'auto' : 'metadata'}
          onloadedmetadata={handleLoadedMetadata}
          onloadeddata={handleLoadedDataOrCanPlay}
          oncanplay={handleLoadedDataOrCanPlay}
          onseeked={handleSeekedOrPlaying}
          onplaying={handleSeekedOrPlaying}
          ontimeupdate={handleTimeUpdate}
          onerror={handleError}
          class="absolute inset-0 w-full h-full object-cover scale-[1.06] brightness-[0.76] contrast-[1.06] saturate-[1.22] transition-opacity duration-700 {showVideoLayer ? 'opacity-95' : 'opacity-0'}"
        ></video>
      {/key}
    {/if}

    <!-- Subtle Theme Color Diffusion Glow -->
    <div
      class="absolute inset-0"
      style="background: radial-gradient(circle at 50% 42%, var(--accent-muted) 0%, transparent 68%);"
    ></div>

    <!-- Calibrated OLED Scrims: protect top header & bottom controls while keeping the atmospheric backdrop richly visible around art -->
    <div
      class="absolute inset-0"
      style="background: linear-gradient(to bottom, rgba(0,0,0,0.72) 0%, rgba(0,0,0,0.16) 24%, rgba(0,0,0,0.14) 58%, rgba(0,0,0,0.88) 100%);"
    ></div>
    <div
      class="absolute inset-0"
      style="background: radial-gradient(ellipse 92% 84% at 50% 42%, transparent 38%, rgba(0,0,0,0.42) 82%, rgba(0,0,0,0.84) 100%);"
    ></div>
  </div>
{/if}

<style>
  .ambient-backdrop-root {
    will-change: opacity;
    transform: translateZ(0);
  }

  @keyframes vibes-cinema-drift {
    0% {
      transform: translate3d(-2%, -1.5%, 0) scale(1.04) rotate(0deg);
    }
    50% {
      transform: translate3d(2%, 1.5%, 0) scale(1.12) rotate(1.2deg);
    }
    100% {
      transform: translate3d(-2%, -1.5%, 0) scale(1.04) rotate(0deg);
    }
  }

  @keyframes vibes-orb-orbit {
    0% {
      transform: translate3d(-3%, 2%, 0) scale(1);
    }
    50% {
      transform: translate3d(3%, -2.5%, 0) scale(1.08);
    }
    100% {
      transform: translate3d(-3%, 2%, 0) scale(1);
    }
  }

  .vibes-cinema-motion {
    animation: vibes-cinema-drift 18s ease-in-out infinite;
    will-change: transform;
  }

  .vibes-orb-motion {
    animation: vibes-orb-orbit 14s ease-in-out infinite;
    will-change: transform;
  }

  .vibes-motion-paused {
    animation-play-state: paused;
  }
</style>
