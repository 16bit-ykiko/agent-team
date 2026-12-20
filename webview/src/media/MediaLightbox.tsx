import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type PointerEvent,
  type TouchEvent,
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
  const [showOriginal, setShowOriginal] = useState(false);
  const [originalLoaded, setOriginalLoaded] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [viewport, setViewport] = useState(viewportBox);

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
  const pinchRef = useRef<{ startDist: number; startScale: number } | null>(null);
  const touchPanRef = useRef<{
    startX: number;
    startY: number;
    ox: number;
    oy: number;
    moved: boolean;
  } | null>(null);
  const lastTapRef = useRef(0);

  const resetView = useCallback(() => {
    setScale(1);
    setOffset({ x: 0, y: 0 });
  }, []);

  const zoomBy = useCallback((factor: number) => {
    setScale((prev) => {
      const next = clamp(Number((prev * factor).toFixed(2)), MIN_SCALE, MAX_SCALE);
      if (next <= 1) setOffset({ x: 0, y: 0 });
      return next;
    });
  }, []);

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
    zoomBy(factor);
  };

  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.pointerType === "touch") return;
    if (e.button !== 0 || scaleRef.current <= 1) return;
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
    setOffset({ x: d.ox + dx, y: d.oy + dy });
  };

  const onPointerUp = () => {
    if (dragRef.current) {
      justDraggedRef.current = dragRef.current.moved;
      dragRef.current = null;
      setDragging(false);
    }
  };

  const onTouchStart = (e: TouchEvent<HTMLDivElement>) => {
    if (e.touches.length === 2) {
      touchPanRef.current = null;
      pinchRef.current = {
        startDist: touchDistance(e.touches[0], e.touches[1]),
        startScale: scaleRef.current,
      };
      return;
    }
    if (e.touches.length === 1) {
      const now = Date.now();
      if (now - lastTapRef.current < 280) {
        lastTapRef.current = 0;
        if (scaleRef.current > 1.05) resetView();
        else setScale(2.5);
        return;
      }
      lastTapRef.current = now;
      const t = e.touches[0];
      touchPanRef.current = {
        startX: t.clientX,
        startY: t.clientY,
        ox: offsetRef.current.x,
        oy: offsetRef.current.y,
        moved: false,
      };
    }
  };

  const onTouchMove = (e: TouchEvent<HTMLDivElement>) => {
    if (e.touches.length === 2 && pinchRef.current) {
      const dist = touchDistance(e.touches[0], e.touches[1]);
      if (pinchRef.current.startDist > 0) {
        const next = clamp(
          pinchRef.current.startScale * (dist / pinchRef.current.startDist),
          MIN_SCALE,
          MAX_SCALE,
        );
        setScale(next);
        if (next <= 1) setOffset({ x: 0, y: 0 });
      }
      return;
    }
    if (e.touches.length === 1 && touchPanRef.current) {
      const t = e.touches[0];
      const dx = t.clientX - touchPanRef.current.startX;
      const dy = t.clientY - touchPanRef.current.startY;
      if (Math.hypot(dx, dy) > 6) touchPanRef.current.moved = true;
      if (scaleRef.current > 1.02) {
        setOffset({ x: touchPanRef.current.ox + dx, y: touchPanRef.current.oy + dy });
      }
    }
  };

  const onTouchEnd = (e: TouchEvent<HTMLDivElement>) => {
    if (e.touches.length < 2) pinchRef.current = null;
    if (e.touches.length === 0 && touchPanRef.current) {
      const pan = touchPanRef.current;
      touchPanRef.current = null;
      const last = e.changedTouches[0];
      if (scaleRef.current <= 1.02 && last) {
        const dy = last.clientY - pan.startY;
        const dx = Math.abs(last.clientX - pan.startX);
        if (dy > 90 && dy > dx * 1.5) onClose();
      }
    }
  };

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
        className={`media-lightbox-stage${scale > 1 ? " zoomed" : ""}${dragging ? " dragging" : ""}`}
        onClick={onStageClick}
        onWheel={onWheel}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onTouchStart={onTouchStart}
        onTouchMove={onTouchMove}
        onTouchEnd={onTouchEnd}
      >
        <div
          className="media-lightbox-content"
          style={{
            transform: `translate3d(${offset.x}px, ${offset.y}px, 0) scale(${scale})`,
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
              onDoubleClick={() => {
                if (scale > 1.05) resetView();
                else setScale(2.5);
              }}
            />
          ) : (
            <div
              className="media-lightbox-svg"
              style={svgBoxStyle}
              onDoubleClick={() => {
                if (scale > 1.05) resetView();
                else setScale(2.5);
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
