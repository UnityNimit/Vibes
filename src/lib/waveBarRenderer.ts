/**
 * Single Source of Truth for ALL WaveProgressBar instances AND the Mobile Experimental morph wave.
 * Guarantees literally identical curve geometry, continuous sine phase, playback ratio,
 * stroke thickness, thumb circle radius, and colors across Miniplayer -> Morph -> Fullscreen!
 */

export const UNIFIED_WAVE = {
  amplitude: 2.6,
  wavelength: 24,
  thumbRadius: 4.5,
  trackThickness: 3,
  trackColor: 'rgba(255, 255, 255, 0.14)',
} as const;

export const UNIFIED_WAVE_PAD_CSS = Math.ceil(UNIFIED_WAVE.thumbRadius + 1.5 + 2); // 8px

let sharedWavePhase = 0;
let lastPhaseTimestamp = 0;

let sharedSmoothRatio = 0;
let sharedSongId: string | null = null;
let lastRatioTimestamp = 0;

/**
 * Advances the shared continuous wave phase at most once per frame timestamp,
 * so multiple mounted/morphing bars stay 100% phase-locked without double-stepping.
 */
export function advanceSharedWaveClock(nowMs: number, isPlaying: boolean): number {
  if (lastPhaseTimestamp <= 0) {
    lastPhaseTimestamp = nowMs;
    return sharedWavePhase;
  }
  const dtMs = nowMs - lastPhaseTimestamp;
  if (dtMs <= 2) {
    return sharedWavePhase;
  }
  const dt = Math.min(0.1, dtMs / 1000);
  lastPhaseTimestamp = nowMs;
  if (isPlaying) {
    sharedWavePhase += dt * 5.0;
    // Keep float precision sharp forever across multi-hour listening sessions
    if (sharedWavePhase > Math.PI * 2000) {
      sharedWavePhase %= Math.PI * 2;
    }
  }
  return sharedWavePhase;
}

export function getSharedWavePhase(): number {
  return sharedWavePhase;
}

/**
 * Keeps playback progress ratio continuous across mini, morph, and fullscreen bars.
 * Never resets to 0 during transitions or handoffs!
 */
export function syncSharedWaveRatio(
  songId: string | null,
  targetRatio: number,
  durationSec: number,
  isPlaying: boolean,
  playbackRate: number,
  nowMs: number
): number {
  const clamped = Math.min(1, Math.max(0, Number.isFinite(targetRatio) ? targetRatio : 0));

  if (songId !== sharedSongId) {
    sharedSongId = songId;
    sharedSmoothRatio = clamped;
    lastRatioTimestamp = nowMs;
    return sharedSmoothRatio;
  }

  const dtMs = lastRatioTimestamp > 0 ? nowMs - lastRatioTimestamp : 0;
  if (dtMs <= 2) {
    if (!isPlaying || durationSec <= 0) {
      sharedSmoothRatio = clamped;
    }
    return sharedSmoothRatio;
  }
  const dt = Math.min(0.1, dtMs / 1000);
  lastRatioTimestamp = nowMs;

  if (!isPlaying || durationSec <= 0) {
    sharedSmoothRatio = clamped;
    return sharedSmoothRatio;
  }

  const diff = clamped - sharedSmoothRatio;
  if (Math.abs(diff) > 0.03 || diff < -0.005) {
    sharedSmoothRatio = clamped;
  } else {
    const nominalStep = (dt * (playbackRate || 1)) / durationSec;
    const correction = diff * Math.min(1, dt * 8);
    sharedSmoothRatio = Math.min(1, Math.max(0, sharedSmoothRatio + nominalStep + correction));
  }
  return sharedSmoothRatio;
}

export function getSharedWaveRatio(): number {
  return sharedSmoothRatio;
}

export function setSharedWaveRatioImmediate(ratio: number, songId?: string | null): void {
  if (songId !== undefined) sharedSongId = songId;
  sharedSmoothRatio = Math.min(1, Math.max(0, Number.isFinite(ratio) ? ratio : 0));
}

