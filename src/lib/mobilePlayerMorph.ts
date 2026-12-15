import { clamp, evaluateCriticalSpring, lerp, smoothstep } from './spring';

interface HeroGeometry {
  miniCx: number;
  miniCy: number;
  miniSize: number;
  fullCx: number;
  fullCy: number;
  fullSize: number;
  viewportH: number;
  dragSpan: number;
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
  private miniSquircleMode = false;
  private morphAngleDeg = 0;

  private p = 0; // 0 = mini player resting, 1 = full Now Playing resting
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

  private notifySettledOpen(val: boolean) {
    if (this.lastNotifiedSettledOpen === val) return;
    this.lastNotifiedSettledOpen = val;
    this.onSettledOpenChangeCallback?.(val);
  }

  private readonly SPRING_OMEGA = 17.5;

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

  setOnDragStart(cb: (() => void) | null) {
    this.onDragStartCallback = cb;
  }

  setOnSettledOpenChange(cb: ((settledOpen: boolean) => void) | null) {
    this.onSettledOpenChangeCallback = cb;
    cb?.(this.settledState === 'open' && !this.isDragging);
  }

  /** Registers the mobile bottom navigation bar so it fades/glides in sync with the mini player. */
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

  /** Invalidates cached mini-disc coordinates after layout changes (e.g. Experimental UI toggle). */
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
    miniSquircleMode = false
  ) {
    if (this.miniSpinEl && this.miniSpinEl !== miniSpinEl) {
      this.miniSpinEl.style.animationPlayState = '';
    }
    this.bottomBarEl = bottomBarEl;
    this.miniDiscEl = miniDiscEl;
    this.miniSpinEl = miniSquircleMode ? null : miniSpinEl;
    this.miniSquircleMode = miniSquircleMode;
    this.geom = null;
    this.settledState = null;
    this.applyFrame(this.p, true);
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

  setNowPlayingElements(refs: {
    sheetSurfaceEl: HTMLElement | null;
    heroArtSlotEl: HTMLElement | null;
    heroArtTransformEl: HTMLElement | null;
    heroVinylEl: HTMLElement | null;
    topChromeEl: HTMLElement | null;
    bottomChromeEl: HTMLElement | null;
  }) {
    this.sheetSurfaceEl = refs.sheetSurfaceEl;
    this.heroArtSlotEl = refs.heroArtSlotEl;
    this.heroArtTransformEl = refs.heroArtTransformEl;
    this.heroVinylEl = refs.heroVinylEl;
    this.topChromeEl = refs.topChromeEl;
    this.bottomChromeEl = refs.bottomChromeEl;
    this.geom = null;
    this.settledState = null;
    this.applyFrame(this.p, true);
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
    const vh = typeof window !== 'undefined' && window.innerHeight > 0 ? window.innerHeight : 800;
    const dragSpan = Math.max(240, vh - 68);

    const miniRect = this.miniDiscEl?.getBoundingClientRect();
    const barRect = this.bottomBarEl?.getBoundingClientRect();
    const slotRect = this.heroArtSlotEl?.getBoundingClientRect();
    const sheetRect = this.nowPlayingSheetEl?.getBoundingClientRect();

    const miniSize = miniRect && miniRect.width > 10 ? miniRect.width : 64;
    const miniCx = miniRect && miniRect.width > 10 ? miniRect.left + miniRect.width / 2 : 52;
    const miniCy =
      miniRect && miniRect.height > 10
        ? miniRect.top + miniRect.height / 2 - this.appliedBarY
        : vh - (this.bottomNavEl ? 104 : 52);

    const fullSize = slotRect && slotRect.width > 20 ? slotRect.width : 280;
    const fullCx = slotRect && slotRect.width > 20 ? slotRect.left + slotRect.width / 2 : 195;
    const fullCy =
      slotRect && slotRect.height > 20
        ? sheetRect && sheetRect.height > 20
          ? slotRect.top - sheetRect.top + slotRect.height / 2
          : slotRect.top + slotRect.height / 2 - this.appliedSheetY
        : vh * 0.36;

    const next: HeroGeometry = {
      miniCx,
      miniCy,
      miniSize,
      fullCx,
      fullCy,
      fullSize,
      viewportH: vh,
      dragSpan,
    };
    this.geom = next;
    return next;
  }

  beginDrag(clientY: number) {
    this.cancelLoops();
    if (this.p <= 0.015) {
      this.captureMiniDiscAngle();
    } else if (this.p >= 0.985) {
      this.captureMiniDiscAngle();
    }
    this.isDragging = true;
    this.settledState = null;
    this.onDragStartCallback?.();
    this.captureGeometry();
    this.dragAnchorP = this.p;
    this.dragStartY = clientY;
    this.lastClientY = clientY;
    this.lastMoveTime = performance.now();
    this.smoothedVelY = 0;
    this.velP = 0;
    this.applyFrame(this.p, true);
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
    this.p = clamp(this.dragAnchorP - deltaY / geom.dragSpan, 0, 1);

    // Coalesce DOM style writes smoothly with next display vsync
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
    // Apply final sampled position synchronously before computing release trajectory
    this.applyFrame(this.p, false);

    // Ignore stale velocity if finger paused cleanly before lifting (>90ms)
    const staleMs = performance.now() - this.lastMoveTime;
    const releaseVelP = staleMs < 95 ? clamp(-this.smoothedVelY / geom.dragSpan, -5.5, 5.5) : 0;

    let openTarget: boolean;
    if (cancel) {
      openTarget = this.dragAnchorP >= 0.5;
    } else if (Math.abs(releaseVelP) > 0.55) {
      openTarget = releaseVelP > 0;
    } else {
      openTarget = this.dragAnchorP < 0.5 ? this.p > 0.24 : this.p > 0.76;
    }

    const target: 0 | 1 = openTarget ? 1 : 0;
    this.animateTo(target, releaseVelP);
    this.onCommitCallback?.(openTarget);
  }

  animateTo(target: 0 | 1, initialVelP?: number) {
    this.cancelLoops();
    if ((target === 1 && this.p <= 0.015) || (target === 0 && this.p >= 0.985)) {
      this.captureMiniDiscAngle();
    }
    this.isDragging = false;
    this.settledState = null;
    this.targetP = target;
    this.captureGeometry();

    if (Math.abs(this.p - target) < 0.001 && Math.abs(initialVelP ?? this.velP) < 0.01) {
      this.p = target;
      this.velP = 0;
      this.applyFrame(target, true);
      return;
    }

    this.springStartP = this.p;
    this.springStartVelP = initialVelP !== undefined ? initialVelP : this.velP;
    this.springStartTime = performance.now();

    const tick = (now: number) => {
      const elapsedSec = (now - this.springStartTime) / 1000;
      const sample = evaluateCriticalSpring(
        this.springStartP,
        this.springStartVelP,
        target,
        this.SPRING_OMEGA,
        elapsedSec
      );

      this.velP = sample.velocity;
      // Prevent slight velocity overshoot outside screen bounds cleanly while keeping energy
      this.p = clamp(sample.value, 0, 1);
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

  private applyFrame(progress: number, allowSettle: boolean) {
    const p = clamp(progress, 0, 1);

    if (allowSettle && p <= 0.0005 && !this.isDragging && this.targetP === 0) {
      if (this.settledState === 'closed') return;
      this.settledState = 'closed';
      const vh =
        this.geom?.viewportH ??
        (typeof window !== 'undefined' && window.innerHeight > 0 ? window.innerHeight : 800);
      this.appliedSheetY = vh + 48;
      this.appliedBarY = 0;

      if (this.appShellEl) {
        this.appShellEl.style.transform = '';
        this.appShellEl.style.opacity = '';
        this.appShellEl.style.borderRadius = '';
      }
      if (this.backdropEl) {
        this.backdropEl.style.opacity = '0';
        this.backdropEl.style.visibility = 'hidden';
      }
      if (this.nowPlayingSheetEl) {
        this.nowPlayingSheetEl.style.transform = `translate3d(0, ${this.appliedSheetY}px, 0)`;
        this.nowPlayingSheetEl.style.opacity = '0';
        this.nowPlayingSheetEl.style.visibility = 'hidden';
        this.nowPlayingSheetEl.style.pointerEvents = 'none';
        this.nowPlayingSheetEl.style.overflow = 'hidden';
        this.nowPlayingSheetEl.inert = true;
      }
      if (this.sheetSurfaceEl) {
        this.sheetSurfaceEl.style.opacity = '0';
        this.sheetSurfaceEl.style.transform = '';
        this.sheetSurfaceEl.style.borderTopLeftRadius = '34px';
        this.sheetSurfaceEl.style.borderTopRightRadius = '34px';
        (this.sheetSurfaceEl.style as any).cornerShape = 'squircle';
      }
      if (this.heroArtTransformEl) {
        this.heroArtTransformEl.style.transform = '';
        this.heroArtTransformEl.style.borderRadius = '';
        (this.heroArtTransformEl.style as any).cornerShape = '';
        this.heroArtTransformEl.style.clipPath = '';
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
      return;
    }

    if (allowSettle && p >= 0.9995 && !this.isDragging && this.targetP === 1) {
      if (this.settledState === 'open') return;
      this.settledState = 'open';
      this.notifySettledOpen(true);
      this.appliedSheetY = 0;
      this.appliedBarY = 0;

      if (this.appShellEl) {
        this.appShellEl.style.transform = '';
        this.appShellEl.style.opacity = '';
        this.appShellEl.style.borderRadius = '';
      }
      if (this.backdropEl) {
        this.backdropEl.style.opacity = '0.82';
        this.backdropEl.style.visibility = 'visible';
      }
      if (this.nowPlayingSheetEl) {
        // Clear transform when settled open so fixed child sheets bind directly to viewport
        this.nowPlayingSheetEl.style.transform = '';
        this.nowPlayingSheetEl.style.opacity = '1';
        this.nowPlayingSheetEl.style.visibility = 'visible';
        this.nowPlayingSheetEl.style.pointerEvents = 'auto';
        this.nowPlayingSheetEl.style.overflow = 'hidden';
        this.nowPlayingSheetEl.inert = false;
      }
      if (this.sheetSurfaceEl) {
        this.sheetSurfaceEl.style.opacity = '1';
        this.sheetSurfaceEl.style.transform = '';
        this.sheetSurfaceEl.style.borderTopLeftRadius = '0px';
        this.sheetSurfaceEl.style.borderTopRightRadius = '0px';
        (this.sheetSurfaceEl.style as any).cornerShape = '';
      }
      if (this.heroArtTransformEl) {
        this.heroArtTransformEl.style.transform = '';
        this.heroArtTransformEl.style.borderRadius = '';
        (this.heroArtTransformEl.style as any).cornerShape = '';
        const supportsSquircle =
          typeof CSS !== 'undefined' && typeof CSS.supports === 'function' && CSS.supports('corner-shape', 'squircle');
        this.heroArtTransformEl.style.clipPath = supportsSquircle ? '' : 'url(#vibes-sq-art)';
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
      return;
    }

    this.settledState = null;
    this.notifySettledOpen(false);
    const vhNow = typeof window !== 'undefined' && window.innerHeight > 0 ? window.innerHeight : 800;
    const geom = this.geom && this.geom.viewportH === vhNow ? this.geom : this.captureGeometry();
    const sheetY = (1 - p) * geom.dragSpan;
    this.appliedSheetY = sheetY;

    // 1. Underlying app shell subtle depth recession
    if (this.appShellEl) {
      const shellScale = lerp(1, 0.955, p);
      const shellOpacity = lerp(1, 0.72, p);
      this.appShellEl.style.transform = `scale(${shellScale.toFixed(4)}) translateZ(0)`;
      this.appShellEl.style.opacity = shellOpacity.toFixed(3);
      this.appShellEl.style.borderRadius = p > 0.01 && p < 0.99 ? '22px' : '';
      (this.appShellEl.style as any).cornerShape = p > 0.01 && p < 0.99 ? 'squircle' : '';
    }

    // 2. Backdrop scrim
    if (this.backdropEl) {
      this.backdropEl.style.opacity = (p * 0.82).toFixed(3);
      this.backdropEl.style.visibility = 'visible';
    }

    // 3. Outer rising sheet + rounded pure black surface
    if (this.nowPlayingSheetEl) {
      this.nowPlayingSheetEl.style.transform = `translate3d(0, ${sheetY.toFixed(2)}px, 0)`;
      this.nowPlayingSheetEl.style.opacity = '1';
      this.nowPlayingSheetEl.style.visibility = 'visible';
      this.nowPlayingSheetEl.style.pointerEvents = p > 0.25 ? 'auto' : 'none';
      this.nowPlayingSheetEl.style.overflow = 'visible';
      this.nowPlayingSheetEl.inert = false;
    }

    if (this.sheetSurfaceEl) {
      if (this.miniSquircleMode) {
        const surfaceAlpha = smoothstep(0.02, 0.36, p);
        const topCorner = (1 - smoothstep(0.45, 1.0, p)) * 30;
        const sheetScale = lerp(0.92, 1, smoothstep(0, 0.85, p));
        this.sheetSurfaceEl.style.opacity = surfaceAlpha.toFixed(3);
        this.sheetSurfaceEl.style.transform = `scale(${sheetScale.toFixed(4)}) translateZ(0)`;
        this.sheetSurfaceEl.style.borderTopLeftRadius = `${topCorner.toFixed(1)}px`;
        this.sheetSurfaceEl.style.borderTopRightRadius = `${topCorner.toFixed(1)}px`;
        (this.sheetSurfaceEl.style as any).cornerShape = 'squircle';
      } else {
        const surfaceAlpha = clamp(p * 4.4, 0, 1);
        const topCorner = (1 - smoothstep(0.55, 1.0, p)) * 34;
        this.sheetSurfaceEl.style.opacity = surfaceAlpha.toFixed(3);
        this.sheetSurfaceEl.style.transform = '';
        this.sheetSurfaceEl.style.borderTopLeftRadius = `${topCorner.toFixed(1)}px`;
        this.sheetSurfaceEl.style.borderTopRightRadius = `${topCorner.toFixed(1)}px`;
        (this.sheetSurfaceEl.style as any).cornerShape = 'squircle';
      }
    }

    // 4. Shared Hero Artwork Morph (Experimental clean squircle <-> full squircle OR Classic spinning disc <-> upright squircle)
    if (this.heroArtTransformEl) {
      const miniScale = geom.miniSize / Math.max(1, geom.fullSize);
      const scale = lerp(miniScale, 1, p);
      const tx = (1 - p) * (geom.miniCx - geom.fullCx);
      const ty = (1 - p) * (geom.miniCy - geom.fullCy) - sheetY;
      if (this.miniSquircleMode) {
        const startRadiusFull = Math.min(geom.fullSize * 0.34, 14 / Math.max(0.14, miniScale));
        const radiusPx = lerp(startRadiusFull, 24, smoothstep(0, 1, p));
        this.heroArtTransformEl.style.transform = `translate3d(${tx.toFixed(2)}px, ${ty.toFixed(2)}px, 0) scale(${scale.toFixed(4)})`;
        this.heroArtTransformEl.style.borderRadius = `${radiusPx.toFixed(1)}px`;
        (this.heroArtTransformEl.style as any).cornerShape = 'squircle';
        // Avoid per-frame SVG clipPath re-rasterization on mobile GPUs during active morph
        this.heroArtTransformEl.style.clipPath = '';
      } else {
        const shapeT = smoothstep(0.08, 0.94, p);
        const radiusPx = lerp(geom.fullSize * 0.5, 24, shapeT);
        const angleT = smoothstep(0.02, 0.9, p);
        const rotDeg = (1 - angleT) * this.morphAngleDeg;
        this.heroArtTransformEl.style.transform = `translate3d(${tx.toFixed(2)}px, ${ty.toFixed(2)}px, 0) scale(${scale.toFixed(4)}) rotate(${rotDeg.toFixed(2)}deg)`;
        this.heroArtTransformEl.style.borderRadius = `${radiusPx.toFixed(1)}px`;
        (this.heroArtTransformEl.style as any).cornerShape = shapeT < 0.14 ? 'round' : 'squircle';
        this.heroArtTransformEl.style.clipPath = '';
      }
    }

    if (this.heroVinylEl) {
      const vinylAlpha = this.miniSquircleMode ? 0 : clamp(1 - smoothstep(0.06, 0.58, p), 0, 1);
      this.heroVinylEl.style.opacity = vinylAlpha.toFixed(3);
    }

    // 5. Top & bottom secondary chrome fade/glide into place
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

    // 6. BottomPlayer bar lift/scale/fade & mini-disc handoff
    const barFade = clamp(1 - p * 3.0, 0, 1);
    const barLift = this.miniSquircleMode ? -p * 20 : -p * 36;
    const barScale = this.miniSquircleMode ? lerp(1, 0.94, smoothstep(0, 0.5, p)) : 1;
    const navDrop = this.miniSquircleMode ? p * 44 : p * 28;
    this.appliedBarY = barLift;
    if (this.bottomBarEl) {
      this.bottomBarEl.style.transform = this.miniSquircleMode
        ? `translate3d(0, ${barLift.toFixed(2)}px, 0) scale(${barScale.toFixed(4)})`
        : `translate3d(0, ${barLift.toFixed(2)}px, 0)`;
      this.bottomBarEl.style.opacity = barFade.toFixed(3);
      this.bottomBarEl.style.visibility = barFade > 0.01 ? 'visible' : 'hidden';
      this.bottomBarEl.style.pointerEvents = !this.isDragging && p <= 0.25 ? 'auto' : 'none';
    }
    if (this.bottomNavEl) {
      this.bottomNavEl.style.transform = `translate3d(0, ${navDrop.toFixed(2)}px, 0)`;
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
