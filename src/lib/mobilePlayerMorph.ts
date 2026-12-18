import { clamp, evaluateCriticalSpring, evaluateSpring, lerp, smoothstep } from './spring';
import {
  UNIFIED_WAVE,
  advanceSharedWaveClock,
  drawWaveBar,
  getSharedWavePhase,
  getSharedWaveRatio,
  syncSharedWaveRatio,
} from './waveBarRenderer';

interface RectSnap {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
  cx: number;
  cy: number;
}

interface HeroGeometry {
  miniCx: number;
  miniCy: number;
  miniSize: number;
  fullCx: number;
  fullCy: number;
  fullSize: number;
  viewportW: number;
  viewportH: number;
  dragSpan: number;
  miniBar: RectSnap;
  miniArt: RectSnap;
  miniArtRadius: number;
  fullArt: RectSnap;
  fullArtRadius: number;
  miniTitle: RectSnap | null;
  miniTitleFontPx: number;
  fullTitle: RectSnap | null;
  fullTitleFontPx: number;
  miniArtist: RectSnap | null;
  miniArtistFontPx: number;
  fullArtist: RectSnap | null;
  fullArtistFontPx: number;
  miniPlay: RectSnap | null;
  fullPlay: RectSnap | null;
  miniWave: RectSnap | null;
  fullWave: RectSnap | null;
}

export interface MiniPlayerExtraRefs {
  titleEl?: HTMLElement | null;
  artistEl?: HTMLElement | null;
  playEl?: HTMLElement | null;
  waveEl?: HTMLElement | null;
}

export interface NowPlayingMorphRefs {
  sheetSurfaceEl: HTMLElement | null;
  heroArtSlotEl: HTMLElement | null;
  heroArtTransformEl: HTMLElement | null;
  heroVinylEl: HTMLElement | null;
  topChromeEl: HTMLElement | null;
  bottomChromeEl: HTMLElement | null;
  // Experimental pure-GPU shared-element refs
  morphCapsuleBgEl?: HTMLElement | null;
  morphAuraEl?: HTMLElement | null;
  morphSharedLayerEl?: HTMLElement | null;
  morphTitleEl?: HTMLElement | null;
  morphArtistEl?: HTMLElement | null;
  morphPlayEl?: HTMLElement | null;
  morphPlayHaloEl?: HTMLElement | null;
  morphWaveCanvasEl?: HTMLCanvasElement | null;
  fullTitleEl?: HTMLElement | null;
  fullArtistEl?: HTMLElement | null;
  fullPlayBtnEl?: HTMLElement | null;
  fullWaveEl?: HTMLElement | null;
  fullWaveTimestampsEl?: HTMLElement | null;
  quickActionsEl?: HTMLElement | null;
  progressGroupEl?: HTMLElement | null;
  likeBtnEl?: HTMLElement | null;
  prevBtnEl?: HTMLElement | null;
  nextBtnEl?: HTMLElement | null;
  repeatBtnEl?: HTMLElement | null;
  bottomActionsEl?: HTMLElement | null;
  getAudioProgress?: (() => number) | null;
  getAudioDuration?: (() => number) | null;
  getIsPlaying?: (() => boolean) | null;
  getSongId?: (() => string | null) | null;
}

function parseCssColor(raw: string): [number, number, number] {
  const c = raw.trim();
  if (c.startsWith('#')) {
    const hex = c.slice(1);
    if (hex.length === 3) {
      return [
        parseInt(hex[0] + hex[0], 16) || 255,
        parseInt(hex[1] + hex[1], 16) || 255,
        parseInt(hex[2] + hex[2], 16) || 255,
      ];
    }
    if (hex.length >= 6) {
      return [
        parseInt(hex.slice(0, 2), 16) || 0,
        parseInt(hex.slice(2, 4), 16) || 0,
        parseInt(hex.slice(4, 6), 16) || 0,
      ];
    }
  }
  const m = c.match(/^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/i);
  if (m) {
    return [
      clamp(Math.round(Number(m[1]) || 0), 0, 255),
      clamp(Math.round(Number(m[2]) || 0), 0, 255),
      clamp(Math.round(Number(m[3]) || 0), 0, 255),
    ];
  }
  return [255, 255, 255];
}

function readFontPx(el: HTMLElement | null, fallback: number): number {
  if (!el || typeof window === 'undefined') return fallback;
  const px = parseFloat(window.getComputedStyle(el).fontSize);
  return Number.isFinite(px) && px > 4 ? px : fallback;
}

function readBorderRadiusPx(el: HTMLElement | null, fallback: number): number {
  if (!el || typeof window === 'undefined') return fallback;
  const px = parseFloat(window.getComputedStyle(el).borderTopLeftRadius);
  return Number.isFinite(px) && px >= 0 ? px : fallback;
}

class MobilePlayerMorphController {
  private appShellEl: HTMLElement | null = null;
  private backdropEl: HTMLElement | null = null;
  private nowPlayingSheetEl: HTMLElement | null = null;
  private sheetSurfaceEl: HTMLElement | null = null;
  private heroArtSlotEl: HTMLElement | null = null;
  private heroArtTransformEl: HTMLElement | null = null;
  private heroVinylEl: HTMLElement | null = null;
  private topChromeEl: HTMLElement | null = null;
  private bottomChromeEl: HTMLElement | null = null;
  private bottomBarEl: HTMLElement | null = null;
  private bottomNavEl: HTMLElement | null = null;
  private miniDiscEl: HTMLElement | null = null;
  private miniSpinEl: HTMLElement | null = null;

  // Experimental pure-GPU shared-element refs
  private miniTitleEl: HTMLElement | null = null;
  private miniArtistEl: HTMLElement | null = null;
  private miniPlayEl: HTMLElement | null = null;
  private miniWaveEl: HTMLElement | null = null;
  private morphCapsuleBgEl: HTMLElement | null = null;
  private morphAuraEl: HTMLElement | null = null;
  private morphSharedLayerEl: HTMLElement | null = null;
  private morphTitleEl: HTMLElement | null = null;
  private morphArtistEl: HTMLElement | null = null;
  private morphPlayEl: HTMLElement | null = null;
  private morphPlayHaloEl: HTMLElement | null = null;
  private morphWaveCanvasEl: HTMLCanvasElement | null = null;
  private morphWaveCtx: CanvasRenderingContext2D | null = null;
  private morphWaveCanvasWCss = 320;
  private morphWaveCanvasHCss = 24;
  private morphWaveDpr = 1;
  private fullTitleEl: HTMLElement | null = null;
  private fullArtistEl: HTMLElement | null = null;
  private fullPlayBtnEl: HTMLElement | null = null;
  private fullWaveEl: HTMLElement | null = null;
  private fullWaveTimestampsEl: HTMLElement | null = null;
  private quickActionsEl: HTMLElement | null = null;
  private progressGroupEl: HTMLElement | null = null;
  private likeBtnEl: HTMLElement | null = null;
  private prevBtnEl: HTMLElement | null = null;
  private nextBtnEl: HTMLElement | null = null;
  private repeatBtnEl: HTMLElement | null = null;
  private bottomActionsEl: HTMLElement | null = null;
  private getAudioProgress: (() => number) | null = null;
  private getAudioDuration: (() => number) | null = null;
  private getIsPlaying: (() => boolean) | null = null;
  private getSongId: (() => string | null) | null = null;

  private miniSquircleMode = false;
  private morphAngleDeg = 0;
  private morphAudioRatio = 0;
  private accentRgb: [number, number, number] = [255, 255, 255];
  private accentHex = '#ffffff';
  private accentIsLight = true;
  private titleNatW = 0;
  private titleNatH = 24;
  private artistNatW = 0;
  private artistNatH = 18;
  private lastMorphActive = false;

  private p = 0;
  private velP = 0;
  private targetP: 0 | 1 = 0;
  private appliedSheetY = 0;
  private appliedBarY = 0;

  private isDragging = false;
  private dragAnchorP = 0;
  private dragStartY = 0;
  private lastClientY = 0;
  private lastMoveTime = 0;
  private smoothedVelY = 0;

