export interface CriticalSpringSample {
  value: number;
  velocity: number;
  done: boolean;
}

export function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

export function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

export function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

/**
 * Analytical critically damped harmonic oscillator (zeta = 1).
 * Evaluates exact position and velocity for any elapsed time so animations adapt
 * natively to any display refresh rate (60Hz / 90Hz / 120Hz / 144Hz / 240Hz+).
 */
export function evaluateCriticalSpring(
  startValue: number,
  startVelocity: number,
  targetValue: number,
  omega: number,
  elapsedSec: number
): CriticalSpringSample {
  const t = Math.max(0, elapsedSec);
  const x0 = startValue - targetValue;
  const decay = Math.exp(-omega * t);
  const c2 = startVelocity + omega * x0;
  const offset = decay * (x0 + c2 * t);
  const velocity = decay * (startVelocity - omega * c2 * t);
  const value = targetValue + offset;

  if (Math.abs(offset) < 0.0005 && Math.abs(velocity) < 0.002) {
    return { value: targetValue, velocity: 0, done: true };
  }

  return { value, velocity, done: false };
}
