import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type PointerEvent,
  type WheelEvent,
} from "react";
import { createPortal } from "react-dom";
import { formatSize } from "../format";
import { Icon } from "../panels/Icon";

export interface LightboxImageItem {
  kind: "image";
  src: string;
  originalSrc?: string;
  alt: string;
  size?: number;
}

export interface LightboxSvgItem {
  kind: "svg";
  svg: string;
  title: string;
}

export type LightboxItem = LightboxImageItem | LightboxSvgItem;

const MIN_SCALE = 0.5;
const MAX_SCALE = 6;
const FIT_EPS = 1.01;
const STAGE_PAD = 16;
const SVG_FRAME_CHROME = 34; // 16px padding * 2 + 1px border * 2
const TAP_SLOP_PX = 6;
const DISMISS_LOCK_PX = 8;
const DISMISS_FLICK_MIN_PX = 30;
const DISMISS_FLICK_VEL = 0.65;

interface ViewState {
  scale: number;
  x: number;
  y: number;
  dismissY: number;
}

interface SafariGestureEvent extends Event {
  scale: number;
  clientX: number;
  clientY: number;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

function dist2(a: { x: number; y: number }, b: { x: number; y: number }): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

export interface PreparedLightboxSvg {
  svg: string;
  viewBox: { width: number; height: number } | null;
}

// Rewrites Mermaid's root SVG id (and all style/marker/url references to it) so
// rendering inside the lightbox never collides with the inline diagram, and
// extracts its viewBox aspect ratio so width="100%" never collapses inside flex.
export function prepareLightboxSvg(rawSvg: string): PreparedLightboxSvg {
  const openTag = /<svg\b[^>]*>/i.exec(rawSvg)?.[0] ?? "";
  const idMatch = /\bid=(["'])([^"']+)\1/i.exec(openTag);
  let svg = rawSvg;
  if (idMatch) {
    const origId = idMatch[2];
    const escaped = origId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    svg = svg.replace(new RegExp(`${escaped}(?![0-9])`, "g"), `${origId}-lb`);
  }
  const vbMatch =
    /\bviewBox=(["'])\s*([-\d.]+)[,\s]+([-\d.]+)[,\s]+([-\d.]+)[,\s]+([-\d.]+)\s*\1/i.exec(openTag);
  let viewBox: { width: number; height: number } | null = null;
  if (vbMatch) {
    const width = Number(vbMatch[4]);
    const height = Number(vbMatch[5]);
    if (Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0) {
      viewBox = { width, height };
    }
  }
  return { svg, viewBox };
}

function viewportBox(): { width: number; height: number } {
  const vv = window.visualViewport;
  return {
    width: vv?.width ?? window.innerWidth,
    height: vv?.height ?? window.innerHeight,
  };
}

// Full-screen interactive viewer for images and rendered Mermaid diagrams:
// direct rAF-coalesced touch/pointer manipulation, focal-point pinch + pan,
// seamless 2->1 finger handoff, incremental wall clamping, drag-safe double-tap,
// swipe-down dismiss, and on-demand "Original" image loading.
export function MediaLightbox({ item, onClose }: { item: LightboxItem; onClose: () => void }) {
  const [displayPct, setDisplayPct] = useState(100);
  const [isZoomed, setIsZoomed] = useState(false);
  const [showOriginal, setShowOriginal] = useState(false);
  const [originalLoaded, setOriginalLoaded] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [stageInner, setStageInner] = useState<{ width: number; height: number }>(() => {
    const vp = viewportBox();
    return {
      width: Math.max(160, vp.width - STAGE_PAD * 2),
      height: Math.max(160, vp.height - 140),
    };
  });

  const dialogRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const mediaRef = useRef<HTMLElement | null>(null);

  // Single synchronous authoritative transform state (never overwritten during render).
  const viewRef = useRef<ViewState>({ scale: 1, x: 0, y: 0, dismissY: 0 });
  const rafRef = useRef<number | null>(null);
  const animateNextRef = useRef(false);
  const metricsRef = useRef({ stageW: 0, stageH: 0, baseW: 0, baseH: 0 });
  const lastTouchEndAtRef = useRef(0);
  const activeTouchCountRef = useRef(0);

  const measureGeometry = useCallback(() => {
    const stage = stageRef.current;
    const media = mediaRef.current ?? contentRef.current;
    const stageW = stage ? Math.max(0, stage.clientWidth - STAGE_PAD * 2) : 0;
    const stageH = stage ? Math.max(0, stage.clientHeight - STAGE_PAD * 2) : 0;
    const baseW = media ? media.offsetWidth : 0;
    const baseH = media ? media.offsetHeight : 0;
    metricsRef.current = { stageW, stageH, baseW, baseH };
    if (stageW > 0 && stageH > 0) {
      setStageInner((prev) =>
        prev.width === stageW && prev.height === stageH ? prev : { width: stageW, height: stageH },
      );
    }
    return metricsRef.current;
  }, []);

  const clampOffset = useCallback(
    (x: number, y: number, scale: number): { x: number; y: number } => {
      if (scale <= FIT_EPS) return { x: 0, y: 0 };
      const m =
        metricsRef.current.stageW > 0 && metricsRef.current.baseW > 0
          ? metricsRef.current
          : measureGeometry();
      if (!m.stageW || !m.stageH || !m.baseW || !m.baseH) return { x, y };
      const maxX = Math.max(0, (m.baseW * scale - m.stageW) / 2);
      const maxY = Math.max(0, (m.baseH * scale - m.stageH) / 2);
      return { x: clamp(x, -maxX, maxX), y: clamp(y, -maxY, maxY) };
    },
    [measureGeometry],
  );

  const applyTransformNow = useCallback((animate: boolean) => {
    const content = contentRef.current;
    if (!content) return;
    const v = viewRef.current;
    const useAnim = animate && !prefersReducedMotion();
    content.style.transition = useAnim
      ? "transform 180ms cubic-bezier(0.22, 1, 0.36, 1), opacity 180ms ease-out"
      : "none";
    content.style.transform = `translate3d(${v.x}px, ${v.y + v.dismissY}px, 0) scale(${v.scale})`;
    content.style.opacity =
      v.dismissY > 0 ? String(Math.max(0.45, Number((1 - v.dismissY / 260).toFixed(3)))) : "1";
  }, []);

  const flushView = useCallback(
    (immediate: boolean, animate: boolean) => {
      const v = viewRef.current;
      const pct = Math.round(v.scale * 100);
      setDisplayPct((prev) => (prev === pct ? prev : pct));
      const zoomed = v.scale > FIT_EPS;
      setIsZoomed((prev) => (prev === zoomed ? prev : zoomed));

      if (immediate) {
        if (rafRef.current !== null) {
          cancelAnimationFrame(rafRef.current);
          rafRef.current = null;
        }
        animateNextRef.current = false;
        applyTransformNow(animate);
        return;
      }
      animateNextRef.current = animate;
      if (rafRef.current === null) {
        rafRef.current = requestAnimationFrame(() => {
          rafRef.current = null;
          const anim = animateNextRef.current;
          animateNextRef.current = false;
          applyTransformNow(anim);
        });
      }
    },
    [applyTransformNow],
  );

  const commitView = useCallback(
    (next: ViewState, opts?: { immediate?: boolean; animate?: boolean }) => {
      viewRef.current = next;
      flushView(Boolean(opts?.immediate), Boolean(opts?.animate));
    },
    [flushView],
  );

  const resetView = useCallback(
    (animate = false) => {
      commitView({ scale: 1, x: 0, y: 0, dismissY: 0 }, { immediate: true, animate });
    },
    [commitView],
  );

  const zoomAtPoint = useCallback(
    (nextScaleRaw: number, clientX?: number, clientY?: number, animate = false) => {
      const v = viewRef.current;
      const prevScale = v.scale;
      const nextScale = clamp(Number(nextScaleRaw.toFixed(3)), MIN_SCALE, MAX_SCALE);
      if (nextScale <= FIT_EPS) {
        commitView({ scale: nextScale, x: 0, y: 0, dismissY: 0 }, { immediate: true, animate });
        return;
      }
      const stage = stageRef.current;
      let nextX = v.x;
      let nextY = v.y;
      if (stage && clientX !== undefined && clientY !== undefined && prevScale > 0) {
        const rect = stage.getBoundingClientRect();
        const cx = rect.left + rect.width / 2;
        const cy = rect.top + rect.height / 2;
        const ratio = nextScale / prevScale;
        nextX = (clientX - cx) * (1 - ratio) + v.x * ratio;
        nextY = (clientY - cy) * (1 - ratio) + v.y * ratio;
      } else if (prevScale > 0) {
        const ratio = nextScale / prevScale;
        nextX = v.x * ratio;
        nextY = v.y * ratio;
      }
      const clamped = clampOffset(nextX, nextY, nextScale);
      commitView(
        { scale: nextScale, x: clamped.x, y: clamped.y, dismissY: 0 },
        { immediate: true, animate },
      );
    },
    [clampOffset, commitView],
  );

  const zoomBy = useCallback(
    (factor: number, clientX?: number, clientY?: number) => {
      zoomAtPoint(viewRef.current.scale * factor, clientX, clientY, false);
    },
    [zoomAtPoint],
  );

  // Stabilize Mermaid SVG markup object identity so React never detaches the
  // touched SVG subtree on re-renders!
  const preparedSvg = useMemo(
    () => (item.kind === "svg" ? prepareLightboxSvg(item.svg) : null),
    [item],
  );
  const svgMarkup = useMemo(
    () => (item.kind === "svg" ? { __html: preparedSvg?.svg ?? item.svg } : null),
    [item, preparedSvg],
  );

  const svgBoxStyle = useMemo(() => {
    const vb = preparedSvg?.viewBox;
    if (!vb) return undefined;
    const availW = Math.max(120, stageInner.width - SVG_FRAME_CHROME);
    const availH = Math.max(80, stageInner.height - SVG_FRAME_CHROME);
    const fit = Math.min(availW / vb.width, availH / vb.height, 2.5);
    return {
      width: Math.max(100, Math.round(vb.width * fit)),
      height: Math.max(60, Math.round(vb.height * fit)),
    };
  }, [preparedSvg, stageInner]);

  const imgBoxStyle = useMemo(
    () => ({
      maxWidth: `${stageInner.width}px`,
      maxHeight: `${stageInner.height}px`,
    }),
    [stageInner],
  );

  // Observe stage & media size changes and re-clamp offsets on resize/rotation.
  useEffect(() => {
    const stage = stageRef.current;
    const update = () => {
      measureGeometry();
      const v = viewRef.current;
      const clamped = clampOffset(v.x, v.y, v.scale);
      if (clamped.x !== v.x || clamped.y !== v.y) {
        commitView({ ...v, x: clamped.x, y: clamped.y }, { immediate: true, animate: false });
      }
    };
    update();
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(update) : null;
    if (ro && stage) ro.observe(stage);
    if (ro && mediaRef.current) ro.observe(mediaRef.current);
    window.addEventListener("resize", update);
    window.visualViewport?.addEventListener("resize", update);
    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", update);
      window.visualViewport?.removeEventListener("resize", update);
    };
  }, [clampOffset, commitView, measureGeometry, svgBoxStyle]);

  // Suppress document-level rubber-band scroll bleed-through while open, and
  // cancel pending rAF writes on unmount.
  useEffect(() => {
    const root = document.documentElement;
    const prevOverscroll = root.style.overscrollBehavior;
    root.style.overscrollBehavior = "none";
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dialogRef.current?.focus({ preventScroll: true });
    applyTransformNow(false);
    return () => {
      root.style.overscrollBehavior = prevOverscroll;
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      if (previous?.isConnected) previous.focus({ preventScroll: true });
    };
  }, [applyTransformNow]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        onClose();
      } else if (e.key === "+" || e.key === "=") {
        e.preventDefault();
        zoomBy(1.25);
      } else if (e.key === "-") {
        e.preventDefault();
        zoomBy(0.8);
      } else if (e.key === "0") {
        e.preventDefault();
        resetView(true);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose, zoomBy, resetView]);

  const onWheel = (e: WheelEvent<HTMLDivElement>) => {
    if (e.deltaY === 0) return;
    const multiplier = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1;
    const dy = clamp(e.deltaY * multiplier, -180, 180);
    const factor = Math.exp(-dy * 0.0025);
    zoomBy(factor, e.clientX, e.clientY);
  };

  // Desktop mouse / pen drag controller (strictly filtered by pointerId,
  // incremental clamping with zero wall sticking, accurate backdrop tap).
  const pointerRef = useRef<{
    id: number;
    startX: number;
    startY: number;
    lastX: number;
    lastY: number;
    moved: boolean;
    startedOnBackdrop: boolean;
    canDrag: boolean;
  } | null>(null);

  const endPointerDrag = useCallback((cancel: boolean) => {
    const d = pointerRef.current;
    if (!d) return null;
    pointerRef.current = null;
    setDragging(false);
    if (cancel) return null;
    return d;
  }, []);

  useEffect(() => {
    const onBlur = () => {
      endPointerDrag(true);
    };
    window.addEventListener("blur", onBlur);
    return () => window.removeEventListener("blur", onBlur);
  }, [endPointerDrag]);

  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.pointerType === "touch" || e.button !== 0) return;
    if (pointerRef.current !== null) return;
    const startedOnBackdrop = e.target === stageRef.current;
    const canDrag = viewRef.current.scale > FIT_EPS;
    pointerRef.current = {
      id: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      lastX: e.clientX,
      lastY: e.clientY,
      moved: false,
      startedOnBackdrop,
      canDrag,
    };
    if (canDrag) {
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        // Ignore synthetic events without an active browser pointer.
      }
      setDragging(true);
    }
  };

  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const d = pointerRef.current;
    if (!d || e.pointerId !== d.id) return;
    const dx = e.clientX - d.lastX;
    const dy = e.clientY - d.lastY;
    d.lastX = e.clientX;
    d.lastY = e.clientY;
    if (!d.moved && Math.hypot(e.clientX - d.startX, e.clientY - d.startY) > TAP_SLOP_PX) {
      d.moved = true;
    }
    if (d.canDrag && viewRef.current.scale > FIT_EPS) {
      const v = viewRef.current;
      const clamped = clampOffset(v.x + dx, v.y + dy, v.scale);
      commitView({ ...v, x: clamped.x, y: clamped.y, dismissY: 0 });
    }
  };

  const onPointerUp = (e: PointerEvent<HTMLDivElement>) => {
    const d = pointerRef.current;
    if (!d || e.pointerId !== d.id) return;
    if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
      try {
        e.currentTarget.releasePointerCapture(e.pointerId);
      } catch {}
    }
    const done = endPointerDrag(false);
    if (done && !done.moved && done.startedOnBackdrop) {
      onClose();
    }
  };

  const onPointerCancel = (e: PointerEvent<HTMLDivElement>) => {
    const d = pointerRef.current;
    if (!d || e.pointerId !== d.id) return;
    endPointerDrag(true);
  };

  const onStageClick = (e: MouseEvent<HTMLDivElement>) => {
    // Handles synthetic/keyboard click fallback without fighting touch or pointerup.
    if (Date.now() - lastTouchEndAtRef.current < 400) return;
    if (e.detail === 0 && e.target === stageRef.current) onClose();
  };

  const onMediaDoubleClick = (e: MouseEvent<HTMLElement>) => {
    // Ignore browser-synthesized dblclick following touch double-tap.
    if (Date.now() - lastTouchEndAtRef.current < 450) return;
    if (viewRef.current.scale > FIT_EPS) resetView(true);
    else zoomAtPoint(2.5, e.clientX, e.clientY, true);
  };

  // Native non-passive touch & Safari trackpad gesture controller.
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;

    type Mode = "idle" | "pending" | "pan" | "dismiss" | "pinch";
    const contacts = new Map<number, { x: number; y: number }>();
    let mode: Mode = "idle";
    let hadMultiTouch = false;
    let pinchUndershot = false;
    let panId: number | null = null;
    let startX = 0;
    let startY = 0;
    let lastX = 0;
    let lastY = 0;
    let startTime = 0;
    let lastTime = 0;
    let moved = false;
    let startedOnBackdrop = false;
    let dismissOriginY = 0;
    let dismissVelY = 0;
    let pinchPair: [number, number] | null = null;
    let lastPinchDist = 1;
    let lastPinchMidX = 0;
    let lastPinchMidY = 0;
    let lastTap: { time: number; x: number; y: number } | null = null;
    let gestureBaseScale: number | null = null;

    const resetSequence = () => {
      mode = "idle";
      hadMultiTouch = false;
      pinchUndershot = false;
      panId = null;
      pinchPair = null;
      moved = false;
      dismissVelY = 0;
    };

    const seedPinchFromPair = (idA: number, idB: number) => {
      const a = contacts.get(idA);
      const b = contacts.get(idB);
      if (!a || !b) return;
      pinchPair = [idA, idB];
      lastPinchDist = Math.max(1, dist2(a, b));
      lastPinchMidX = (a.x + b.x) / 2;
      lastPinchMidY = (a.y + b.y) / 2;
      mode = "pinch";
      hadMultiTouch = true;
      moved = true;
      lastTap = null;
      // Preserve visual continuity if adding a 2nd finger mid-dismiss.
      if (viewRef.current.dismissY !== 0) {
        const v = viewRef.current;
        commitView({ scale: v.scale, x: v.x, y: v.y + v.dismissY, dismissY: 0 });
      }
    };

    const seedSingle = (id: number, pt: { x: number; y: number }, fromMultiTouch: boolean) => {
      panId = id;
      startX = pt.x;
      startY = pt.y;
      lastX = pt.x;
      lastY = pt.y;
      startTime = Date.now();
      lastTime = startTime;
      dismissOriginY = pt.y;
      dismissVelY = 0;
      if (fromMultiTouch) {
        mode = viewRef.current.scale > FIT_EPS ? "pan" : "idle";
        moved = true;
      } else {
        mode = "pending";
        moved = false;
      }
    };

    const onTouchStart = (e: globalThis.TouchEvent) => {
      measureGeometry();
      for (let i = 0; i < e.changedTouches.length; i++) {
        const t = e.changedTouches[i];
        const target = t.target instanceof Node ? t.target : null;
        if (target && !stage.contains(target)) continue;
        contacts.set(t.identifier, { x: t.clientX, y: t.clientY });
      }
      activeTouchCountRef.current = contacts.size;
      if (contacts.size === 0) return;

      if (contacts.size >= 2) {
        if (!pinchPair || !contacts.has(pinchPair[0]) || !contacts.has(pinchPair[1])) {
          const ids = [...contacts.keys()];
          seedPinchFromPair(ids[0], ids[1]);
        }
        return;
      }

      const [onlyId, onlyPt] = [...contacts.entries()][0];
      const firstTarget = e.changedTouches[0]?.target ?? null;
      startedOnBackdrop = firstTarget === stage;
      seedSingle(onlyId, onlyPt, hadMultiTouch);
    };

    const onTouchMove = (e: globalThis.TouchEvent) => {
      if (contacts.size === 0) return;
      if (e.cancelable) e.preventDefault();

      for (let i = 0; i < e.touches.length; i++) {
        const t = e.touches[i];
        if (contacts.has(t.identifier)) {
          contacts.set(t.identifier, { x: t.clientX, y: t.clientY });
        }
      }

      if (mode === "pinch" && pinchPair) {
        const a = contacts.get(pinchPair[0]);
        const b = contacts.get(pinchPair[1]);
        if (!a || !b) return;
        const dist = Math.max(1, dist2(a, b));
        const midX = (a.x + b.x) / 2;
        const midY = (a.y + b.y) / 2;
        const v = viewRef.current;
        const rawScale = v.scale * (dist / lastPinchDist);
        if (rawScale < 1) pinchUndershot = true;
        const nextScale = clamp(rawScale, MIN_SCALE, MAX_SCALE);
        const rect = stage.getBoundingClientRect();
        const cx = rect.left + rect.width / 2;
        const cy = rect.top + rect.height / 2;
        const ratio = nextScale / v.scale;
        const rawX = midX - cx - (lastPinchMidX - cx - v.x) * ratio;
        const rawY = midY - cy - (lastPinchMidY - cy - v.y) * ratio;
        // Always advance incremental pinch baseline so hitting min/max scale
        // never accumulates dead reversal travel.
        lastPinchDist = dist;
        lastPinchMidX = midX;
        lastPinchMidY = midY;
        const clamped = nextScale > FIT_EPS ? clampOffset(rawX, rawY, nextScale) : { x: 0, y: 0 };
        commitView({ scale: nextScale, x: clamped.x, y: clamped.y, dismissY: 0 });
        return;
      }

      if (panId === null) return;
      const pt = contacts.get(panId);
      if (!pt) return;
      const now = Date.now();
      const totalDx = pt.x - startX;
      const totalDy = pt.y - startY;
      const dx = pt.x - lastX;
      const dy = pt.y - lastY;
      const dt = Math.max(1, now - lastTime);
      lastX = pt.x;
      lastY = pt.y;
      lastTime = now;

      if (!moved && Math.hypot(totalDx, totalDy) > TAP_SLOP_PX) {
        moved = true;
      }

      if (mode === "pending") {
        if (viewRef.current.scale > FIT_EPS) {
          if (moved) {
            mode = "pan";
            const v = viewRef.current;
            const clamped = clampOffset(v.x + totalDx, v.y + totalDy, v.scale);
            commitView({ ...v, x: clamped.x, y: clamped.y, dismissY: 0 });
          }
          return;
        }
        // At 100%, allow small initial sideways/upward wiggle without killing
        // dismissal; lock into dismiss once downward displacement dominates.
        if (totalDy >= DISMISS_LOCK_PX && totalDy >= Math.abs(totalDx) * 0.85) {
          mode = "dismiss";
          dismissOriginY = startY;
          dismissVelY = dy / dt;
          commitView({ ...viewRef.current, dismissY: Math.max(0, pt.y - dismissOriginY) });
        }
        return;
      }

      if (mode === "pan") {
        const v = viewRef.current;
        const clamped = clampOffset(v.x + dx, v.y + dy, v.scale);
        commitView({ ...v, x: clamped.x, y: clamped.y, dismissY: 0 });
        return;
      }

      if (mode === "dismiss") {
        dismissVelY = dy / dt;
        commitView({ ...viewRef.current, dismissY: Math.max(0, pt.y - dismissOriginY) });
      }
    };

    const onTouchEnd = (e: globalThis.TouchEvent) => {
      let removedAny = false;
      for (let i = 0; i < e.changedTouches.length; i++) {
        const id = e.changedTouches[i].identifier;
        if (contacts.delete(id)) removedAny = true;
      }
      activeTouchCountRef.current = contacts.size;
      if (!removedAny) return;
      lastTouchEndAtRef.current = Date.now();

      if (contacts.size >= 2) {
        if (!pinchPair || !contacts.has(pinchPair[0]) || !contacts.has(pinchPair[1])) {
          const ids = [...contacts.keys()];
          seedPinchFromPair(ids[0], ids[1]);
        }
        return;
      }

      if (contacts.size === 1) {
        pinchPair = null;
        const [remId, remPt] = [...contacts.entries()][0];
        // Rebase onto remaining finger without losing multi-touch history.
        seedSingle(remId, remPt, hadMultiTouch);
        return;
      }

      // All fingers lifted.
      const prevMode = mode;
      const wasMulti = hadMultiTouch;
      const undershot = pinchUndershot;
      const wasMoved = moved;
      const wasBackdrop = startedOnBackdrop;
      const endVelY = dismissVelY;
      const endLastTime = lastTime;
      const endStartTime = startTime;
      const endTouch = e.changedTouches[0];
      resetSequence();

      if (undershot && viewRef.current.scale < 1) {
        resetView(true);
        return;
      }

      if (prevMode === "dismiss") {
        const stageH = metricsRef.current.stageH || stage.clientHeight || 600;
        const threshold = clamp(stageH * 0.15, 70, 120);
        const curDismiss = viewRef.current.dismissY;
        const recentFlick = Date.now() - endLastTime < 80 && endVelY > DISMISS_FLICK_VEL;
        if (curDismiss >= threshold || (curDismiss >= DISMISS_FLICK_MIN_PX && recentFlick)) {
          onClose();
          return;
        }
        commitView({ ...viewRef.current, dismissY: 0 }, { immediate: true, animate: true });
        return;
      }

      if (wasMulti || wasMoved) {
        lastTap = null;
        if (viewRef.current.dismissY !== 0) {
          commitView({ ...viewRef.current, dismissY: 0 }, { immediate: true, animate: true });
        }
        return;
      }

      const now = Date.now();
      if (endTouch && now - endStartTime < 280) {
        if (wasBackdrop && viewRef.current.scale <= FIT_EPS) {
          lastTap = null;
          onClose();
          return;
        }
        if (
          lastTap &&
          now - lastTap.time < 300 &&
          Math.hypot(endTouch.clientX - lastTap.x, endTouch.clientY - lastTap.y) < 36
        ) {
          lastTap = null;
          if (viewRef.current.scale > FIT_EPS) resetView(true);
          else zoomAtPoint(2.5, endTouch.clientX, endTouch.clientY, true);
        } else {
          lastTap = { time: now, x: endTouch.clientX, y: endTouch.clientY };
        }
      }
    };

    const onTouchCancel = (e: globalThis.TouchEvent) => {
      for (let i = 0; i < e.changedTouches.length; i++) {
        contacts.delete(e.changedTouches[i].identifier);
      }
      if (e.touches.length === 0) contacts.clear();
      activeTouchCountRef.current = contacts.size;
      const undershot = pinchUndershot;
      if (contacts.size === 0) {
        resetSequence();
        if (undershot && viewRef.current.scale < 1) {
          resetView(true);
        } else if (viewRef.current.dismissY !== 0) {
          commitView({ ...viewRef.current, dismissY: 0 }, { immediate: true, animate: true });
        }
      }
    };

    // Safari desktop trackpad pinch (only when touchscreen pinch does not own it).
    const onGestureStart = (e: Event) => {
      if (e.cancelable) e.preventDefault();
      if (activeTouchCountRef.current > 0) return;
      gestureBaseScale = viewRef.current.scale;
    };
    const onGestureChange = (e: Event) => {
      if (e.cancelable) e.preventDefault();
      if (activeTouchCountRef.current > 0 || gestureBaseScale === null) return;
      const ge = e as SafariGestureEvent;
      if (typeof ge.scale === "number" && Number.isFinite(ge.scale)) {
        zoomAtPoint(gestureBaseScale * ge.scale, ge.clientX, ge.clientY, false);
      }
    };
    const onGestureEnd = () => {
      gestureBaseScale = null;
    };

    stage.addEventListener("touchstart", onTouchStart, { passive: true });
    stage.addEventListener("touchmove", onTouchMove, { passive: false });
    stage.addEventListener("touchend", onTouchEnd, { passive: true });
    stage.addEventListener("touchcancel", onTouchCancel, { passive: true });
    stage.addEventListener("gesturestart", onGestureStart, { passive: false });
    stage.addEventListener("gesturechange", onGestureChange, { passive: false });
    stage.addEventListener("gestureend", onGestureEnd);
    return () => {
      stage.removeEventListener("touchstart", onTouchStart);
      stage.removeEventListener("touchmove", onTouchMove);
      stage.removeEventListener("touchend", onTouchEnd);
      stage.removeEventListener("touchcancel", onTouchCancel);
      stage.removeEventListener("gesturestart", onGestureStart);
      stage.removeEventListener("gesturechange", onGestureChange);
      stage.removeEventListener("gestureend", onGestureEnd);
    };
  }, [clampOffset, commitView, measureGeometry, onClose, resetView, zoomAtPoint]);

  const title = item.kind === "image" ? item.alt : item.title;
  const hasOriginal =
    item.kind === "image" && Boolean(item.originalSrc && item.originalSrc !== item.src);
  const activeSrc =
    item.kind === "image" ? (showOriginal && item.originalSrc ? item.originalSrc : item.src) : "";
  const rawHref = item.kind === "image" ? (item.originalSrc ?? item.src) : undefined;

  return createPortal(
    <div
      ref={dialogRef}
      tabIndex={-1}
      className="media-lightbox"
      role="dialog"
      aria-modal="true"
      aria-label={title || "Media preview"}
    >
      <div className="media-lightbox-bar">
        <span className="media-lightbox-title clip" title={title}>
          {title || "Preview"}
        </span>
        <button
          type="button"
          className="media-lb-close"
          aria-label="Close preview"
          title="Close"
          onClick={onClose}
        >
          <Icon name="close" />
        </button>
      </div>
      <div
        ref={stageRef}
        className={`media-lightbox-stage${isZoomed ? " zoomed" : ""}${dragging ? " dragging" : ""}`}
        onClick={onStageClick}
        onWheel={onWheel}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerCancel}
        onLostPointerCapture={onPointerCancel}
      >
        <div ref={contentRef} className="media-lightbox-content">
          {item.kind === "image" ? (
            <img
              ref={(el) => {
                mediaRef.current = el;
              }}
              src={activeSrc}
              alt={item.alt}
              style={imgBoxStyle}
              draggable={false}
              onLoad={() => {
                if (showOriginal) setOriginalLoaded(true);
                measureGeometry();
                const v = viewRef.current;
                const clamped = clampOffset(v.x, v.y, v.scale);
                if (clamped.x !== v.x || clamped.y !== v.y) {
                  commitView(
                    { ...v, x: clamped.x, y: clamped.y },
                    { immediate: true, animate: false },
                  );
                }
              }}
              onError={() => {
                if (!showOriginal && item.originalSrc && item.originalSrc !== item.src) {
                  setShowOriginal(true);
                }
              }}
              onDoubleClick={onMediaDoubleClick}
            />
          ) : (
            <div
              ref={(el) => {
                mediaRef.current = el;
              }}
              className="media-lightbox-svg"
              style={svgBoxStyle}
              onDoubleClick={onMediaDoubleClick}
              dangerouslySetInnerHTML={svgMarkup ?? undefined}
            />
          )}
        </div>
      </div>
      <div className="media-lightbox-dock-wrap">
        <div className="media-lightbox-dock" role="toolbar" aria-label="Preview controls">
          <div className="media-lb-zoom">
            <button
              type="button"
              className="media-lb-icon-btn"
              aria-label="Zoom out"
              title="Zoom out"
              onClick={() => zoomBy(0.8)}
            >
              <Icon name="minus" />
            </button>
            <button
              type="button"
              className="media-lb-pct"
              aria-label="Reset zoom"
              title="Reset zoom"
              onClick={() => resetView(true)}
            >
              {displayPct}%
            </button>
            <button
              type="button"
              className="media-lb-icon-btn"
              aria-label="Zoom in"
              title="Zoom in"
              onClick={() => zoomBy(1.25)}
            >
              <Icon name="plus" />
            </button>
          </div>
          {(hasOriginal || rawHref) && <span className="media-lb-sep" aria-hidden="true" />}
          {hasOriginal && (
            <button
              type="button"
              className={`media-lb-pill${showOriginal ? " active" : ""}`}
              disabled={showOriginal}
              onClick={() => setShowOriginal(true)}
            >
              {showOriginal ? (
                originalLoaded ? (
                  "Original"
                ) : (
                  "Loading…"
                )
              ) : item.kind === "image" && item.size ? (
                <>
                  Original<span className="media-lb-size"> · {formatSize(item.size)}</span>
                </>
              ) : (
                "Original"
              )}
            </button>
          )}
          {rawHref && (
            <a
              className="media-lb-link"
              href={rawHref}
              target="_blank"
              rel="noopener noreferrer"
              title="Open raw"
            >
              <Icon name="external" />
              <span>Raw</span>
            </a>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