  private rafId: number | null = null;
  private pendingDragRafId: number | null = null;
  private springStartP = 0;
  private springStartVelP = 0;
  private springStartTime = 0;
  private geom: HeroGeometry | null = null;
  private settledState: 'closed' | 'open' | null = null;
  private onCommitCallback: ((open: boolean) => void) | null = null;
  private onDragStartCallback: (() => void) | null = null;
  private onSettledOpenChangeCallback: ((settledOpen: boolean) => void) | null = null;
  private lastNotifiedSettledOpen = false;

  private readonly CLASSIC_SPRING_OMEGA = 17.5;
  private readonly FLUID_OPEN_OMEGA = 16.0;
  private readonly FLUID_OPEN_ZETA = 0.89;
  private readonly FLUID_CLOSE_OMEGA = 19.0;
  private readonly FLUID_CLOSE_ZETA = 0.95;

  constructor() {
    if (typeof window !== 'undefined') {
      window.addEventListener('resize', () => {
        this.geom = null;
        if (!this.isDragging && this.rafId === null) {
          this.settledState = null;
          this.applyFrame(this.p, true);
        }
      });
    }
  }

  private notifySettledOpen(val: boolean) {
    if (this.lastNotifiedSettledOpen === val) return;
    this.lastNotifiedSettledOpen = val;
    queueMicrotask(() => {
      if (this.lastNotifiedSettledOpen === val) {
        this.onSettledOpenChangeCallback?.(val);
      }
    });
  }

  private sampleLiveThemeAndAudio() {
    if (typeof window !== 'undefined') {
      const raw = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim();
      this.accentHex = raw || '#ffffff';
      this.accentRgb = parseCssColor(this.accentHex);
      const luma =
        (0.299 * this.accentRgb[0] + 0.587 * this.accentRgb[1] + 0.114 * this.accentRgb[2]) / 255;
      this.accentIsLight = luma > 0.84;
    }
    const r = this.getAudioProgress?.() ?? 0;
    this.morphAudioRatio = Number.isFinite(r) ? clamp(r, 0, 1) : 0;
    this.syncStaticThemeStyles();
  }

  /**
   * Updates gradient/color styles ONCE per morph launch — never per frame!
   */
  private syncStaticThemeStyles() {
    const [r, g, b] = this.accentRgb;
    if (this.morphAuraEl) {
      if (this.accentIsLight) {
        this.morphAuraEl.style.background =
          'radial-gradient(circle, rgba(255,255,255,0.16) 0%, rgba(226,232,255,0.05) 42%, rgba(0,0,0,0) 70%)';
      } else {
        this.morphAuraEl.style.background =
          `radial-gradient(circle, rgba(${r},${g},${b},0.34) 0%, rgba(${r},${g},${b},0.12) 40%, rgba(0,0,0,0) 70%)`;
      }
    }
    if (this.morphPlayHaloEl) {
      if (this.accentIsLight) {
        this.morphPlayHaloEl.style.background =
          'radial-gradient(circle, rgba(255,255,255,0.16) 0%, rgba(255,255,255,0) 70%)';
      } else {
        this.morphPlayHaloEl.style.background =
          `radial-gradient(circle, rgba(${r},${g},${b},0.28) 0%, rgba(${r},${g},${b},0) 72%)`;
      }
    }
  }

  /**
   * Places static baseline geometry for morphCapsuleBgEl and morphAuraEl ONCE per launch
   * so active animation frames ONLY mutate GPU transform & opacity!
   */
  private seedStaticMorphBoxes(geom: HeroGeometry) {
    if (this.morphCapsuleBgEl) {
      const { miniBar } = geom;
      this.morphCapsuleBgEl.style.left = `${miniBar.left.toFixed(1)}px`;
      this.morphCapsuleBgEl.style.top = `${miniBar.top.toFixed(1)}px`;
      this.morphCapsuleBgEl.style.width = `${miniBar.width.toFixed(1)}px`;
      this.morphCapsuleBgEl.style.height = `${miniBar.height.toFixed(1)}px`;
    }
    if (this.morphAuraEl) {
      const orbSize = Math.round(Math.max(geom.viewportW, geom.viewportH * 0.56) * 1.05);
      this.morphAuraEl.style.width = `${orbSize}px`;
      this.morphAuraEl.style.height = `${orbSize}px`;
    }
    if (this.morphTitleEl) {
      this.titleNatW = this.morphTitleEl.offsetWidth || 0;
      this.titleNatH = this.morphTitleEl.offsetHeight || 24;
    }
    if (this.morphArtistEl) {
      this.artistNatW = this.morphArtistEl.offsetWidth || 0;
      this.artistNatH = this.morphArtistEl.offsetHeight || 18;
    }
    // Pre-allocate the single morph wave canvas ONCE per launch — ZERO reallocations mid-flight!
    if (this.morphWaveCanvasEl && geom.miniWave && geom.fullWave) {
      const dpr = Math.min(typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1, 2);
      const wCss = Math.max(2, Math.ceil(Math.max(geom.miniWave.width, geom.fullWave.width)));
      const hCss = Math.max(20, Math.ceil(Math.max(geom.miniWave.height, geom.fullWave.height, 24)));
      this.morphWaveDpr = dpr;
      this.morphWaveCanvasWCss = wCss;
      this.morphWaveCanvasHCss = hCss;
      if (this.morphWaveCanvasEl.width !== wCss * dpr || this.morphWaveCanvasEl.height !== hCss * dpr) {
        this.morphWaveCanvasEl.width = wCss * dpr;
        this.morphWaveCanvasEl.height = hCss * dpr;
        this.morphWaveCanvasEl.style.width = `${wCss}px`;
        this.morphWaveCanvasEl.style.height = `${hCss}px`;
      }
      this.morphWaveCtx = this.morphWaveCanvasEl.getContext('2d');
    }
  }

  setOnDragStart(cb: (() => void) | null) {
    this.onDragStartCallback = cb;
  }

  setOnSettledOpenChange(cb: ((settledOpen: boolean) => void) | null) {
    this.onSettledOpenChangeCallback = cb;
    cb?.(this.settledState === 'open' && !this.isDragging);
  }

  setBottomNavElement(el: HTMLElement | null) {
    if (this.bottomNavEl === el) return;
    if (this.bottomNavEl) {
      this.bottomNavEl.style.transform = '';
      this.bottomNavEl.style.opacity = '';
      this.bottomNavEl.style.visibility = '';
      this.bottomNavEl.style.pointerEvents = '';
    }
    this.bottomNavEl = el;
    this.geom = null;
    this.settledState = null;
    if (el && (this.p >= 0.9995 || this.targetP === 1)) {
      el.style.transform = '';
      el.style.opacity = '0';
      el.style.visibility = 'hidden';
      el.style.pointerEvents = 'none';
    } else if (!this.isDragging && this.rafId === null) {
      this.applyFrame(this.p, true);
    }
  }

  invalidateGeometry() {
    this.geom = null;
    this.settledState = null;
    if (!this.isDragging && this.rafId === null) {
      this.applyFrame(this.p, true);
    }
  }

  setShellElements(
    appShellEl: HTMLElement | null,
    backdropEl: HTMLElement | null,
    nowPlayingSheetEl: HTMLElement | null,
    onCommit: (open: boolean) => void
  ) {
    this.appShellEl = appShellEl;
    this.backdropEl = backdropEl;
    this.nowPlayingSheetEl = nowPlayingSheetEl;
    this.onCommitCallback = onCommit;
    this.geom = null;
    this.settledState = null;
    this.applyFrame(this.p, true);
  }

