import { getHighQualityThumbCandidates } from './utils';

const COLOR_CACHE = new Map<string, string>();
const MAX_CACHE = 120;

interface Rgb {
  r: number;
  g: number;
  b: number;
}

function rgbToHsl(r: number, g: number, b: number): { h: number; s: number; l: number } {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;
  const d = max - min;

  if (d === 0) return { h: 0, s: 0, l };

  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h = 0;
  switch (max) {
    case rn:
      h = ((gn - bn) / d + (gn < bn ? 6 : 0)) / 6;
      break;
    case gn:
      h = ((bn - rn) / d + 2) / 6;
      break;
    default:
      h = ((rn - gn) / d + 4) / 6;
      break;
  }
  return { h: h * 360, s, l };
}

function hslToRgb(h: number, s: number, l: number): Rgb {
  const hn = ((h % 360) + 360) % 360 / 360;
  if (s === 0) {
    const v = Math.round(l * 255);
    return { r: v, g: v, b: v };
  }
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const hue2rgb = (t: number) => {
    let tt = t;
    if (tt < 0) tt += 1;
    if (tt > 1) tt -= 1;
    if (tt < 1 / 6) return p + (q - p) * 6 * tt;
    if (tt < 1 / 2) return q;
    if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
    return p;
  };
  return {
    r: Math.round(hue2rgb(hn + 1 / 3) * 255),
    g: Math.round(hue2rgb(hn) * 255),
    b: Math.round(hue2rgb(hn - 1 / 3) * 255),
  };
}

function rgbToHex({ r, g, b }: Rgb): string {
  const c = (n: number) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0');
  return `#${c(r)}${c(g)}${c(b)}`;
}

/**
 * Calibrate any extracted dominant cover color into a rich, flat Spotify Lyrics backdrop
 * that guarantees crisp contrast for pure white bold active lyrics & subtle past/upcoming tiers.
 */
function calibrateSpotifyBg(r: number, g: number, b: number): string {
  const { h, s, l } = rgbToHsl(r, g, b);

  // Near-monochrome / grayscale covers → sleek rich charcoal slate
  if (s < 0.11) {
    const neutralL = Math.max(0.16, Math.min(0.28, l * 0.6 + 0.1));
    return rgbToHex(hslToRgb(220, 0.06, neutralL));
  }

  // Perceptual luminance cap per hue (yellows/limes/cyans are naturally brighter to human eyes)
  let maxL = 0.42;
  let minL = 0.27;
  if (h >= 38 && h <= 82) {
    // Warm amber / yellow / olive
    maxL = 0.34;
    minL = 0.24;
  } else if (h > 82 && h <= 170) {
    // Greens / teals
    maxL = 0.33;
    minL = 0.23;
  } else if (h > 170 && h <= 205) {
    // Cyans
    maxL = 0.35;
    minL = 0.24;
  } else if (h > 205 && h <= 270) {
    // Blues / indigos (can stay richer without washing out white text)
    maxL = 0.45;
    minL = 0.28;
  }

  const targetS = Math.max(0.36, Math.min(0.68, s * 1.05));
  const targetL = Math.max(minL, Math.min(maxL, l * 0.72 + 0.12));
  return rgbToHex(hslToRgb(h, targetS, targetL));
}

function hashFallbackColor(seed: string, fallbackHex = '#2f3542'): string {
  if (!seed) return fallbackHex;
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const hue = Math.abs(hash) % 360;
  return calibrateSpotifyBg(...Object.values(hslToRgb(hue, 0.56, 0.46)) as [number, number, number]);
}

