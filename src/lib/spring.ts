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

/**
 * Analytical damped harmonic oscillator supporting silky iOS-style underdamped
 * springs (0 < zeta < 1) with gentle organic settle, plus critical damping (zeta >= 1).
 */
export function evaluateSpring(
  startValue: number,
  startVelocity: number,
  targetValue: number,
  omega: number,
  zeta: number,
  elapsedSec: number
): CriticalSpringSample {
  if (zeta >= 0.999) {
    return evaluateCriticalSpring(startValue, startVelocity, targetValue, omega, elapsedSec);
  }
  const t = Math.max(0, elapsedSec);
  const z = clamp(zeta, 0.15, 0.999);
  const x0 = startValue - targetValue;
  const omegaD = omega * Math.sqrt(1 - z * z);
  const decay = Math.exp(-z * omega * t);
  const c1 = x0;
  const c2 = (startVelocity + z * omega * x0) / omegaD;
  const cosT = Math.cos(omegaD * t);
  const sinT = Math.sin(omegaD * t);
  const offset = decay * (c1 * cosT + c2 * sinT);
  const velocity =
    decay * ((c2 * omegaD - z * omega * c1) * cosT - (c1 * omegaD + z * omega * c2) * sinT);
  const value = targetValue + offset;

  if (Math.abs(offset) < 0.0005 && Math.abs(velocity) < 0.0025) {
    return { value: targetValue, velocity: 0, done: true };
  }

  return { value, velocity, done: false };
}