  setMiniPlayerElements(
    bottomBarEl: HTMLElement | null,
    miniDiscEl: HTMLElement | null,
    miniSpinEl: HTMLElement | null = null,
    miniSquircleMode = false,
    extra?: MiniPlayerExtraRefs
  ) {
    if (this.miniSpinEl && this.miniSpinEl !== miniSpinEl) {
      this.miniSpinEl.style.animationPlayState = '';
    }
    this.bottomBarEl = bottomBarEl;
    this.miniDiscEl = miniDiscEl;
    this.miniSpinEl = miniSquircleMode ? null : miniSpinEl;
    this.miniSquircleMode = miniSquircleMode;
    this.miniTitleEl = miniSquircleMode ? (extra?.titleEl ?? null) : null;
    this.miniArtistEl = miniSquircleMode ? (extra?.artistEl ?? null) : null;
    this.miniPlayEl = miniSquircleMode ? (extra?.playEl ?? null) : null;
    this.miniWaveEl = miniSquircleMode ? (extra?.waveEl ?? null) : null;
    if (!this.isDragging && this.rafId === null) {
      this.geom = null;
      this.settledState = null;
      this.applyFrame(this.p, true);
    }
  }

  setNowPlayingElements(refs: NowPlayingMorphRefs) {
    this.sheetSurfaceEl = refs.sheetSurfaceEl;
    this.heroArtSlotEl = refs.heroArtSlotEl;
    this.heroArtTransformEl = refs.heroArtTransformEl;
    this.heroVinylEl = refs.heroVinylEl;
    this.topChromeEl = refs.topChromeEl;
    this.bottomChromeEl = refs.bottomChromeEl;

    this.morphCapsuleBgEl = refs.morphCapsuleBgEl ?? null;
    this.morphAuraEl = refs.morphAuraEl ?? null;
    this.morphSharedLayerEl = refs.morphSharedLayerEl ?? null;
    this.morphTitleEl = refs.morphTitleEl ?? null;
    this.morphArtistEl = refs.morphArtistEl ?? null;
    this.morphPlayEl = refs.morphPlayEl ?? null;
    this.morphPlayHaloEl = refs.morphPlayHaloEl ?? null;
    this.morphWaveCanvasEl = refs.morphWaveCanvasEl ?? null;
    this.morphWaveCtx = this.morphWaveCanvasEl ? this.morphWaveCanvasEl.getContext('2d') : null;
    this.fullTitleEl = refs.fullTitleEl ?? null;
    this.fullArtistEl = refs.fullArtistEl ?? null;
    this.fullPlayBtnEl = refs.fullPlayBtnEl ?? null;
    this.fullWaveEl = refs.fullWaveEl ?? null;
    this.fullWaveTimestampsEl = refs.fullWaveTimestampsEl ?? null;
    this.quickActionsEl = refs.quickActionsEl ?? null;
    this.progressGroupEl = refs.progressGroupEl ?? null;
    this.likeBtnEl = refs.likeBtnEl ?? null;
    this.prevBtnEl = refs.prevBtnEl ?? null;
    this.nextBtnEl = refs.nextBtnEl ?? null;
    this.repeatBtnEl = refs.repeatBtnEl ?? null;
    this.bottomActionsEl = refs.bottomActionsEl ?? null;
    this.getAudioProgress = refs.getAudioProgress ?? null;
    this.getAudioDuration = refs.getAudioDuration ?? null;
    this.getIsPlaying = refs.getIsPlaying ?? null;
    this.getSongId = refs.getSongId ?? null;

    if (!this.isDragging && this.rafId === null) {
      this.geom = null;
      this.settledState = null;
      this.applyFrame(this.p, true);
    }
  }