function sampleDominantFromImage(img: HTMLImageElement): string | null {
  const size = 28;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;

  ctx.drawImage(img, 0, 0, size, size);
  const { data } = ctx.getImageData(0, 0, size, size);

  // 24 hue buckets (15° each) + a neutral bucket
  const BINS = 24;
  const score = new Float64Array(BINS);
  const sumR = new Float64Array(BINS);
  const sumG = new Float64Array(BINS);
  const sumB = new Float64Array(BINS);
  const count = new Float64Array(BINS);

  let neutralScore = 0;
  let neutralR = 0;
  let neutralG = 0;
  let neutralB = 0;
  let totalValid = 0;

  for (let i = 0; i < data.length; i += 4) {
    const a = data[i + 3];
    if (a < 180) continue;
    const r = data[i];
    const g = data[i + 1];
    const b = data[i + 2];
    const { h, s, l } = rgbToHsl(r, g, b);

    // Ignore extreme pitch-black borders and blown-out pure white glare
    if (l < 0.05 || l > 0.96) continue;
    totalValid += 1;

    if (s < 0.14) {
      const w = 0.28 + (1 - Math.abs(l - 0.38)) * 0.25;
      neutralScore += w;
      neutralR += r * w;
      neutralG += g * w;
      neutralB += b * w;
      continue;
    }

    // Weight by mid-tone presence + moderate saturation boost so dominant vivid hue wins like Spotify
    const midtoneW = 1 - Math.min(1, Math.abs(l - 0.45) * 1.65);
    const w = (0.45 + midtoneW * 0.95) * (0.65 + s * 1.85);
    const bin = Math.floor((h % 360) / (360 / BINS));
    score[bin] += w;
    sumR[bin] += r * w;
    sumG[bin] += g * w;
    sumB[bin] += b * w;
    count[bin] += w;
  }

  if (totalValid === 0) return null;

  // Smooth neighbor bin scores slightly so close hues merge as the "most common" color
  let bestBin = -1;
  let bestScore = 0;
  for (let i = 0; i < BINS; i++) {
    const prev = score[(i - 1 + BINS) % BINS] * 0.35;
    const next = score[(i + 1) % BINS] * 0.35;
    const combined = score[i] + prev + next;
    if (combined > bestScore) {
      bestScore = combined;
      bestBin = i;
    }
  }

  // Only prefer neutral if chromatic pixels are practically absent
  if (bestBin === -1 || (score[bestBin] < neutralScore * 0.45 && neutralScore > 0)) {
    if (neutralScore > 0) {
      return calibrateSpotifyBg(
        neutralR / neutralScore,
        neutralG / neutralScore,
        neutralB / neutralScore
      );
    }
    return null;
  }

  // Average the winning bin plus its immediate strong neighbors for natural color fidelity
  let wSum = 0;
  let rSum = 0;
  let gSum = 0;
  let bSum = 0;
  for (const offset of [-1, 0, 1]) {
    const idx = (bestBin + offset + BINS) % BINS;
    const factor = offset === 0 ? 1 : 0.45;
    const w = count[idx] * factor;
    if (w > 0) {
      wSum += w;
      rSum += (sumR[idx] / count[idx]) * w;
      gSum += (sumG[idx] / count[idx]) * w;
      bSum += (sumB[idx] / count[idx]) * w;
    }
  }

  if (wSum <= 0) return null;
  return calibrateSpotifyBg(rSum / wSum, gSum / wSum, bSum / wSum);
}

function loadCorsImage(url: string): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    const timer = setTimeout(() => resolve(null), 4000);
    img.onload = () => {
      clearTimeout(timer);
      resolve(img.naturalWidth > 0 ? img : null);
    };
    img.onerror = () => {
      clearTimeout(timer);
      resolve(null);
    };
    img.src = url;
  });
}

function rememberColor(key: string, hex: string) {
  if (!key) return;
  if (COLOR_CACHE.size >= MAX_CACHE) {
    const firstKey = COLOR_CACHE.keys().next().value;
    if (firstKey) COLOR_CACHE.delete(firstKey);
  }
  COLOR_CACHE.set(key, hex);
}

/**
 * Extract and cache the Spotify-style solid background color from a track's cover art.
 */
export async function extractSpotifyLyricsColor(
  songId: string | null | undefined,
  thumbUrl: string | null | undefined,
  localThumbUrl: string | null | undefined = null,
  fallbackSeed = ''
): Promise<string> {
  const cacheKey = (songId || thumbUrl || fallbackSeed || '').trim();
  if (cacheKey && COLOR_CACHE.has(cacheKey)) {
    return COLOR_CACHE.get(cacheKey)!;
  }

  const candidates = getHighQualityThumbCandidates(thumbUrl || '', songId || null, false, localThumbUrl);
  // Also prioritize small/fast local or data URLs first
  const ordered = [
    ...(localThumbUrl ? [localThumbUrl] : []),
    ...candidates.filter((u) => u && u !== localThumbUrl),
  ];

  for (const url of ordered) {
    if (!url) continue;
    try {
      const img = await loadCorsImage(url);
      if (!img) continue;
      const color = sampleDominantFromImage(img);
      if (color) {
        rememberColor(cacheKey, color);
        return color;
      }
    } catch {
      // Tainted canvas or CORS error — try next candidate
    }
  }

  const fallback = hashFallbackColor(songId || fallbackSeed || thumbUrl || '');
  rememberColor(cacheKey, fallback);
  return fallback;
}
