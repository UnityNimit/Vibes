<script lang="ts">
  import { onMount, onDestroy } from 'svelte';
  import { player } from '../player.svelte';
  import {
    UNIFIED_WAVE,
    advanceSharedWaveClock,
    drawWaveBar,
    getSharedWavePhase,
    setSharedWaveRatioImmediate,
    syncSharedWaveRatio,
  } from '../waveBarRenderer';

  interface Props {
    height?: number;
    amplitude?: number;
    wavelength?: number;
    thumbRadius?: number;
    class?: string;
    active?: boolean;
    interactive?: boolean;
    trackThickness?: number;
    colorOverride?: string;
    trackColorOverride?: string;
  }

  let {
    height = 24,
    amplitude = UNIFIED_WAVE.amplitude,
    wavelength = UNIFIED_WAVE.wavelength,
    thumbRadius = UNIFIED_WAVE.thumbRadius,
    class: className = '',
    active = true,
    interactive = true,
    trackThickness = UNIFIED_WAVE.trackThickness,
    colorOverride,
    trackColorOverride
  }: Props = $props();

  let canvasEl: HTMLCanvasElement | null = $state(null);
  let containerEl: HTMLDivElement | null = $state(null);

  // Plain non-reactive state so the 120Hz canvas loop triggers ZERO Svelte signal overhead
  let isDragging = false;
  let isHovering = false;
  let dragRatio = 0;
  let currentRatio = 0;
  let cachedAccent = '#ffffff';
  let cachedCtx: CanvasRenderingContext2D | null = null;
  let cachedDpr = 1;
  let cachedWidthCss = 0;
  let isPageVisible = typeof document === 'undefined' ? true : document.visibilityState === 'visible';

  let rafId: number | null = null;
  let isAnimating = false;
  let resizeObserver: ResizeObserver | null = null;
  let accentObserver: MutationObserver | null = null;

  function refreshAccentColor() {
    if (typeof window === 'undefined') return;
    const computed = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim();
    cachedAccent = computed || '#ffffff';
  }

  function updateCanvasResolution() {
    if (!canvasEl || !containerEl) return;
    const rect = containerEl.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    cachedDpr = dpr;
    const w = Math.floor(rect.width);
    const h = height;

    if (w <= 0) return;
    cachedWidthCss = w;

    if (canvasEl.width !== w * dpr || canvasEl.height !== h * dpr) {
      canvasEl.width = w * dpr;
      canvasEl.height = h * dpr;
      canvasEl.style.width = `${w}px`;
      canvasEl.style.height = `${h}px`;
    }
    if (!cachedCtx) {
      cachedCtx = canvasEl.getContext('2d');
    }
  }

  function updateProgress(nowMs: number) {
    if (isDragging) {
      currentRatio = dragRatio;
      setSharedWaveRatioImmediate(dragRatio, player.currentSong?.id ?? null);
      return;
    }

    const duration = player.duration > 0 ? player.duration : 0;
    const targetRatio = duration > 0 ? player.currentTime / duration : 0;
    currentRatio = syncSharedWaveRatio(
      player.currentSong?.id ?? null,
      targetRatio,
      duration,
      player.isPlaying,
      player.audio?.playbackRate || 1,
      nowMs
    );
  }

  function drawWave() {
    if (!canvasEl) return;
    const ctx = cachedCtx || (cachedCtx = canvasEl.getContext('2d'));
    if (!ctx) return;

    const dpr = cachedDpr || (cachedDpr = Math.min(window.devicePixelRatio || 1, 2));
    const widthCss = cachedWidthCss > 0 ? cachedWidthCss : canvasEl.width / dpr;

    drawWaveBar(ctx, {
      widthCss,
      heightCss: height,
      dpr,
      ratio: isDragging ? dragRatio : currentRatio,
      phase: getSharedWavePhase(),
      amplitude,
      wavelength,
      thumbRadius,
      trackThickness,
      accentColor: colorOverride || cachedAccent,
      trackColor: trackColorOverride || UNIFIED_WAVE.trackColor,
      thumbBoost: isHovering || isDragging ? 1.2 : 0,
      clear: true,
    });
  }

  function renderSingleFrame() {
    updateCanvasResolution();
    const duration = player.duration > 0 ? player.duration : 0;
    if (isDragging) {
      currentRatio = dragRatio;
    } else if (duration > 0) {
      currentRatio = syncSharedWaveRatio(
        player.currentSong?.id ?? null,
        player.currentTime / duration,
        duration,
        false,
        1,
        performance.now()
      );
    } else {
      currentRatio = 0;
    }
    drawWave();
  }

  function loop(now: number) {
    if (!isAnimating) return;

    advanceSharedWaveClock(now, player.isPlaying && !isDragging);
    updateProgress(now);
    drawWave();

    rafId = requestAnimationFrame(loop);
  }

  function syncAnimationState() {
    const shouldRun = active && isPageVisible && (player.isPlaying || isDragging);
    if (shouldRun) {
      if (!isAnimating) {
        isAnimating = true;
        rafId = requestAnimationFrame(loop);
      }
    } else {
      if (isAnimating) {
        isAnimating = false;
        if (rafId !== null) {
          cancelAnimationFrame(rafId);
          rafId = null;
        }
      }
      if (isPageVisible) {
        renderSingleFrame();
      }
    }
  }

  $effect(() => {
    const _active = active;
    const _playing = player.isPlaying;
    syncAnimationState();
  });

  $effect(() => {
    const _t = player.currentTime;
    const _dur = player.duration;
    const _id = player.currentSong?.id;
    if ((active || !player.isPlaying) && !isDragging && !isAnimating) {
      renderSingleFrame();
    }
  });

  function handlePointerDown(e: PointerEvent) {
    if (!interactive || !canvasEl) return;
    try {
      canvasEl.setPointerCapture(e.pointerId);
    } catch (_) {}
    isDragging = true;
    updateSeekFromPointer(e);
    syncAnimationState();
  }

  function handlePointerMove(e: PointerEvent) {
    if (!interactive || !isDragging) return;
    updateSeekFromPointer(e);
    drawWave();
  }

  function handlePointerUp(e: PointerEvent) {
    if (!interactive || !isDragging) return;
    if (canvasEl) {
      try {
        canvasEl.releasePointerCapture(e.pointerId);
      } catch (_) {}
    }
    isDragging = false;
    syncAnimationState();

    if (player.duration > 0) {
      const seekTime = dragRatio * player.duration;
      player.seek(seekTime);
    }
  }

  function updateSeekFromPointer(e: PointerEvent) {
    if (!canvasEl) return;
    const rect = canvasEl.getBoundingClientRect();
    const padCss = thumbRadius + 2;
    const usableWidth = rect.width - 2 * padCss;
    if (usableWidth <= 0) {
      dragRatio = 0;
      return;
    }
    const x = Math.max(0, Math.min(usableWidth, e.clientX - rect.left - padCss));
    dragRatio = x / usableWidth;
  }

  onMount(() => {
    refreshAccentColor();
    updateCanvasResolution();

    if (typeof MutationObserver !== 'undefined') {
      accentObserver = new MutationObserver(() => {
        refreshAccentColor();
        if (!isAnimating && active) renderSingleFrame();
      });
      accentObserver.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['data-accent', 'style']
      });
    }

    if (containerEl) {
      resizeObserver = new ResizeObserver(() => {
        updateCanvasResolution();
        if (!isAnimating && active) renderSingleFrame();
      });
      resizeObserver.observe(containerEl);
    }

    const onVisibility = () => {
      isPageVisible = document.visibilityState === 'visible';
      syncAnimationState();
    };
    document.addEventListener('visibilitychange', onVisibility);

    syncAnimationState();

    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      isAnimating = false;
      if (rafId !== null) cancelAnimationFrame(rafId);
      if (resizeObserver) resizeObserver.disconnect();
      if (accentObserver) accentObserver.disconnect();
    };
  });

  onDestroy(() => {
    isAnimating = false;
    if (rafId !== null) cancelAnimationFrame(rafId);
    if (resizeObserver) resizeObserver.disconnect();
    if (accentObserver) accentObserver.disconnect();
  });
</script>

<div
  data-no-card-swipe={interactive ? 'true' : undefined}
  class="relative w-full flex items-center select-none {interactive ? 'cursor-pointer touch-none' : 'pointer-events-none'} {className}"
  bind:this={containerEl}
>
  <canvas
    bind:this={canvasEl}
    onpointerdown={interactive ? handlePointerDown : undefined}
    onpointermove={interactive ? handlePointerMove : undefined}
    onpointerup={interactive ? handlePointerUp : undefined}
    onpointercancel={interactive ? handlePointerUp : undefined}
    onmouseenter={interactive ? () => { isHovering = true; if (!isAnimating && active) renderSingleFrame(); } : undefined}
    onmouseleave={interactive ? () => { isHovering = false; if (!isAnimating && active) renderSingleFrame(); } : undefined}
    class="w-full block"
  ></canvas>
</div>