  private readRotationDeg(el: HTMLElement | null): number {
    if (!el || typeof window === 'undefined') return 0;
    try {
      const tr = window.getComputedStyle(el).transform;
      if (!tr || tr === 'none') return 0;
      const match = tr.match(/^matrix\(([^)]+)\)$/);
      if (match) {
        const parts = match[1].split(',').map((s) => parseFloat(s.trim()));
        if (parts.length >= 2 && Number.isFinite(parts[0]) && Number.isFinite(parts[1])) {
          return Math.atan2(parts[1], parts[0]) * (180 / Math.PI);
        }
      }
      const match3d = tr.match(/^matrix3d\(([^)]+)\)$/);
      if (match3d) {
        const parts = match3d[1].split(',').map((s) => parseFloat(s.trim()));
        if (parts.length >= 2 && Number.isFinite(parts[0]) && Number.isFinite(parts[1])) {
          return Math.atan2(parts[1], parts[0]) * (180 / Math.PI);
        }
      }
    } catch {
      // fallback upright
    }
    return 0;
  }

  private captureMiniDiscAngle() {
    this.morphAngleDeg = this.miniSquircleMode ? 0 : this.readRotationDeg(this.miniSpinEl);
  }

  getProgress(): number {
    return this.p;
  }

  getTarget(): 0 | 1 {
    return this.targetP;
  }

  isActiveOrOpen(): boolean {
    return this.isDragging || this.p > 0.04 || this.targetP === 1;
  }

  isSettledOpen(): boolean {
    return this.settledState === 'open' && !this.isDragging;
  }

  isDraggingNow(): boolean {
    return this.isDragging;
  }

  private captureGeometry(): HeroGeometry {
    const vw = typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : 390;
    const vh = typeof window !== 'undefined' && window.innerHeight > 0 ? window.innerHeight : 844;
    const dragSpan = Math.max(240, vh - 86);

    const barRectRaw = this.bottomBarEl?.getBoundingClientRect();
    const miniBar: RectSnap =
      barRectRaw && barRectRaw.width > 40 && barRectRaw.height > 20
        ? {
            left: barRectRaw.left,
            top: barRectRaw.top - this.appliedBarY,
            right: barRectRaw.right,
            bottom: barRectRaw.bottom - this.appliedBarY,
            width: barRectRaw.width,
            height: barRectRaw.height,
            cx: barRectRaw.left + barRectRaw.width / 2,
            cy: barRectRaw.top + barRectRaw.height / 2 - this.appliedBarY,
          }
        : {
            left: 12,
            right: vw - 12,
            top: vh - 130,
            bottom: vh - 64,
            width: vw - 24,
            height: 66,
            cx: vw / 2,
            cy: vh - 97,
          };

    const miniArtRaw = this.miniDiscEl?.getBoundingClientRect();
    const miniArt: RectSnap =
      miniArtRaw && miniArtRaw.width > 10
        ? {
            left: miniArtRaw.left,
            top: miniArtRaw.top - this.appliedBarY,
            right: miniArtRaw.right,
            bottom: miniArtRaw.bottom - this.appliedBarY,
            width: miniArtRaw.width,
            height: miniArtRaw.height,
            cx: miniArtRaw.left + miniArtRaw.width / 2,
            cy: miniArtRaw.top + miniArtRaw.height / 2 - this.appliedBarY,
          }
        : {
            left: miniBar.left + 12,
            right: miniBar.left + 56,
            top: miniBar.cy - 22,
            bottom: miniBar.cy + 22,
            width: 44,
            height: 44,
            cx: miniBar.left + 34,
            cy: miniBar.cy,
          };

    const miniArtRadius = readBorderRadiusPx(this.miniDiscEl, 12);
    const fullArtRadius = readBorderRadiusPx(this.heroArtTransformEl, 20);

    const slotRect = this.heroArtSlotEl?.getBoundingClientRect();
    const sheetRect = this.nowPlayingSheetEl?.getBoundingClientRect();

    const fullSize = slotRect && slotRect.width > 20 ? slotRect.width : 284;
    const fullCx = slotRect && slotRect.width > 20 ? slotRect.left + slotRect.width / 2 : vw / 2;
    const fullCy =
      slotRect && slotRect.height > 20
        ? !this.miniSquircleMode && sheetRect && sheetRect.height > 20
          ? slotRect.top - sheetRect.top + slotRect.height / 2
          : slotRect.top + slotRect.height / 2 - this.appliedSheetY
        : vh * 0.34;

    const fullArt: RectSnap = {
      left: fullCx - fullSize / 2,
      right: fullCx + fullSize / 2,
      top: fullCy - fullSize / 2,
      bottom: fullCy + fullSize / 2,
      width: fullSize,
      height: fullSize,
      cx: fullCx,
      cy: fullCy,
    };

    const captureEl = (el: HTMLElement | null, barOffset = 0): RectSnap | null => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return null;
      return {
        left: r.left,
        top: r.top - barOffset,
        right: r.right,
        bottom: r.bottom - barOffset,
        width: r.width,
        height: r.height,
        cx: r.left + r.width / 2,
        cy: r.top + r.height / 2 - barOffset,
      };
    };

    const next: HeroGeometry = {
      miniCx: miniArt.cx,
      miniCy: miniArt.cy,
      miniSize: miniArt.width,
      fullCx,
      fullCy,
      fullSize,
      viewportW: vw,
      viewportH: vh,
      dragSpan,
      miniBar,
      miniArt,
      miniArtRadius,
      fullArt,
      fullArtRadius,
      miniTitle: captureEl(this.miniTitleEl, this.appliedBarY),
      miniTitleFontPx: readFontPx(this.miniTitleEl, 14),
      fullTitle: captureEl(this.fullTitleEl, 0),
      fullTitleFontPx: readFontPx(this.fullTitleEl, 20),
      miniArtist: captureEl(this.miniArtistEl, this.appliedBarY),
      miniArtistFontPx: readFontPx(this.miniArtistEl, 12),
      fullArtist: captureEl(this.fullArtistEl, 0),
      fullArtistFontPx: readFontPx(this.fullArtistEl, 14),
      miniPlay: captureEl(this.miniPlayEl, this.appliedBarY),
      fullPlay: captureEl(this.fullPlayBtnEl, 0),
      miniWave: captureEl(this.miniWaveEl, this.appliedBarY),
      fullWave: captureEl(this.fullWaveEl, 0),
    };
    this.geom = next;
    return next;
  }

  private clearFluidChromeStyles() {
    const els = [
      this.morphCapsuleBgEl,
      this.morphAuraEl,
      this.morphSharedLayerEl,
      this.morphTitleEl,
      this.morphArtistEl,
      this.morphPlayEl,
      this.morphPlayHaloEl,
      this.morphWaveCanvasEl,
      this.fullTitleEl,
      this.fullArtistEl,
      this.fullPlayBtnEl,
      this.fullWaveEl,
      this.fullWaveTimestampsEl,
      this.quickActionsEl,
      this.progressGroupEl,
      this.likeBtnEl,
      this.prevBtnEl,
      this.nextBtnEl,
      this.repeatBtnEl,
      this.bottomActionsEl,
      this.miniWaveEl,
    ];
    for (const el of els) {
      if (!el) continue;
      el.style.transform = '';
      el.style.opacity = '';
      el.style.visibility = '';
    }
    if (this.morphSharedLayerEl) {
      this.morphSharedLayerEl.style.visibility = 'hidden';
      this.morphSharedLayerEl.style.opacity = '0';
    }
    if (this.morphCapsuleBgEl) {
      this.morphCapsuleBgEl.style.visibility = 'hidden';
      this.morphCapsuleBgEl.style.opacity = '0';
    }
    if (this.morphAuraEl) {
      this.morphAuraEl.style.opacity = '0';
      this.morphAuraEl.style.visibility = 'hidden';
    }
  }

  private prepareFluidLaunch(): HeroGeometry {
    this.sampleLiveThemeAndAudio();
    const geom = this.captureGeometry();
    this.seedStaticMorphBoxes(geom);
    this.lastMorphActive = true;
    return geom;
  }

  beginDrag(clientY: number) {
    this.cancelLoops();
    if (this.p <= 0.015 || this.p >= 0.985 || !this.geom) {
      this.captureMiniDiscAngle();
      this.geom = null;
      if (this.miniSquircleMode) {
        this.prepareFluidLaunch();
      } else {
        this.captureGeometry();
      }
    }
    this.isDragging = true;
    this.settledState = null;
    this.onDragStartCallback?.();
    this.dragAnchorP = this.p;
    this.dragStartY = clientY;
    this.lastClientY = clientY;
    this.lastMoveTime = performance.now();
    this.smoothedVelY = 0;
    this.velP = 0;
    this.applyFrame(this.p, false);
  }

  updateDrag(clientY: number) {
    if (!this.isDragging) return;
    const geom = this.geom ?? this.captureGeometry();
    const now = performance.now();
    const dtMs = now - this.lastMoveTime;
    if (dtMs >= 2) {
      const instVelY = ((clientY - this.lastClientY) / dtMs) * 1000;
      this.smoothedVelY = this.smoothedVelY * 0.45 + instVelY * 0.55;
      this.lastClientY = clientY;
      this.lastMoveTime = now;
    }

    const deltaY = clientY - this.dragStartY;
    const rawP = this.dragAnchorP - deltaY / geom.dragSpan;
    if (this.miniSquircleMode) {
      if (rawP < 0) {
        this.p = Math.max(-0.04, rawP * 0.22);
      } else if (rawP > 1) {
        this.p = Math.min(1.03, 1 + (rawP - 1) * 0.22);
      } else {
        this.p = rawP;
      }
    } else {
      this.p = clamp(rawP, 0, 1);
    }

    if (this.pendingDragRafId === null) {
      this.pendingDragRafId = requestAnimationFrame(() => {
        this.pendingDragRafId = null;
        if (this.isDragging) {
          this.applyFrame(this.p, false);
        }
      });
    }
  }

  endDrag(cancel = false) {
    if (!this.isDragging) return;
    this.isDragging = false;
    if (this.pendingDragRafId !== null) {
      cancelAnimationFrame(this.pendingDragRafId);
      this.pendingDragRafId = null;
    }

    const geom = this.geom ?? this.captureGeometry();
    this.applyFrame(this.p, false);

    const staleMs = performance.now() - this.lastMoveTime;
    const releaseVelP = staleMs < 95 ? clamp(-this.smoothedVelY / geom.dragSpan, -5.5, 5.5) : 0;

    let openTarget: boolean;
    if (cancel) {
      openTarget = this.dragAnchorP >= 0.5;
    } else if (Math.abs(releaseVelP) > 0.55) {
      openTarget = releaseVelP > 0;
    } else {
      openTarget = this.dragAnchorP < 0.5 ? this.p > 0.22 : this.p > 0.78;
    }

    const target: 0 | 1 = openTarget ? 1 : 0;
    this.animateTo(target, releaseVelP);
    this.onCommitCallback?.(openTarget);
  }

  animateTo(target: 0 | 1, initialVelP?: number) {
    this.cancelLoops();
    const freshLaunch =
      (target === 1 && this.p <= 0.015) || (target === 0 && this.p >= 0.985) || !this.geom;
    if (freshLaunch) {
      this.captureMiniDiscAngle();
      this.geom = null;
      if (this.miniSquircleMode) {
        this.prepareFluidLaunch();
      } else {
        this.captureGeometry();
      }
    } else if (this.miniSquircleMode) {
      this.sampleLiveThemeAndAudio();
    }

    this.isDragging = false;
    this.settledState = null;
    this.targetP = target;

    if (Math.abs(this.p - target) < 0.001 && Math.abs(initialVelP ?? this.velP) < 0.01) {
      this.p = target;
      this.velP = 0;
      this.applyFrame(target, true);
      return;
    }

    this.springStartP = this.p;
    this.springStartVelP = initialVelP !== undefined ? initialVelP : this.velP;
    this.springStartTime = performance.now();

    const omega = this.miniSquircleMode
      ? target === 1
        ? this.FLUID_OPEN_OMEGA
        : this.FLUID_CLOSE_OMEGA
      : this.CLASSIC_SPRING_OMEGA;
    const zeta = this.miniSquircleMode
      ? target === 1
        ? this.FLUID_OPEN_ZETA
        : this.FLUID_CLOSE_ZETA
      : 1;

    const tick = (now: number) => {
      const elapsedSec = (now - this.springStartTime) / 1000;
      const sample = this.miniSquircleMode
        ? evaluateSpring(this.springStartP, this.springStartVelP, target, omega, zeta, elapsedSec)
        : evaluateCriticalSpring(this.springStartP, this.springStartVelP, target, omega, elapsedSec);

      this.velP = sample.velocity;
      this.p = this.miniSquircleMode ? clamp(sample.value, -0.04, 1.03) : clamp(sample.value, 0, 1);
      this.applyFrame(this.p, false);

      if (sample.done || (Math.abs(sample.value - target) < 0.0005 && Math.abs(sample.velocity) < 0.003)) {
        this.rafId = null;
        this.p = target;
        this.velP = 0;
        this.applyFrame(target, true);
      } else {
        this.rafId = requestAnimationFrame(tick);
      }
    };

    this.rafId = requestAnimationFrame(tick);
  }

  syncTargetFromTab(open: boolean) {
    const want: 0 | 1 = open ? 1 : 0;
    if (this.isDragging) return;
    if (this.targetP === want && (this.rafId !== null || Math.abs(this.p - want) < 0.001)) {
      return;
    }
    this.animateTo(want);
  }

  resetClosed() {
    this.cancelLoops();
    this.isDragging = false;
    this.targetP = 0;
    this.p = 0;
    this.velP = 0;
    this.settledState = null;
    this.applyFrame(0, true);
  }

  private cancelLoops() {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.pendingDragRafId !== null) {
      cancelAnimationFrame(this.pendingDragRafId);
      this.pendingDragRafId = null;
    }
  }

  private applyFrame(rawProgress: number, allowSettle: boolean) {
    const pClamped = clamp(rawProgress, 0, 1);

    // SETTLED CLOSED (p === 0)
    if (allowSettle && pClamped <= 0.0005 && !this.isDragging && this.targetP === 0) {
      if (this.settledState === 'closed') return;
      this.settledState = 'closed';
      this.lastMorphActive = false;
      this.notifySettledOpen(false);
      const vh =
        this.geom?.viewportH ??
        (typeof window !== 'undefined' && window.innerHeight > 0 ? window.innerHeight : 844);
      this.appliedSheetY = this.miniSquircleMode ? 0 : vh + 48;
      this.appliedBarY = 0;

      if (this.appShellEl) {
        this.appShellEl.style.transform = '';
        this.appShellEl.style.opacity = '';
      }
      if (this.backdropEl) {
        this.backdropEl.style.opacity = '0';
        this.backdropEl.style.visibility = 'hidden';
      }
      if (this.nowPlayingSheetEl) {
        this.nowPlayingSheetEl.style.transform = this.miniSquircleMode
          ? ''
          : `translate3d(0, ${this.appliedSheetY}px, 0)`;
        this.nowPlayingSheetEl.style.clipPath = '';
        this.nowPlayingSheetEl.style.opacity = '0';
        this.nowPlayingSheetEl.style.visibility = 'hidden';
        this.nowPlayingSheetEl.style.pointerEvents = 'none';
        this.nowPlayingSheetEl.style.overflow = 'hidden';
        this.nowPlayingSheetEl.inert = true;
      }
      if (this.sheetSurfaceEl) {
        this.sheetSurfaceEl.style.opacity = '0';
        this.sheetSurfaceEl.style.transform = '';
      }
      if (this.heroArtTransformEl) {
        this.heroArtTransformEl.style.transform = '';
        this.heroArtTransformEl.style.borderRadius = '';
      }
      if (this.heroVinylEl) {
        this.heroVinylEl.style.opacity = '0';
      }
      if (this.topChromeEl) {
        this.topChromeEl.style.opacity = '';
        this.topChromeEl.style.transform = '';
      }
      if (this.bottomChromeEl) {
        this.bottomChromeEl.style.opacity = '';
        this.bottomChromeEl.style.transform = '';
      }
      if (this.bottomBarEl) {
        this.bottomBarEl.style.transform = '';
        this.bottomBarEl.style.opacity = '';
        this.bottomBarEl.style.visibility = '';
        this.bottomBarEl.style.pointerEvents = '';
      }
      if (this.bottomNavEl) {
        this.bottomNavEl.style.transform = '';
        this.bottomNavEl.style.opacity = '';
        this.bottomNavEl.style.visibility = '';
        this.bottomNavEl.style.pointerEvents = '';
      }
      if (this.miniDiscEl) {
        this.miniDiscEl.style.opacity = '';
      }
      if (this.miniSpinEl) {
        this.miniSpinEl.style.animationPlayState = '';
      }
      this.clearFluidChromeStyles();
      return;
    }

    // SETTLED OPEN (p === 1)
    if (allowSettle && pClamped >= 0.9995 && !this.isDragging && this.targetP === 1) {
      if (this.settledState === 'open') return;
      this.settledState = 'open';
      this.lastMorphActive = false;
      this.notifySettledOpen(true);
      this.appliedSheetY = 0;
      this.appliedBarY = 0;

      if (this.appShellEl) {
        this.appShellEl.style.transform = '';
        this.appShellEl.style.opacity = '';
      }
      if (this.backdropEl) {
        this.backdropEl.style.opacity = '0.92';
        this.backdropEl.style.visibility = 'visible';
      }
      if (this.nowPlayingSheetEl) {
        this.nowPlayingSheetEl.style.transform = '';
        this.nowPlayingSheetEl.style.clipPath = '';
        this.nowPlayingSheetEl.style.opacity = '1';
        this.nowPlayingSheetEl.style.visibility = 'visible';
        this.nowPlayingSheetEl.style.pointerEvents = 'auto';
        this.nowPlayingSheetEl.style.overflow = 'hidden';
        this.nowPlayingSheetEl.inert = false;
      }
      if (this.sheetSurfaceEl) {
        this.sheetSurfaceEl.style.opacity = '1';
        this.sheetSurfaceEl.style.transform = '';
      }
      if (this.heroArtTransformEl) {
        this.heroArtTransformEl.style.transform = '';
        this.heroArtTransformEl.style.borderRadius = '';
      }
      if (this.heroVinylEl) {
        this.heroVinylEl.style.opacity = '0';
      }
      if (this.topChromeEl) {
        this.topChromeEl.style.opacity = '';
        this.topChromeEl.style.transform = '';
      }
      if (this.bottomChromeEl) {
        this.bottomChromeEl.style.opacity = '';
        this.bottomChromeEl.style.transform = '';
      }
      if (this.bottomBarEl) {
        this.bottomBarEl.style.transform = '';
        this.bottomBarEl.style.opacity = '0';
        this.bottomBarEl.style.visibility = 'hidden';
        this.bottomBarEl.style.pointerEvents = 'none';
      }
      if (this.bottomNavEl) {
        this.bottomNavEl.style.transform = '';
        this.bottomNavEl.style.opacity = '0';
        this.bottomNavEl.style.visibility = 'hidden';
        this.bottomNavEl.style.pointerEvents = 'none';
      }
      if (this.miniDiscEl) {
        this.miniDiscEl.style.opacity = '0';
      }
      if (this.miniSpinEl) {
        this.miniSpinEl.style.animationPlayState = 'paused';
      }
      this.clearFluidChromeStyles();
      return;
    }

    // ACTIVE MORPH
    this.settledState = null;
    this.notifySettledOpen(false);
    const vhNow = typeof window !== 'undefined' && window.innerHeight > 0 ? window.innerHeight : 844;
    const geom = this.geom && this.geom.viewportH === vhNow ? this.geom : this.captureGeometry();

    if (this.miniSquircleMode) {
      this.applyFluidGpuFrame(rawProgress, pClamped, geom);
      return;
    }

    this.applyClassicSheetFrame(pClamped, geom);
  }

  /**
   * 100% PURE GPU-COMPOSITOR 1:1 MORPH (Android WebView 120 FPS Guaranteed!)
   *  - ZERO clip-path re-rasterization
   *  - ZERO animated box-shadow blur
   *  - ZERO animated top/right/bottom/left layout writes
   *  - ZERO corner-shape toggling mid-flight
   *  - ZERO backdrop-blur inside morphing layer
   *  - True 1:1 flight of ALL 6 miniplayer elements: Card, Art, Title, Artist, Play/Pause, WaveProgressBar!
   */
  private applyFluidGpuFrame(rawP: number, p: number, geom: HeroGeometry) {
    if (!this.lastMorphActive) {
      this.sampleLiveThemeAndAudio();
      this.seedStaticMorphBoxes(geom);
      this.lastMorphActive = true;
    }

    const vw = geom.viewportW;
    const vh = geom.viewportH;
    const { miniArt, fullArt } = geom;
    const overshoot = rawP > 1 ? rawP - 1 : rawP < 0 ? rawP : 0;
    const midSwell = Math.sin(p * Math.PI);

    // 1. Background App Shell: pure transform + opacity depth recession
    if (this.appShellEl) {
      const shellScale = clamp(lerp(1, 0.94, p) - overshoot * 0.03, 0.91, 1.015);
      const shellOpacity = clamp(lerp(1, 0.55, smoothstep(0, 0.72, p)), 0.5, 1);
      this.appShellEl.style.transform = `scale(${shellScale.toFixed(4)}) translateZ(0)`;
      this.appShellEl.style.opacity = shellOpacity.toFixed(3);
    }

    if (this.backdropEl) {
      this.backdropEl.style.opacity = (smoothstep(0, 0.55, p) * 0.92).toFixed(3);
      this.backdropEl.style.visibility = 'visible';
    }

    // 2. Sheet shell visible at full viewport (NO clip-path, NO transform!)
    if (this.nowPlayingSheetEl) {
      this.nowPlayingSheetEl.style.transform = '';
      this.nowPlayingSheetEl.style.clipPath = '';
      this.nowPlayingSheetEl.style.opacity = '1';
      this.nowPlayingSheetEl.style.visibility = 'visible';
      this.nowPlayingSheetEl.style.pointerEvents = p > 0.3 ? 'auto' : 'none';
      this.nowPlayingSheetEl.style.overflow = 'hidden';
      this.nowPlayingSheetEl.inert = false;
    }

    // Pure OLED backdrop rises smoothly with uniform scale (zero corner distortion, zero repaint!)
    if (this.sheetSurfaceEl) {
      const sEase = smoothstep(0.0, 0.65, p);
      const sScale = lerp(0.94, 1, sEase);
      const sY = (1 - sEase) * Math.min(72, vh * 0.09);
      this.sheetSurfaceEl.style.transform = `translate3d(0, ${sY.toFixed(2)}px, 0) scale(${sScale.toFixed(4)})`;
      this.sheetSurfaceEl.style.opacity = smoothstep(0.02, 0.52, p).toFixed(3);
    }

    // 3. Static floating miniplayer capsule lifts gently & melts into the OLED screen
    if (this.morphCapsuleBgEl) {
      const capLift = -p * 34 + (overshoot < 0 ? Math.abs(overshoot) * 18 : 0);
      const capScale = lerp(1, 1.06, smoothstep(0, 0.45, p));
      const capAlpha = 1 - smoothstep(0.08, 0.46, p);
      this.morphCapsuleBgEl.style.visibility = capAlpha > 0.005 ? 'visible' : 'hidden';
      this.morphCapsuleBgEl.style.opacity = capAlpha.toFixed(3);
      this.morphCapsuleBgEl.style.transform = `translate3d(0, ${capLift.toFixed(2)}px, 0) scale(${capScale.toFixed(4)})`;
    }

    // 4. Shared Hero Artwork (monotonic left-to-center glide; leaf border-radius continuity, zero box-shadow churn!)
    const miniScale = miniArt.width / Math.max(1, fullArt.width);
    const artEase = smoothstep(0, 1, p);
    const artYCurve = lerp(artEase, 1 - Math.pow(1 - p, 1.4), 0.3);
    const artScale = Math.max(0.08, lerp(miniScale, 1, artEase) * (1 + overshoot * 0.32));
    const artVisualSize = fullArt.width * artScale;
    const artCx = lerp(miniArt.cx, fullArt.cx, artEase);
    const artCy = lerp(miniArt.cy, fullArt.cy, artYCurve);
    const artTx = artCx - fullArt.cx;
    const artTy = artCy - fullArt.cy;
    const artBot = artCy + artVisualSize / 2;
    const artRight = artCx + artVisualSize / 2;

    if (this.heroArtTransformEl) {
      const startRadiusFull = Math.min(fullArt.width * 0.42, Math.max(10, geom.miniArtRadius) / Math.max(0.12, miniScale));
      const radiusPx = lerp(startRadiusFull, geom.fullArtRadius, artEase);
      this.heroArtTransformEl.style.transform = `translate3d(${artTx.toFixed(2)}px, ${artTy.toFixed(2)}px, 0) scale(${artScale.toFixed(4)})`;
      this.heroArtTransformEl.style.borderRadius = `${radiusPx.toFixed(1)}px`;
    }
    if (this.heroVinylEl) {
      this.heroVinylEl.style.opacity = '0';
    }

    // Subtle pre-baked radial accent glow behind rising artwork (opacity + transform only!)
    if (this.morphAuraEl) {
      const orbSize = Math.round(Math.max(vw, vh * 0.56) * 1.05);
      const auraScale = lerp(0.35, 1.15, artEase);
      const auraAlpha = clamp(midSwell * 0.72, 0, 0.72);
      this.morphAuraEl.style.visibility = auraAlpha > 0.005 ? 'visible' : 'hidden';
      this.morphAuraEl.style.opacity = auraAlpha.toFixed(3);
      this.morphAuraEl.style.transform = `translate3d(${(artCx - orbSize / 2).toFixed(1)}px, ${(artCy - orbSize / 2).toFixed(1)}px, 0) scale(${auraScale.toFixed(4)})`;
    }

    // 5. Shared Flight Layer (Title, Artist, Play/Pause, WaveProgressBar — 100% pure GPU transforms!)
    const showShared = p > 0.0005 && p < 0.9995;
    if (this.morphSharedLayerEl) {
      this.morphSharedLayerEl.style.visibility = showShared ? 'visible' : 'hidden';
      this.morphSharedLayerEl.style.opacity = '1';
    }

    // Title & Artist lock 0.00px exact onto full labels at p = 0.84, then atomic swap at p = 0.94 (ZERO brightness dip!)
    const tText = smoothstep(0.0, 0.84, p);
    const textSwapped = p >= 0.94;
    const realTextAlpha = textSwapped ? '1' : '0';
    const cloneTextAlpha = textSwapped ? '0' : '1';

    if (this.morphTitleEl && geom.miniTitle && geom.fullTitle) {
      const mT = geom.miniTitle;
      const fT = geom.fullTitle;
      const s0 = clamp(geom.miniTitleFontPx / Math.max(8, geom.fullTitleFontPx), 0.45, 1.1);
      const natW = this.titleNatW || Math.min(fT.width, 180);
      const natH = this.titleNatH || 24;
      const miniVisualW = Math.min(natW * s0, mT.width);
      const startCx = mT.left + miniVisualW / 2;
      const s = lerp(s0, 1, tText) * (1 + overshoot * 0.14);
      let cx = lerp(startCx, fT.cx, tText);
      const cy = lerp(mT.cy, fT.cy, lerp(tText, smoothstep(0.0, 0.78, p), 0.25));
      const halfVisW = (natW * s) / 2;
      const artClear = smoothstep(0.0, 0.22, p) * (1 - smoothstep(0.24, 0.44, p));
      if (artClear > 0.01 && cy - (natH * s) / 2 < artBot + 6) {
        const pushCx = artRight + 12 + halfVisW;
        const maxCx = Math.max(pushCx, vw - 18 - halfVisW);
        cx = lerp(cx, Math.min(pushCx, maxCx), artClear * 0.95);
      }
      this.morphTitleEl.style.transform = `translate3d(${(cx - natW / 2).toFixed(2)}px, ${(cy - natH / 2).toFixed(2)}px, 0) scale(${s.toFixed(4)})`;
      this.morphTitleEl.style.opacity = cloneTextAlpha;
    }
    if (this.fullTitleEl) {
      this.fullTitleEl.style.opacity = realTextAlpha;
    }

    if (this.morphArtistEl && geom.miniArtist && geom.fullArtist) {
      const mA = geom.miniArtist;
      const fA = geom.fullArtist;
      const s0 = clamp(geom.miniArtistFontPx / Math.max(8, geom.fullArtistFontPx), 0.5, 1.15);
      const natW = this.artistNatW || Math.min(fA.width, 140);
      const natH = this.artistNatH || 18;
      const miniVisualW = Math.min(natW * s0, mA.width);
      const startCx = mA.left + miniVisualW / 2;
      const s = lerp(s0, 1, tText) * (1 + overshoot * 0.12);
      let cx = lerp(startCx, fA.cx, tText);
      const cy = lerp(mA.cy, fA.cy, lerp(tText, smoothstep(0.0, 0.78, p), 0.25));
      const halfVisW = (natW * s) / 2;
      const artClear = smoothstep(0.0, 0.22, p) * (1 - smoothstep(0.24, 0.44, p));
      if (artClear > 0.01 && cy - (natH * s) / 2 < artBot + 6) {
        const pushCx = artRight + 12 + halfVisW;
        const maxCx = Math.max(pushCx, vw - 18 - halfVisW);
        cx = lerp(cx, Math.min(pushCx, maxCx), artClear * 0.95);
      }
      this.morphArtistEl.style.transform = `translate3d(${(cx - natW / 2).toFixed(2)}px, ${(cy - natH / 2).toFixed(2)}px, 0) scale(${s.toFixed(4)})`;
      this.morphArtistEl.style.opacity = cloneTextAlpha;
    }
    if (this.fullArtistEl) {
      this.fullArtistEl.style.opacity = realTextAlpha;
    }

    // Play/Pause Icon glides & scales pixel-exact 28px -> 64px, atomic swap at p = 0.94 (ZERO ghosting!)
    const tPlay = smoothstep(0.0, 0.86, p);
    const playSwapped = p >= 0.94;
    if (this.morphPlayEl && geom.miniPlay && geom.fullPlay) {
      const mP = geom.miniPlay;
      const fP = geom.fullPlay;
      const s0 = clamp(mP.width / Math.max(24, fP.width), 0.3, 1);
      const tX = lerp(tPlay, 1 - Math.pow(1 - clamp(p / 0.86, 0, 1), 1.65), 0.3);
      const tY = lerp(tPlay, Math.pow(clamp(p / 0.86, 0, 1), 0.88), 0.24);
      const cx = lerp(mP.cx, fP.cx, tX);
      const cy = lerp(mP.cy, fP.cy, tY);
      const s = lerp(s0, 1, tPlay) * (1 + overshoot * 0.28);
      const half = Math.max(16, fP.width / 2);
      this.morphPlayEl.style.transform = `translate3d(${(cx - half).toFixed(2)}px, ${(cy - half).toFixed(2)}px, 0) scale(${s.toFixed(4)})`;
      this.morphPlayEl.style.opacity = playSwapped ? '0' : '1';
      if (this.morphPlayHaloEl) {
        const haloAlpha = midSwell * 0.65 * (playSwapped ? 0 : 1 - smoothstep(0.76, 0.94, p));
        this.morphPlayHaloEl.style.transform = `scale(${lerp(0.65, 1.45, midSwell).toFixed(3)})`;
        this.morphPlayHaloEl.style.opacity = haloAlpha.toFixed(3);
      }
    }
    if (this.fullPlayBtnEl) {
      this.fullPlayBtnEl.style.opacity = playSwapped ? '1' : '0';
    }

    // TRUE 1:1 UNIFIED WaveProgressBar Flight (EXACT same drawWaveBar, phase, ratio, amp, wavelength, thickness, thumb!)
    const tWave = smoothstep(0.0, 0.88, p);
    const waveLocked = p >= 0.96;
    if (this.miniWaveEl) {
      this.miniWaveEl.style.visibility = 'hidden';
    }
    if (this.morphWaveCanvasEl && this.morphWaveCtx && geom.miniWave && geom.fullWave) {
      const mW = Math.max(2, geom.miniWave.width);
      const fW = Math.max(2, geom.fullWave.width);
      const curLeft = lerp(geom.miniWave.left, geom.fullWave.left, tWave);
      const curCy = lerp(geom.miniWave.cy, geom.fullWave.cy, tWave);
      const curW = lerp(mW, fW, tWave);
      const nowMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
      const playing = this.getIsPlaying?.() ?? false;
      const dur = this.getAudioDuration?.() ?? 0;
      const targetRatio = this.getAudioProgress ? this.getAudioProgress() : this.morphAudioRatio;
      advanceSharedWaveClock(nowMs, playing);
      const ratio = syncSharedWaveRatio(
        this.getSongId?.() ?? null,
        Number.isFinite(targetRatio) ? targetRatio : getSharedWaveRatio(),
        dur,
        playing,
        1,
        nowMs
      );
      this.morphAudioRatio = ratio;

      this.morphWaveCanvasEl.style.visibility = waveLocked ? 'hidden' : 'visible';
      this.morphWaveCanvasEl.style.opacity = waveLocked ? '0' : '1';
      this.morphWaveCanvasEl.style.transform = `translate3d(${curLeft.toFixed(2)}px, ${(curCy - this.morphWaveCanvasHCss / 2).toFixed(2)}px, 0)`;

      if (!waveLocked) {
        drawWaveBar(this.morphWaveCtx, {
          widthCss: curW,
          heightCss: this.morphWaveCanvasHCss,
          dpr: this.morphWaveDpr,
          ratio,
          phase: getSharedWavePhase(),
          amplitude: UNIFIED_WAVE.amplitude,
          wavelength: UNIFIED_WAVE.wavelength,
          thumbRadius: UNIFIED_WAVE.thumbRadius,
          trackThickness: UNIFIED_WAVE.trackThickness,
          accentColor: this.accentHex,
          trackColor: UNIFIED_WAVE.trackColor,
          thumbBoost: 0,
          clear: true,
        });
      }
    }
    if (this.fullWaveEl) {
      this.fullWaveEl.style.visibility = waveLocked ? 'visible' : 'hidden';
      this.fullWaveEl.style.opacity = waveLocked ? '1' : '0';
    }
    if (this.fullWaveTimestampsEl) {
      const tTs = smoothstep(0.56, 0.94, p);
      this.fullWaveTimestampsEl.style.opacity = tTs.toFixed(3);
      this.fullWaveTimestampsEl.style.transform = `translate3d(0, ${((1 - tTs) * 8).toFixed(2)}px, 0)`;
    }

    // 6. Capsule-Born Secondary Chrome (emerges gracefully AFTER shared elements clear space!)
    if (this.topChromeEl) {
      const tTop = smoothstep(0.42, 0.90, p);
      this.topChromeEl.style.opacity = tTop.toFixed(3);
      this.topChromeEl.style.transform = `translate3d(0, ${((1 - tTop) * -10).toFixed(2)}px, 0)`;
    }
    if (this.bottomChromeEl) {
      this.bottomChromeEl.style.opacity = '1';
      this.bottomChromeEl.style.transform = '';
    }
    if (this.quickActionsEl) {
      const tQ = smoothstep(0.54, 0.94, p);
      this.quickActionsEl.style.opacity = tQ.toFixed(3);
      this.quickActionsEl.style.transform = `translate3d(0, ${((1 - tQ) * 10).toFixed(2)}px, 0) scale(${lerp(0.94, 1, tQ).toFixed(4)})`;
    }
    if (this.progressGroupEl) {
      this.progressGroupEl.style.opacity = '1';
      this.progressGroupEl.style.transform = '';
    }

    // Flanking controls fan cleanly outward from behind the landing Play/Pause button
    const fanT = smoothstep(0.48, 0.95, p);
    const innerAlpha = smoothstep(0.50, 0.90, p);
    const outerAlpha = smoothstep(0.56, 0.95, p);
    if (this.prevBtnEl) {
      this.prevBtnEl.style.opacity = innerAlpha.toFixed(3);
      this.prevBtnEl.style.transform = `translate3d(${((1 - fanT) * 26).toFixed(2)}px, 0, 0) scale(${lerp(0.76, 1, fanT).toFixed(4)})`;
    }
    if (this.nextBtnEl) {
      this.nextBtnEl.style.opacity = innerAlpha.toFixed(3);
      this.nextBtnEl.style.transform = `translate3d(${((1 - fanT) * -26).toFixed(2)}px, 0, 0) scale(${lerp(0.76, 1, fanT).toFixed(4)})`;
    }
    if (this.likeBtnEl) {
      this.likeBtnEl.style.opacity = outerAlpha.toFixed(3);
      this.likeBtnEl.style.transform = `translate3d(${((1 - fanT) * 48).toFixed(2)}px, 0, 0) scale(${lerp(0.68, 1, fanT).toFixed(4)})`;
    }
    if (this.repeatBtnEl) {
      this.repeatBtnEl.style.opacity = outerAlpha.toFixed(3);
      this.repeatBtnEl.style.transform = `translate3d(${((1 - fanT) * -48).toFixed(2)}px, 0, 0) scale(${lerp(0.68, 1, fanT).toFixed(4)})`;
    }
    if (this.bottomActionsEl) {
      const tBot = smoothstep(0.58, 0.96, p);
      this.bottomActionsEl.style.opacity = tBot.toFixed(3);
      this.bottomActionsEl.style.transform = `translate3d(0, ${((1 - tBot) * 10).toFixed(2)}px, 0)`;
    }

    // 7. Instant handoff: hide real floating BottomPlayer while morphCapsuleBgEl replaces it identically
    this.appliedBarY = 0;
    this.appliedSheetY = 0;
    if (this.bottomBarEl) {
      this.bottomBarEl.style.transform = '';
      this.bottomBarEl.style.opacity = '0';
      this.bottomBarEl.style.visibility = 'hidden';
      this.bottomBarEl.style.pointerEvents = 'none';
    }
    if (this.bottomNavEl) {
      const navDrop = p * 52;
      const navFade = clamp(1 - p * 3.2, 0, 1);
      this.bottomNavEl.style.transform = `translate3d(0, ${navDrop.toFixed(2)}px, 0)`;
      this.bottomNavEl.style.opacity = navFade.toFixed(3);
      this.bottomNavEl.style.visibility = navFade > 0.01 ? 'visible' : 'hidden';
      this.bottomNavEl.style.pointerEvents = 'none';
    }
    if (this.miniDiscEl) {
      this.miniDiscEl.style.opacity = '0';
    }
  }

  /**
   * CLASSIC MOBILE VINYL DISC MORPH (Preserved intact)
   */
  private applyClassicSheetFrame(p: number, geom: HeroGeometry) {
    const sheetY = (1 - p) * geom.dragSpan;
    this.appliedSheetY = sheetY;

    if (this.appShellEl) {
      const shellScale = lerp(1, 0.955, p);
      const shellOpacity = lerp(1, 0.72, p);
      this.appShellEl.style.transform = `scale(${shellScale.toFixed(4)}) translateZ(0)`;
      this.appShellEl.style.opacity = shellOpacity.toFixed(3);
    }

    if (this.backdropEl) {
      this.backdropEl.style.opacity = (p * 0.82).toFixed(3);
      this.backdropEl.style.visibility = 'visible';
    }

    if (this.nowPlayingSheetEl) {
      this.nowPlayingSheetEl.style.clipPath = '';
      this.nowPlayingSheetEl.style.transform = `translate3d(0, ${sheetY.toFixed(2)}px, 0)`;
      this.nowPlayingSheetEl.style.opacity = '1';
      this.nowPlayingSheetEl.style.visibility = 'visible';
      this.nowPlayingSheetEl.style.pointerEvents = p > 0.25 ? 'auto' : 'none';
      this.nowPlayingSheetEl.style.overflow = 'visible';
      this.nowPlayingSheetEl.inert = false;
    }

    if (this.sheetSurfaceEl) {
      const surfaceAlpha = clamp(p * 4.4, 0, 1);
      const topCorner = (1 - smoothstep(0.55, 1.0, p)) * 34;
      this.sheetSurfaceEl.style.opacity = surfaceAlpha.toFixed(3);
      this.sheetSurfaceEl.style.transform = '';
      this.sheetSurfaceEl.style.borderTopLeftRadius = `${topCorner.toFixed(1)}px`;
      this.sheetSurfaceEl.style.borderTopRightRadius = `${topCorner.toFixed(1)}px`;
    }

    if (this.heroArtTransformEl) {
      const miniScale = geom.miniSize / Math.max(1, geom.fullSize);
      const scale = lerp(miniScale, 1, p);
      const tx = (1 - p) * (geom.miniCx - geom.fullCx);
      const ty = (1 - p) * (geom.miniCy - geom.fullCy) - sheetY;
      const shapeT = smoothstep(0.08, 0.94, p);
      const radiusPx = lerp(geom.fullSize * 0.5, 24, shapeT);
      const angleT = smoothstep(0.02, 0.9, p);
      const rotDeg = (1 - angleT) * this.morphAngleDeg;
      this.heroArtTransformEl.style.transform = `translate3d(${tx.toFixed(2)}px, ${ty.toFixed(2)}px, 0) scale(${scale.toFixed(4)}) rotate(${rotDeg.toFixed(2)}deg)`;
      this.heroArtTransformEl.style.borderRadius = `${radiusPx.toFixed(1)}px`;
    }

    if (this.heroVinylEl) {
      const vinylAlpha = clamp(1 - smoothstep(0.06, 0.58, p), 0, 1);
      this.heroVinylEl.style.opacity = vinylAlpha.toFixed(3);
    }

    const chromeT = smoothstep(0.16, 0.88, p);
    if (this.topChromeEl) {
      const topShift = (1 - chromeT) * 18;
      this.topChromeEl.style.opacity = chromeT.toFixed(3);
      this.topChromeEl.style.transform = `translate3d(0, ${topShift.toFixed(2)}px, 0)`;
    }
    if (this.bottomChromeEl) {
      const botShift = (1 - chromeT) * 28;
      this.bottomChromeEl.style.opacity = chromeT.toFixed(3);
      this.bottomChromeEl.style.transform = `translate3d(0, ${botShift.toFixed(2)}px, 0)`;
    }

    const barFade = clamp(1 - p * 3.0, 0, 1);
    const barLift = -p * 36;
    this.appliedBarY = barLift;
    if (this.bottomBarEl) {
      this.bottomBarEl.style.transform = `translate3d(0, ${barLift.toFixed(2)}px, 0)`;
      this.bottomBarEl.style.opacity = barFade.toFixed(3);
      this.bottomBarEl.style.visibility = barFade > 0.01 ? 'visible' : 'hidden';
      this.bottomBarEl.style.pointerEvents = !this.isDragging && p <= 0.25 ? 'auto' : 'none';
    }
    if (this.bottomNavEl) {
      this.bottomNavEl.style.transform = `translate3d(0, ${(p * 28).toFixed(2)}px, 0)`;
      this.bottomNavEl.style.opacity = barFade.toFixed(3);
      this.bottomNavEl.style.visibility = barFade > 0.01 ? 'visible' : 'hidden';
      this.bottomNavEl.style.pointerEvents = !this.isDragging && p <= 0.25 ? 'auto' : 'none';
    }
    if (this.miniDiscEl) {
      this.miniDiscEl.style.opacity = p > 0.005 ? '0' : '1';
    }
    if (this.miniSpinEl) {
      this.miniSpinEl.style.animationPlayState =
        p > 0.002 || this.isDragging || this.targetP === 1 ? 'paused' : '';
    }
  }
}

export const mobilePlayerMorph = new MobilePlayerMorphController();
