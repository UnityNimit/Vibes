<script lang="ts">
  import { onDestroy } from 'svelte';

  interface Props {
    /** Icon width and height in px (or CSS unit) */
    size?: number | string;
    /** Additional CSS classes */
    class?: string;
    /** Whether an impulse animation should fire (e.g. on click/track skip) */
    active?: boolean;
  }

  let {
    size = 20,
    class: className = '',
    active = false
  }: Props = $props();

  // ---------------------------------------------------------------------------
  // NEXT TRACK CUBIC-BEZIER GEOMETRY & BOW-SPRING KINEMATICS
  // Triangle (Left -> Right): Nose (14.65, 12.00), Top-Rear (7.40, 6.60), Bot-Rear (7.40, 17.40)
  // Stopper Bar (Right): Cubic-Bezier spine at x = 17.20, y: 6.80 -> 17.20
  // ---------------------------------------------------------------------------

  interface NextPose {
    // Triangle vertices & edge bowing
    noseX: number;
    rearX: number;
    wingHalfH: number; // Half-height of rear vertical base (rest = 5.40 -> y: 6.60..17.40)
    rearBowX: number;  // Horizontal bow of rear vertical edge (P1 -> P2)
    slopeBow: number;  // Outward (+) or inward (-) bow of top/bottom slopes
    // Stopper Bar spine
    barEndX: number;   // X of top/bottom bar tips (rest = 17.20)
    barMidX: number;   // X of bar center control points (bends right on impact)
    barHalfH: number;  // Half-height of bar spine (conserves arc length when bent)
  }

  const REST_POSE: NextPose = {
    noseX: 14.65,
    rearX: 7.40,
    wingHalfH: 5.40,
    rearBowX: 0,
    slopeBow: 0,
    barEndX: 17.20,
    barMidX: 17.20,
    barHalfH: 5.20
  };

  function clamp(v: number, min: number, max: number): number {
    return Math.max(min, Math.min(max, v));
  }

  function lerp(a: number, b: number, t: number): number {
    return a + (b - a) * t;
  }

  function smoothstep(edge0: number, edge1: number, x: number): number {
    const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
    return t * t * (3 - 2 * t);
  }

  // Builds the 3-segment closed Cubic-Bezier path for the Right-Pointing Triangle
  function buildTrianglePath(p: NextPose): string {
    const x0 = p.noseX;
    const y0 = 12.0;

    const x1 = p.rearX;
    const y1 = 12.0 - p.wingHalfH;

    const x2 = p.rearX;
    const y2 = 12.0 + p.wingHalfH;

    // Outward normal for top slope (P0 -> P1) is (+0.6, -0.8); bottom slope (P2 -> P0) is (+0.6, +0.8)
    const nx = 0.6 * p.slopeBow;
    const ny = 0.8 * p.slopeBow;

    // Seg 1: Nose (P0) -> Top-Rear (P1)
    const c1x = lerp(x0, x1, 0.34) + nx;
    const c1y = lerp(y0, y1, 0.34) - ny;
    const c2x = lerp(x0, x1, 0.68) + nx * 0.8;
    const c2y = lerp(y0, y1, 0.68) - ny * 0.8;

    // Seg 2: Top-Rear (P1) -> Bot-Rear (P2) [Rear Base]
    const c3x = x1 + p.rearBowX;
    const c3y = lerp(y1, y2, 0.33);
    const c4x = x2 + p.rearBowX;
    const c4y = lerp(y1, y2, 0.67);

    // Seg 3: Bot-Rear (P2) -> Nose (P0)
    const c5x = lerp(x2, x0, 0.32) + nx * 0.8;
    const c5y = lerp(y2, y0, 0.32) + ny * 0.8;
    const c6x = lerp(x2, x0, 0.66) + nx;
    const c6y = lerp(y2, y0, 0.66) + ny;

    return (
      `M ${x0.toFixed(2)} ${y0.toFixed(2)} ` +
      `C ${c1x.toFixed(2)} ${c1y.toFixed(2)}, ${c2x.toFixed(2)} ${c2y.toFixed(2)}, ${x1.toFixed(2)} ${y1.toFixed(2)} ` +
      `C ${c3x.toFixed(2)} ${c3y.toFixed(2)}, ${c4x.toFixed(2)} ${c4y.toFixed(2)}, ${x2.toFixed(2)} ${y2.toFixed(2)} ` +
      `C ${c5x.toFixed(2)} ${c5y.toFixed(2)}, ${c6x.toFixed(2)} ${c6y.toFixed(2)}, ${x0.toFixed(2)} ${y0.toFixed(2)} Z`
    );
  }

  // Builds the Cubic-Bezier spine for the Right Stopper Bar
  function buildBarPath(p: NextPose): string {
    const yTop = 12.0 - p.barHalfH;
    const yBot = 12.0 + p.barHalfH;
    const yC1 = lerp(yTop, yBot, 0.33);
    const yC2 = lerp(yTop, yBot, 0.67);

    return (
      `M ${p.barEndX.toFixed(2)} ${yTop.toFixed(2)} ` +
      `C ${p.barMidX.toFixed(2)} ${yC1.toFixed(2)}, ${p.barMidX.toFixed(2)} ${yC2.toFixed(2)}, ${p.barEndX.toFixed(2)} ${yBot.toFixed(2)}`
    );
  }

  // Evaluates the full Bow-Spring Strike & Rebound choreography for t in [0, 1]
  function evalNextChoreo(t: number): NextPose {
    if (t <= 0.0001 || t >= 0.9999) return { ...REST_POSE };

    // 1. Anticipation coil (t: 0 -> 0.14): pulls slightly left (-0.95px) before firing right
    const coil = t < 0.15 ? Math.sin((t / 0.15) * Math.PI) : 0;

    // 2. High-velocity rightward strike (peaks around t = 0.29) + damped spring rebound
    const strikeEnv =
      t > 0.10
        ? Math.exp(-(t - 0.10) * 5.6) * Math.sin((t - 0.10) * Math.PI * 3.35)
        : 0;

    // 3. Localized impact compression wave when the nose hits the bar (peaks around t = 0.31)
    const impact = Math.exp(-Math.pow((t - 0.31) / 0.095, 2));

    // 4. Bar bow-string deflection & tuning-fork harmonic ring (starts at contact t = 0.21)
    const barRing =
      t > 0.21
        ? Math.exp(-(t - 0.21) * 6.4) * Math.sin((t - 0.21) * Math.PI * 4.2)
        : 0;

    // Nose leads the launch rightward, then squashes against the bar on impact
    const noseX =
      REST_POSE.noseX -
      0.95 * coil +
      2.35 * strikeEnv -
      0.48 * impact;

    // Rear base trails slightly during launch (aerodynamic stretch), then whips forward on impact
    const rearLag =
      t > 0.12
        ? Math.exp(-(t - 0.12) * 5.4) * Math.sin((t - 0.12) * Math.PI * 3.25)
        : 0;
    const rearX =
      REST_POSE.rearX -
      0.75 * coil +
      1.65 * rearLag +
      0.85 * impact;

    // Wing height narrows during high-speed flight, flares vertically upon impact squash
    const wingHalfH =
      REST_POSE.wingHalfH +
      0.22 * coil -
      0.38 * Math.max(0, strikeEnv) +
      0.88 * impact;

    // Rear edge bows inward (rightward) into a swept chevron during flight, bows outward on impact
    const rearBowX =
      0.45 * coil +
      1.15 * Math.max(0, strikeEnv * (1 - impact)) -
      0.95 * impact;

    // Slopes streamline inward during launch, bulge outward when absorbing impact
    const slopeBow =
      -0.38 * Math.max(0, strikeEnv * (1 - impact)) +
      0.92 * impact;

    // Stopper Bar: center bends sharply right (+2.35px) while tips follow less (+0.58px), forming a taut C-bow
    const barEndX = REST_POSE.barEndX - 0.18 * coil + 0.58 * barRing;
    const barMidX = REST_POSE.barMidX - 0.25 * coil + 2.35 * barRing;
    // Slight vertical foreshortening as the bar bends so arc length stays constant
    const bendMag = Math.abs(barMidX - barEndX);
    const barHalfH = REST_POSE.barHalfH - 0.16 * bendMag;

    return {
      noseX,
      rearX,
      wingHalfH,
      rearBowX,
      slopeBow,
      barEndX,
      barMidX,
      barHalfH
    };
  }

  function applyResidual(choreo: NextPose, snap: NextPose, r: number): NextPose {
    if (r <= 0.0001) return choreo;
    return {
      noseX: choreo.noseX + (snap.noseX - REST_POSE.noseX) * r,
      rearX: choreo.rearX + (snap.rearX - REST_POSE.rearX) * r,
      wingHalfH: choreo.wingHalfH + (snap.wingHalfH - REST_POSE.wingHalfH) * r,
      rearBowX: choreo.rearBowX + (snap.rearBowX - REST_POSE.rearBowX) * r,
      slopeBow: choreo.slopeBow + (snap.slopeBow - REST_POSE.slopeBow) * r,
      barEndX: choreo.barEndX + (snap.barEndX - REST_POSE.barEndX) * r,
      barMidX: choreo.barMidX + (snap.barMidX - REST_POSE.barMidX) * r,
      barHalfH: choreo.barHalfH + (snap.barHalfH - REST_POSE.barHalfH) * r
    };
  }

  let triangleEl: SVGPathElement | null = null;
  let barEl: SVGPathElement | null = null;
  let currentPose: NextPose = { ...REST_POSE };
  const initialTriangleD = buildTrianglePath(REST_POSE);
  const initialBarD = buildBarPath(REST_POSE);

  let rafId: number | null = null;
  let animStartTime = 0;
  const DURATION = 480; // ms

  export function triggerPulse() {
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }

    const startSnapshot: NextPose = { ...currentPose };
    animStartTime = performance.now();

    function tick(now: number) {
      const elapsed = now - animStartTime;
      const t = clamp(elapsed / DURATION, 0, 1);

      const choreo = evalNextChoreo(t);
      const residual = (1 - t) * (1 - t);
      currentPose = applyResidual(choreo, startSnapshot, residual);

      if (triangleEl) triangleEl.setAttribute('d', buildTrianglePath(currentPose));
      if (barEl) barEl.setAttribute('d', buildBarPath(currentPose));

      if (t < 1) {
        rafId = requestAnimationFrame(tick);
      } else {
        currentPose = { ...REST_POSE };
        if (triangleEl) triangleEl.setAttribute('d', buildTrianglePath(REST_POSE));
        if (barEl) barEl.setAttribute('d', buildBarPath(REST_POSE));
        rafId = null;
      }
    }

    rafId = requestAnimationFrame(tick);
  }

  let prevActive: boolean | null = null;
  $effect(() => {
    const currentActive = active;
    if (prevActive === null) {
      prevActive = currentActive;
      return;
    }
    if (currentActive && !prevActive) {
      triggerPulse();
    }
    prevActive = currentActive;
  });

  onDestroy(() => {
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
    }
  });
