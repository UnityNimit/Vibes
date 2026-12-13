<script lang="ts">
  import { onMount, untrack } from 'svelte';
  import type { SongVideoHighlight } from '../types';

  interface Props {
    enabled: boolean;
    highlight: SongVideoHighlight | null;
    isPlaying: boolean;
    roundedClass?: string;
  }

  let { enabled, highlight, isPlaying, roundedClass = '' }: Props = $props();

  const INITIAL_DELAY_MS = 1800;
  const DEFAULT_CAMEO_MS = 13500;
  const REST_GAP_MS = 22000;
  const FADE_OUT_SETTLE_MS = 1150;

  let videoEl = $state<HTMLVideoElement | null>(null);
  let isFrameReady = $state(false);
  let cameoActive = $state(false);
  let hasError = $state(false);
  let isTabVisible = $state(typeof document !== 'undefined' ? document.visibilityState === 'visible' : true);

  let phaseTimer: ReturnType<typeof setTimeout> | null = null;
  let pauseTimer: ReturnType<typeof setTimeout> | null = null;
  let prepSeekTimer: ReturnType<typeof setTimeout> | null = null;
  let waitingForReadyToPlay = false;
  let lastStreamKey = '';
  let cycleIndex = 0;

  function clearAllTimers() {
    waitingForReadyToPlay = false;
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
    // Slightly stagger alternate cameos within longer highlight windows so repeats feel alive
    const offset = windowSpan > 12 && pass % 2 === 1 ? Math.min(3.5, windowSpan * 0.25) : 0;
    const maxAllowed = Math.max(0, (h.duration_secs || h.end_secs) - 4);
    return Math.max(0, Math.min(h.start_secs + offset, maxAllowed));
  }

  function seekToHighlight(pass = 0) {
    const el = videoEl;
    if (!el || !highlight) return;
    safeMute(el);
    const target = computeSeekTarget(highlight, pass);
    if (el.readyState >= 1) {
      if (Math.abs(el.currentTime - target) > 0.75) {
        isFrameReady = false;
        try {
          el.currentTime = target;
        } catch {
          // ignore seek errors before metadata completes
        }
      } else {
        isFrameReady = true;
      }
    }
  }

  function getCameoDurationMs(h: SongVideoHighlight): number {
    const spanMs = Math.max(6500, Math.round((h.end_secs - h.start_secs) * 1000));
    return Math.min(DEFAULT_CAMEO_MS, spanMs);
  }

  function startCameoWindow() {
    clearAllTimers();
    if (!enabled || !highlight || !isPlaying || !isTabVisible || hasError || !videoEl) return;

    safeMute(videoEl);
    seekToHighlight(cycleIndex);

    if (!isFrameReady) {
      // Wait until the highlight frame actually decodes so the cameo never wastes time or flashes frame 0
      waitingForReadyToPlay = true;
      return;
    }

    waitingForReadyToPlay = false;
    void videoEl.play().catch(() => {});
    cameoActive = true;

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

    if (!enabled || !highlight || !isPlaying || !isTabVisible || hasError) return;

    // Pre-seek smoothly during rest window right before blooming back in
    prepSeekTimer = setTimeout(() => {
      prepSeekTimer = null;
      if (enabled && highlight && isPlaying && isTabVisible && !hasError) {
        seekToHighlight(cycleIndex);
      }
    }, Math.max(2000, REST_GAP_MS - 1800));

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
    const nextKey = highlight ? `${highlight.song_id}::${highlight.stream_url}` : '';
    if (nextKey !== lastStreamKey) {
      lastStreamKey = nextKey;
      untrack(() => {
        clearAllTimers();
        cameoActive = false;
        isFrameReady = false;
        hasError = false;
        cycleIndex = 0;
      });
    }
  });

  $effect(() => {
    // Only depend on gating signals + active track stream, NEVER on cameoActive/phaseTimer
    const activeUrl = highlight?.stream_url || '';
    const songId = highlight?.song_id || '';
    const canRun = Boolean(enabled && activeUrl && songId && isPlaying && isTabVisible && !hasError);

    untrack(() => {
      clearAllTimers();
      if (!canRun) {
        cameoActive = false;
        if (videoEl && !videoEl.paused) {
          videoEl.pause();
        }
        return;
      }

      seekToHighlight(cycleIndex);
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
    seekToHighlight(cycleIndex);
  }

  function handleCanPlay() {
    safeMute(videoEl);
    if (!highlight || !videoEl) return;
    if (Math.abs(videoEl.currentTime - computeSeekTarget(highlight, cycleIndex)) <= 2.2 || highlight.start_secs <= 2.5) {
      isFrameReady = true;
      if (waitingForReadyToPlay && enabled && isPlaying && isTabVisible && !hasError) {
        startCameoWindow();
      }
    }
  }

  function handleSeeked() {
    safeMute(videoEl);
    isFrameReady = true;
    if (waitingForReadyToPlay && enabled && isPlaying && isTabVisible && !hasError) {
      startCameoWindow();
    }
  }

  function handleTimeUpdate() {
    if (!cameoActive || !highlight || !videoEl) return;
    if (videoEl.currentTime >= highlight.end_secs - 0.15) {
      beginRestWindow();
    }
  }

  function handleError() {
    clearAllTimers();
    cameoActive = false;
    hasError = true;
  }

  let showVisual = $derived(Boolean(enabled && highlight?.stream_url && cameoActive && isFrameReady && !hasError));
</script>

{#if highlight?.stream_url && !hasError}
  <div
    aria-hidden="true"
    class="absolute inset-0 z-[1] pointer-events-none overflow-hidden {roundedClass} transition-opacity ease-in-out {showVisual ? 'opacity-100 duration-1000' : 'opacity-0 duration-700'}"
    style="will-change: opacity; contain: layout paint;"
  >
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
        oncanplay={handleCanPlay}
        onseeked={handleSeeked}
        ontimeupdate={handleTimeUpdate}
        onerror={handleError}
        class="w-full h-full object-cover scale-[1.08] brightness-[0.48] contrast-[1.08] saturate-[1.16] blur-[2px] opacity-85"
      ></video>
    {/key}

    <!-- Subtle Theme Color Diffusion Glow -->
    <div
      class="absolute inset-0"
      style="background: radial-gradient(circle at 50% 42%, rgba(var(--accent-rgb), 0.15) 0%, transparent 68%);"
    ></div>

    <!-- OLED Vertical & Radial Edge Vignettes for Crisp Legibility -->
    <div class="absolute inset-0 bg-gradient-to-b from-black/80 via-black/30 to-black/95"></div>
    <div class="absolute inset-0 bg-[radial-gradient(circle_at_center,transparent_22%,rgba(0,0,0,0.72)_84%,rgba(0,0,0,0.97)_100%)]"></div>
  </div>
{/if}
