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

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

function touchDistance(
  t1: { clientX: number; clientY: number },
  t2: { clientX: number; clientY: number },
): number {
  return Math.hypot(t1.clientX - t2.clientX, t1.clientY - t2.clientY);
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
// pinch-zoom, double-tap zoom, wheel zoom, drag pan, swipe-down to close on
// mobile, and on-demand "Original" image loading.
export function MediaLightbox({ item, onClose }: { item: LightboxItem; onClose: () => void }) {
  const [scale, setScale] = useState(1);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const [dismissY, setDismissY] = useState(0);
  const [showOriginal, setShowOriginal] = useState(false);
  const [originalLoaded, setOriginalLoaded] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [viewport, setViewport] = useState(viewportBox);

  const stageRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const update = () => setViewport(viewportBox());
    window.addEventListener("resize", update);
    window.visualViewport?.addEventListener("resize", update);
    return () => {
      window.removeEventListener("resize", update);
      window.visualViewport?.removeEventListener("resize", update);
    };
  }, []);

  const preparedSvg = useMemo(
    () => (item.kind === "svg" ? prepareLightboxSvg(item.svg) : null),
    [item],
  );
  const svgBoxStyle = useMemo(() => {
    const vb = preparedSvg?.viewBox;
    if (!vb) return undefined;
    const availW = Math.max(200, viewport.width - 72);
    const availH = Math.max(160, viewport.height - 144);
    const fit = Math.min(availW / vb.width, availH / vb.height, 2.5);
    return {
      width: Math.max(120, Math.round(vb.width * fit)),
      height: Math.max(80, Math.round(vb.height * fit)),
    };
  }, [preparedSvg, viewport]);

  const scaleRef = useRef(1);
  const offsetRef = useRef({ x: 0, y: 0 });
  scaleRef.current = scale;
  offsetRef.current = offset;

  const dragRef = useRef<{
    startX: number;
    startY: number;
    ox: number;
    oy: number;
    moved: boolean;
  } | null>(null);
  const justDraggedRef = useRef(false);
  const pinchRef = useRef<{
    startDist: number;
    startScale: number;
    startMidX: number;
    startMidY: number;
    startOx: number;
    startOy: number;
  } | null>(null);
  const touchPanRef = useRef<{
    id: number;
    startX: number;
    startY: number;
    startTime: number;
    ox: number;
    oy: number;
    moved: boolean;
  } | null>(null);
  const lastTapRef = useRef<{ time: number; x: number; y: number } | null>(null);
  const dismissYRef = useRef(0);
  dismissYRef.current = dismissY;

  const clampOffset = useCallback((x: number, y: number, nextScale: number) => {
    if (nextScale <= 1.01) return { x: 0, y: 0 };
    const stage = stageRef.current;
    const content = contentRef.current;
    if (!stage || !content) return { x, y };
    const stageW = stage.clientWidth;
    const stageH = stage.clientHeight;
    const baseW = content.offsetWidth;
    const baseH = content.offsetHeight;
    if (!stageW || !stageH || !baseW || !baseH) return { x, y };
    const maxX = Math.max(0, (baseW * nextScale - stageW) / 2 + 24);
    const maxY = Math.max(0, (baseH * nextScale - stageH) / 2 + 24);
    return { x: clamp(x, -maxX, maxX), y: clamp(y, -maxY, maxY) };
  }, []);

  const resetView = useCallback(() => {
    setScale(1);
    setOffset({ x: 0, y: 0 });
    setDismissY(0);
  }, []);

  const zoomAtPoint = useCallback(
    (nextScaleRaw: number, clientX?: number, clientY?: number) => {
      const prevScale = scaleRef.current;
      const nextScale = clamp(Number(nextScaleRaw.toFixed(2)), MIN_SCALE, MAX_SCALE);
      if (nextScale <= 1.01) {
        setScale(nextScale);
        setOffset({ x: 0, y: 0 });
        return;
      }
      const stage = stageRef.current;
      let nextX = offsetRef.current.x;
      let nextY = offsetRef.current.y;
      if (stage && clientX !== undefined && clientY !== undefined && prevScale > 0) {
        const rect = stage.getBoundingClientRect();
        const cx = rect.left + rect.width / 2;
        const cy = rect.top + rect.height / 2;
        const ratio = nextScale / prevScale;
        nextX = (clientX - cx) * (1 - ratio) + nextX * ratio;
        nextY = (clientY - cy) * (1 - ratio) + nextY * ratio;
      } else if (prevScale > 0) {
        const ratio = nextScale / prevScale;
        nextX *= ratio;
        nextY *= ratio;
      }
      setScale(nextScale);
      setOffset(clampOffset(nextX, nextY, nextScale));
    },
    [clampOffset],
  );

  const zoomBy = useCallback(
    (factor: number, clientX?: number, clientY?: number) => {
      zoomAtPoint(scaleRef.current * factor, clientX, clientY);
    },
    [zoomAtPoint],
  );

  const dialogRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dialogRef.current?.focus({ preventScroll: true });
    return () => {
      if (previous?.isConnected) previous.focus({ preventScroll: true });
    };
  }, []);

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
        resetView();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose, zoomBy, resetView]);

  const onWheel = (e: WheelEvent<HTMLDivElement>) => {
    const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
    zoomBy(factor, e.clientX, e.clientY);
  };

  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.pointerType === "touch") return;
    if (e.button !== 0 || scaleRef.current <= 1.01) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    setDragging(true);
    dragRef.current = {
      startX: e.clientX,
      startY: e.clientY,
      ox: offsetRef.current.x,
      oy: offsetRef.current.y,
      moved: false,
    };
  };

  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    if (!d) return;
    const dx = e.clientX - d.startX;
    const dy = e.clientY - d.startY;
    if (Math.hypot(dx, dy) > 4) d.moved = true;
    setOffset(clampOffset(d.ox + dx, d.oy + dy, scaleRef.current));
  };

  const onPointerUp = () => {
    if (dragRef.current) {
      justDraggedRef.current = dragRef.current.moved;
      dragRef.current = null;
      setDragging(false);
    }
  };

  // Native non-passive touch listeners so iOS Safari never steals pan/pinch
  // gestures, supports focal-point pinch+pan, seamless 2->1 finger handoff,
  // drag-safe double-tap, and live swipe-down dismiss feedback.
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;

    const startPinch = (t1: Touch, t2: Touch) => {
      touchPanRef.current = null;
      setDismissY(0);
      pinchRef.current = {
        startDist: Math.max(1, touchDistance(t1, t2)),
        startScale: scaleRef.current,
        startMidX: (t1.clientX + t2.clientX) / 2,
        startMidY: (t1.clientY + t2.clientY) / 2,
        startOx: offsetRef.current.x,
        startOy: offsetRef.current.y,
      };
    };

    const startSingleTouch = (t: Touch) => {
      touchPanRef.current = {
        id: t.identifier,
        startX: t.clientX,
        startY: t.clientY,
        startTime: Date.now(),
        ox: offsetRef.current.x,
        oy: offsetRef.current.y,
        moved: false,
      };
    };

    const onTouchStart = (e: globalThis.TouchEvent) => {
      if (e.touches.length === 2) {
        lastTapRef.current = null;
        startPinch(e.touches[0], e.touches[1]);
        return;
      }
      if (e.touches.length === 1) {
        pinchRef.current = null;
        startSingleTouch(e.touches[0]);
      }
    };

    const onTouchMove = (e: globalThis.TouchEvent) => {
      if (e.cancelable) e.preventDefault();
      if (e.touches.length === 2) {
        if (!pinchRef.current) {
          startPinch(e.touches[0], e.touches[1]);
          return;
        }
        const p = pinchRef.current;
        const dist = touchDistance(e.touches[0], e.touches[1]);
        const midX = (e.touches[0].clientX + e.touches[1].clientX) / 2;
        const midY = (e.touches[0].clientY + e.touches[1].clientY) / 2;
        const nextScale = clamp(p.startScale * (dist / p.startDist), MIN_SCALE, MAX_SCALE);
        const rect = stage.getBoundingClientRect();
        const cx = rect.left + rect.width / 2;
        const cy = rect.top + rect.height / 2;
        const ratio = nextScale / p.startScale;
        const rawX = midX - cx - (p.startMidX - cx - p.startOx) * ratio;
        const rawY = midY - cy - (p.startMidY - cy - p.startOy) * ratio;
        setScale(nextScale);
        setOffset(clampOffset(rawX, rawY, nextScale));
        return;
      }
      if (e.touches.length === 1) {
        const t = e.touches[0];
        if (!touchPanRef.current || touchPanRef.current.id !== t.identifier) {
          startSingleTouch(t);
          return;
        }
        const pan = touchPanRef.current;
        const dx = t.clientX - pan.startX;
        const dy = t.clientY - pan.startY;
        if (Math.hypot(dx, dy) > 6) pan.moved = true;
        if (scaleRef.current > 1.01) {
          setOffset(clampOffset(pan.ox + dx, pan.oy + dy, scaleRef.current));
        } else if (dy > 0 && dy > Math.abs(dx) * 1.1) {
          setDismissY(dy);
        } else if (dismissYRef.current !== 0) {
          setDismissY(0);
        }
      }
    };

    const onTouchEnd = (e: globalThis.TouchEvent) => {
      if (e.touches.length === 2) {
        startPinch(e.touches[0], e.touches[1]);
        return;
      }
      if (e.touches.length === 1) {
        // Seamless pinch -> 1-finger pan handoff when lifting one finger first.
        pinchRef.current = null;
        startSingleTouch(e.touches[0]);
        return;
      }
      const hadPinch = pinchRef.current !== null;
      pinchRef.current = null;
      const pan = touchPanRef.current;
      touchPanRef.current = null;

      if (scaleRef.current < 1) {
        resetView();
        return;
      }

      if (!hadPinch && pan) {
        const last = e.changedTouches[0];
        if (pan.moved) {
          justDraggedRef.current = true;
          lastTapRef.current = null;
          if (scaleRef.current <= 1.01 && last) {
            const dy = last.clientY - pan.startY;
            const dx = Math.abs(last.clientX - pan.startX);
            if (dy > 90 && dy > dx * 1.3) {
              setDismissY(0);
              onClose();
              return;
            }
          }
          setDismissY(0);
          return;
        }
        setDismissY(0);
        const now = Date.now();
        if (last && now - pan.startTime < 280) {
          const prev = lastTapRef.current;
          if (
            prev &&
            now - prev.time < 300 &&
            Math.hypot(last.clientX - prev.x, last.clientY - prev.y) < 36
          ) {
            lastTapRef.current = null;
            if (scaleRef.current > 1.05) resetView();
            else zoomAtPoint(2.5, last.clientX, last.clientY);
          } else {
            lastTapRef.current = { time: now, x: last.clientX, y: last.clientY };
          }
        }
      } else {
        setDismissY(0);
      }
    };

    const onTouchCancel = () => {
      pinchRef.current = null;
      touchPanRef.current = null;
      setDismissY(0);
    };

    const blockSafariGesture = (e: Event) => {
      if (e.cancelable) e.preventDefault();
    };

    stage.addEventListener("touchstart", onTouchStart, { passive: true });
    stage.addEventListener("touchmove", onTouchMove, { passive: false });
    stage.addEventListener("touchend", onTouchEnd, { passive: true });
    stage.addEventListener("touchcancel", onTouchCancel, { passive: true });
    stage.addEventListener("gesturestart", blockSafariGesture, { passive: false });
    stage.addEventListener("gesturechange", blockSafariGesture, { passive: false });
    return () => {
      stage.removeEventListener("touchstart", onTouchStart);
      stage.removeEventListener("touchmove", onTouchMove);
      stage.removeEventListener("touchend", onTouchEnd);
      stage.removeEventListener("touchcancel", onTouchCancel);
      stage.removeEventListener("gesturestart", blockSafariGesture);
      stage.removeEventListener("gesturechange", blockSafariGesture);
    };
  }, [clampOffset, onClose, resetView, zoomAtPoint]);

  const onStageClick = (e: MouseEvent<HTMLDivElement>) => {
    if (justDraggedRef.current) {
      justDraggedRef.current = false;
      return;
    }
    if (e.target === e.currentTarget) onClose();
  };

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
        className={`media-lightbox-stage${scale > 1.01 ? " zoomed" : ""}${dragging ? " dragging" : ""}`}
        onClick={onStageClick}
        onWheel={onWheel}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
      >
        <div
          ref={contentRef}
          className="media-lightbox-content"
          style={{
            transform: `translate3d(${offset.x}px, ${offset.y + dismissY}px, 0) scale(${scale})`,
            opacity: dismissY > 0 ? Math.max(0.45, 1 - dismissY / 260) : 1,
          }}
        >
          {item.kind === "image" ? (
            <img
              src={activeSrc}
              alt={item.alt}
              draggable={false}
              onLoad={() => {
                if (showOriginal) setOriginalLoaded(true);
              }}
              onError={() => {
                if (!showOriginal && item.originalSrc && item.originalSrc !== item.src) {
                  setShowOriginal(true);
                }
              }}
              onDoubleClick={(e) => {
                if (scale > 1.05) resetView();
                else zoomAtPoint(2.5, e.clientX, e.clientY);
              }}
            />
          ) : (
            <div
              className="media-lightbox-svg"
              style={svgBoxStyle}
              onDoubleClick={(e) => {
                if (scale > 1.05) resetView();
                else zoomAtPoint(2.5, e.clientX, e.clientY);
              }}
              dangerouslySetInnerHTML={{ __html: preparedSvg?.svg ?? item.svg }}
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
              onClick={resetView}
            >
              {Math.round(scale * 100)}%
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