</script>

<!-- svelte-ignore a11y_click_events_have_key_events -->
<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
  class="next-icon-wrapper relative inline-flex items-center justify-center select-none overflow-visible {className}"
  style="width: {typeof size === 'number' ? `${size}px` : size}; height: {typeof size === 'number' ? `${size}px` : size};"
  onclick={() => triggerPulse()}
  aria-label="Next track"
>
  <svg
    viewBox="0 0 24 24"
    fill="none"
    class="next-svg relative z-10 w-full h-full overflow-visible"
  >
    <!-- Deformable Cubic-Bezier Right-Pointing Triangle -->
    <path
      bind:this={triangleEl}
      d={initialTriangleD}
      fill="currentColor"
      stroke="currentColor"
      stroke-width="2.0"
      stroke-linejoin="round"
      stroke-linecap="round"
      class="next-triangle"
    />

    <!-- Elastic Bow-Spring Stopper Bar on the Right -->
    <path
      bind:this={barEl}
      d={initialBarD}
      stroke="currentColor"
      stroke-width="2.1"
      stroke-linecap="round"
      class="next-bar"
    />
  </svg>
</div>

<style>
  .next-icon-wrapper {
    position: relative;
    display: inline-flex;
    align-items: center;
    justify-content: center;
  }

  .next-svg {
    transform-origin: center center;
  }

  .next-bar,
  .next-triangle {
    pointer-events: none;
  }
</style>
