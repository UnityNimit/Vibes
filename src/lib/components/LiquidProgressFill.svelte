<script lang="ts">
  import { onMount, onDestroy } from 'svelte';
  import { player } from '../player.svelte';

  interface Props {
    active?: boolean;
    variant?: 'mobile' | 'desktop';
    overrideRatio?: number | null;
    hoverRatio?: number | null;
    class?: string;
  }

  let {
    active = true,
    variant = 'mobile',
    overrideRatio = null,
    hoverRatio = null,
    class: className = ''
  }: Props = $props();

  let canvasEl: HTMLCanvasElement | null = $state(null);
  let containerEl: HTMLDivElement | null = $state(null);

  let currentRatio = 0;
  let accentRgb: [number, number, number] = [255, 255, 255];
  let accentLuma = 1;
  let cachedCtx: CanvasRenderingContext2D | null = null;
  let cachedDpr = 1;
  let wavePhase = 0;
  let lastFrameTime = performance.now();
  let lastSongId: string | null = null;

  let rafId: number | null = null;
  let isAnimating = false;
  let resizeObserver: ResizeObserver | null = null;
  let accentObserver: MutationObserver | null = null;
  let isPageVisible = typeof document === 'undefined' ? true : document.visibilityState === 'visible';
  let prefersReducedMotion = false;

  function parseCssColor(raw: string): [number, number, number] {
    const c = raw.trim();
    if (c.startsWith('#')) {
      const hex = c.slice(1);
      if (hex.length === 3) {
        return [
          parseInt(hex[0] + hex[0], 16) || 0,
          parseInt(hex[1] + hex[1], 16) || 0,
          parseInt(hex[2] + hex[2], 16) || 0
        ];
      }
      if (hex.length >= 6) {
        return [
          parseInt(hex.slice(0, 2), 16) || 0,
          parseInt(hex.slice(2, 4), 16) || 0,
          parseInt(hex.slice(4, 6), 16) || 0
        ];
      }
    }
    const rgbMatch = c.match(/^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/i);
    if (rgbMatch) {
      return [
        Math.min(255, Math.max(0, Math.round(Number(rgbMatch[1])))),
        Math.min(255, Math.max(0, Math.round(Number(rgbMatch[2])))),
        Math.min(255, Math.max(0, Math.round(Number(rgbMatch[3]))))
      ];
    }
    return [255, 255, 255];
  }

  function refreshAccentColor() {
    if (typeof window === 'undefined') return;
    const computed = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim();
    accentRgb = parseCssColor(computed || '#ffffff');
    accentLuma = (0.299 * accentRgb[0] + 0.587 * accentRgb[1] + 0.114 * accentRgb[2]) / 255;
  }

  function updateCanvasResolution() {
    if (!canvasEl || !containerEl) return;
    const rect = containerEl.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    cachedDpr = dpr;
    const w = Math.floor(rect.width);
    const h = Math.floor(rect.height);

    if (w <= 0 || h <= 0) return;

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

  function updateProgress(dt: number) {
    if (overrideRatio !== null && Number.isFinite(overrideRatio)) {
      currentRatio = Math.min(1, Math.max(0, overrideRatio));
      return;
    }

    const songId = player.currentSong?.id ?? null;
    if (songId !== lastSongId) {
      lastSongId = songId;
      currentRatio = 0;
    }

    const duration = player.duration > 0 ? player.duration : 0;
    if (duration <= 0) {
      currentRatio = 0;
      return;
    }

    const targetRatio = Math.min(1, Math.max(0, player.currentTime / duration));
    if (!player.isPlaying) {
      currentRatio = targetRatio;
      return;
    }

    const diff = targetRatio - currentRatio;
    if (Math.abs(diff) > 0.03 || diff < -0.005) {
      currentRatio = targetRatio;
    } else {
      const nominalStep = (dt * (player.audio?.playbackRate || 1)) / duration;
      const correction = diff * Math.min(1, dt * 8);
      currentRatio = Math.min(1, Math.max(0, currentRatio + nominalStep + correction));
    }
  }

  function buildLiquidPath(
    ctx: CanvasRenderingContext2D,
    baseX: number,
    width: number,
    height: number,
    amp: number,
    phase: number,
    secondaryPhase: number,
    dpr: number
  ) {
    ctx.beginPath();
    ctx.moveTo(0, 0);

    if (amp <= 0.15) {
      const x = Math.min(width, Math.max(0, baseX));
      ctx.lineTo(x, 0);
      ctx.lineTo(x, height);
      ctx.lineTo(0, height);
      ctx.closePath();
      return;
    }

    const step = Math.max(2, 2 * dpr);
    const freq1 = (Math.PI * 2) / Math.max(24 * dpr, height * 0.92);
    const freq2 = (Math.PI * 2) / Math.max(16 * dpr, height * 0.56);

    for (let y = 0; y <= height; y += step) {
      const waveOffset =
        Math.sin(y * freq1 - phase) * amp +
        Math.sin(y * freq2 + secondaryPhase) * (amp * 0.36);
      const x = Math.min(width, Math.max(0, baseX + waveOffset));
      ctx.lineTo(x, y);
    }
    const endOffset =
      Math.sin(height * freq1 - phase) * amp +
      Math.sin(height * freq2 + secondaryPhase) * (amp * 0.36);
    ctx.lineTo(Math.min(width, Math.max(0, baseX + endOffset)), height);
    ctx.lineTo(0, height);
    ctx.closePath();
  }

  function drawLiquid() {
    if (!canvasEl) return;
    const ctx = cachedCtx || (cachedCtx = canvasEl.getContext('2d'));
    if (!ctx) return;

    const width = canvasEl.width;
    const height = canvasEl.height;
    if (width <= 0 || height <= 0) return;

    ctx.clearRect(0, 0, width, height);

    const ratio = Math.min(1, Math.max(0, currentRatio));
    if (ratio <= 0.002) return;

    const dpr = cachedDpr || (cachedDpr = Math.min(window.devicePixelRatio || 1, 2));
    const [r, g, b] = accentRgb;
    const isLightAccent = accentLuma > 0.84;
    const isDesktop = variant === 'desktop';

    const baseX = ratio * width;
    const edgeFade = prefersReducedMotion
      ? 0
      : Math.min(1, ratio / 0.035) * Math.min(1, (1 - ratio) / 0.025);
    const primaryAmp = (isDesktop ? 4.8 : 5.8) * dpr * edgeFade;
    const backAmp = (isDesktop ? 4.0 : 4.8) * dpr * edgeFade;

    // 1. Subtle deeper water swell trailing/leading beneath primary meniscus
    if (edgeFade > 0.05) {
      buildLiquidPath(
        ctx,
        baseX + 2.2 * dpr * edgeFade,
        width,
        height,
        backAmp,
        wavePhase * 0.72 + 1.85,
        -wavePhase * 0.55 + 0.9,
        dpr
      );
      const backAlpha = isLightAccent
        ? isDesktop ? 0.065 : 0.085
        : isDesktop ? 0.14 : 0.19;
      ctx.fillStyle = `rgba(${r}, ${g}, ${b}, ${backAlpha})`;
      ctx.fill();
    }

    // 2. Main colored water body filling the floating capsule
    buildLiquidPath(
      ctx,
      baseX,
      width,
      height,
      primaryAmp,
      wavePhase,
      wavePhase * 0.65,
      dpr
    );

    const fillGrad = ctx.createLinearGradient(0, 0, Math.max(baseX + primaryAmp, 4), height * 0.35);
    if (isLightAccent) {
      // Crystal frost translucency for White accent theme so white typography stays ultra sharp
      fillGrad.addColorStop(0, `rgba(255, 255, 255, ${isDesktop ? 0.075 : 0.095})`);
      fillGrad.addColorStop(0.6, `rgba(240, 244, 255, ${isDesktop ? 0.125 : 0.165})`);
      fillGrad.addColorStop(1, `rgba(255, 255, 255, ${isDesktop ? 0.19 : 0.25})`);
    } else {
      fillGrad.addColorStop(0, `rgba(${r}, ${g}, ${b}, ${isDesktop ? 0.13 : 0.18})`);
      fillGrad.addColorStop(0.58, `rgba(${r}, ${g}, ${b}, ${isDesktop ? 0.22 : 0.30})`);
      fillGrad.addColorStop(1, `rgba(${r}, ${g}, ${b}, ${isDesktop ? 0.35 : 0.46})`);
    }
    ctx.fillStyle = fillGrad;
    ctx.fill();

    // 3. Soft internal surface caustic sheen clipped to the liquid volume
    ctx.save();
    ctx.clip();
    const sheenGrad = ctx.createLinearGradient(0, 0, 0, height);
    sheenGrad.addColorStop(0, `rgba(255, 255, 255, ${isLightAccent ? 0.10 : 0.13})`);
    sheenGrad.addColorStop(0.32, 'rgba(255, 255, 255, 0.02)');
    sheenGrad.addColorStop(1, 'rgba(0, 0, 0, 0.06)');
    ctx.fillStyle = sheenGrad;
    ctx.fillRect(0, 0, Math.min(width, baseX + primaryAmp + 4 * dpr), height);
    ctx.restore();

    // 4. Luminous liquid meniscus rim along the advancing wave front
    if (ratio < 0.996) {
      const step = Math.max(2, 2 * dpr);
      const freq1 = (Math.PI * 2) / Math.max(24 * dpr, height * 0.92);
      const freq2 = (Math.PI * 2) / Math.max(16 * dpr, height * 0.56);

      ctx.beginPath();
      for (let y = 0; y <= height; y += step) {
        const waveOffset =
          primaryAmp > 0.15
            ? Math.sin(y * freq1 - wavePhase) * primaryAmp +
              Math.sin(y * freq2 + wavePhase * 0.65) * (primaryAmp * 0.36)
            : 0;
        const x = Math.min(width - dpr * 0.5, Math.max(dpr * 0.5, baseX + waveOffset));
        if (y === 0) ctx.moveTo(x, 0);
        else ctx.lineTo(x, y);
      }
      if (primaryAmp > 0.15) {
        const endOffset =
          Math.sin(height * freq1 - wavePhase) * primaryAmp +
          Math.sin(height * freq2 + wavePhase * 0.65) * (primaryAmp * 0.36);
        ctx.lineTo(Math.min(width - dpr * 0.5, Math.max(dpr * 0.5, baseX + endOffset)), height);
      } else {
        ctx.lineTo(Math.min(width - dpr * 0.5, Math.max(dpr * 0.5, baseX)), height);
      }

      const lr = isLightAccent ? 255 : Math.min(255, r + 68);
      const lg = isLightAccent ? 255 : Math.min(255, g + 68);
      const lb = isLightAccent ? 255 : Math.min(255, b + 68);
      const rimAlpha = isLightAccent
        ? isDesktop ? 0.32 : 0.42
        : isDesktop ? 0.46 : 0.62;

      const rimGrad = ctx.createLinearGradient(0, 0, 0, height);
      rimGrad.addColorStop(0, `rgba(${lr}, ${lg}, ${lb}, ${(rimAlpha * 0.45).toFixed(3)})`);
      rimGrad.addColorStop(0.5, `rgba(${lr}, ${lg}, ${lb}, ${rimAlpha.toFixed(3)})`);
      rimGrad.addColorStop(1, `rgba(${lr}, ${lg}, ${lb}, ${(rimAlpha * 0.45).toFixed(3)})`);

      ctx.strokeStyle = rimGrad;
      ctx.lineWidth = 1.6 * dpr;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.stroke();
    }

    // 5. Optional subtle hover guide hairline on Desktop capsule scrubbing
    if (variant === 'desktop' && hoverRatio !== null && Number.isFinite(hoverRatio)) {
      const hx = Math.min(width - dpr, Math.max(dpr, hoverRatio * width));
      const hoverGrad = ctx.createLinearGradient(0, 0, 0, height);
      hoverGrad.addColorStop(0, 'rgba(255, 255, 255, 0)');
      hoverGrad.addColorStop(0.5, 'rgba(255, 255, 255, 0.24)');
      hoverGrad.addColorStop(1, 'rgba(255, 255, 255, 0)');
      ctx.beginPath();
      ctx.moveTo(hx, 6 * dpr);
      ctx.lineTo(hx, height - 6 * dpr);
      ctx.strokeStyle = hoverGrad;
      ctx.lineWidth = 1.2 * dpr;
      ctx.stroke();
    }
  }

  function renderSingleFrame() {
    updateCanvasResolution();
    const songId = player.currentSong?.id ?? null;
    if (songId !== lastSongId) {
      lastSongId = songId;
    }
    if (overrideRatio !== null && Number.isFinite(overrideRatio)) {
      currentRatio = Math.min(1, Math.max(0, overrideRatio));
    } else {
      const duration = player.duration > 0 ? player.duration : 0;
      currentRatio = duration > 0 ? Math.min(1, Math.max(0, player.currentTime / duration)) : 0;
    }
    drawLiquid();
  }

  function loop(now: number) {
    if (!isAnimating) return;

    const dt = Math.min(0.1, Math.max(0, (now - lastFrameTime) / 1000));
    lastFrameTime = now;

    if (player.isPlaying && !prefersReducedMotion) {
      wavePhase += dt * 4.2;
    }

    updateProgress(dt);
    drawLiquid();

    rafId = requestAnimationFrame(loop);
  }

  function syncAnimationState() {
    const shouldRun = active && isPageVisible && player.isPlaying && !prefersReducedMotion;
    if (shouldRun) {
      if (!isAnimating) {
        isAnimating = true;
        lastFrameTime = performance.now();
        updateCanvasResolution();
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
    const _v = variant;
    const _ovr = overrideRatio;
    const _hov = hoverRatio;
    if ((active || !player.isPlaying || _ovr !== null || _hov !== null) && !isAnimating) {
      renderSingleFrame();
    }
  });

  onMount(() => {
    prefersReducedMotion =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    refreshAccentColor();
    updateCanvasResolution();
    renderSingleFrame();
    syncAnimationState();

    const handleVisibilityChange = () => {
      isPageVisible = document.visibilityState === 'visible';
      syncAnimationState();
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);

    if (containerEl) {
      resizeObserver = new ResizeObserver(() => {
        updateCanvasResolution();
        renderSingleFrame();
      });
      resizeObserver.observe(containerEl);
    }

    accentObserver = new MutationObserver(() => {
      refreshAccentColor();
      if (!isAnimating) renderSingleFrame();
    });
    accentObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-accent']
    });

    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  });

  onDestroy(() => {
    isAnimating = false;
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    resizeObserver?.disconnect();
    accentObserver?.disconnect();
  });
</script>

<div
  bind:this={containerEl}
  class="w-full h-full relative pointer-events-none select-none {className}"
  aria-hidden="true"
>
  <canvas bind:this={canvasEl} class="w-full h-full block pointer-events-none"></canvas>
</div>