export interface DrawWaveBarOptions {
  /** Logical CSS width of the wave bar to draw (allows morphing width inside a fixed-size canvas!). */
  widthCss: number;
  /** Logical CSS height of the canvas (vertical center = heightCss / 2). */
  heightCss: number;
  /** Horizontal offset inside the canvas in CSS px (default 0). */
  offsetXCss?: number;
  /** Device pixel ratio (clamped <= 2). */
  dpr: number;
  /** Normalized progress [0, 1]. */
  ratio: number;
  /** Continuous sine phase in radians. */
  phase: number;
  amplitude: number;
  wavelength: number;
  thumbRadius: number;
  trackThickness: number;
  accentColor: string;
  trackColor: string;
  /** Extra thumb radius expansion when hovered or dragged (0 at rest). */
  thumbBoost?: number;
  /** If true, clears the full backing canvas before drawing (default true). */
  clear?: boolean;
}

export function drawWaveBar(ctx: CanvasRenderingContext2D, opts: DrawWaveBarOptions): void {
  const {
    widthCss,
    heightCss,
    offsetXCss = 0,
    dpr,
    ratio,
    phase,
    amplitude,
    wavelength,
    thumbRadius,
    trackThickness,
    accentColor,
    trackColor,
    thumbBoost = 0,
    clear = true,
  } = opts;

  if (clear) {
    ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
  }
  if (widthCss <= 1 || heightCss <= 1) return;

  const widthPx = widthCss * dpr;
  const offsetXPx = offsetXCss * dpr;
  const centerY = (heightCss * dpr) / 2;

  const maxThumbR = (thumbRadius + 1.5) * dpr;
  const pad = Math.ceil(maxThumbR + 2 * dpr);
  const startX = offsetXPx + pad;
  const endX = Math.max(startX, offsetXPx + widthPx - pad);
  const usableWidth = endX - startX;

  const clampedRatio = Math.min(1, Math.max(0, ratio));
  const progressX = startX + clampedRatio * usableWidth;
  const trackWidth = trackThickness * dpr;

  // 1. Unplayed straight track (right of thumb to endX)
  if (progressX < endX) {
    ctx.beginPath();
    ctx.strokeStyle = trackColor;
    ctx.lineWidth = trackWidth;
    ctx.lineCap = 'round';
    ctx.moveTo(progressX, centerY);
    ctx.lineTo(endX, centerY);
    ctx.stroke();
  }

  // 2. Played sinusoidal wave (startX to thumb)
  if (progressX > startX) {
    ctx.beginPath();
    ctx.strokeStyle = accentColor;
    ctx.lineWidth = trackWidth;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    const amp = amplitude * dpr;
    const wlen = wavelength * dpr;
    const taperDist = 16 * dpr;
    const twoPiOverWlen = (Math.PI * 2) / wlen;
    const step = Math.max(2, 2.2 * dpr);

    ctx.moveTo(startX, centerY);
    for (let x = startX; x <= progressX; x += step) {
      const distFromStart = x - startX;
      const distFromEnd = progressX - x;
      const taper = Math.min(1, Math.min(distFromStart, distFromEnd) / taperDist);
      const y = centerY + Math.sin(distFromStart * twoPiOverWlen - phase) * amp * taper;
      ctx.lineTo(x, y);
    }
    ctx.lineTo(progressX, centerY);
    ctx.stroke();
  }

  // 3. Crisp circular thumb knob
  const r = (thumbRadius + thumbBoost) * dpr;
  ctx.beginPath();
  ctx.arc(progressX, centerY, r, 0, Math.PI * 2);
  ctx.fillStyle = accentColor;
  ctx.fill();

  // Subtle dark boundary ring
  ctx.beginPath();
  ctx.arc(progressX, centerY, r + 0.5 * dpr, 0, Math.PI * 2);
  ctx.strokeStyle = 'rgba(0, 0, 0, 0.4)';
  ctx.lineWidth = 0.8 * dpr;
  ctx.stroke();
}
