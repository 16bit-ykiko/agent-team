import {
  useCallback,
  useEffect,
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

// Full-screen interactive viewer for images and rendered Mermaid diagrams:
// pinch-zoom, double-tap zoom, wheel zoom, drag pan, swipe-down to close on
// mobile, and on-demand "Original" image loading.
export function MediaLightbox({ item, onClose }: { item: LightboxItem; onClose: () => void }) {
  const [scale, setScale] = useState(1);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const [showOriginal, setShowOriginal] = useState(false);
  const [originalLoaded, setOriginalLoaded] = useState(false);
  const [dragging, setDragging] = useState(false);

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

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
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
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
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
      className="media-lightbox"
      role="dialog"
      aria-modal="true"
      aria-label={title || "Media preview"}
    >
      <div className="media-lightbox-bar">
        <span className="media-lightbox-title clip" title={title}>
          {title || "Preview"}
        </span>
        <div className="media-lightbox-actions">
          <button
            type="button"
            className="media-lb-btn"
            aria-label="Zoom out"
            onClick={() => zoomBy(0.8)}
          >
            −
          </button>
          <button
            type="button"
            className="media-lb-btn media-lb-pct"
            aria-label="Reset zoom"
            onClick={resetView}
          >
            {Math.round(scale * 100)}%
          </button>
          <button
            type="button"
            className="media-lb-btn"
            aria-label="Zoom in"
            onClick={() => zoomBy(1.25)}
          >
            +
          </button>
          {hasOriginal && (
            <button
              type="button"
              className={`media-lb-btn${showOriginal ? " active" : ""}`}
              disabled={showOriginal}
              onClick={() => setShowOriginal(true)}
            >
              {showOriginal
                ? originalLoaded
                  ? "Original"
                  : "Loading…"
                : item.kind === "image" && item.size
                  ? `Original · ${formatSize(item.size)}`
                  : "Original"}
            </button>
          )}
          {rawHref && (
            <a className="media-lb-btn" href={rawHref} target="_blank" rel="noopener noreferrer">
              Raw
            </a>
          )}
          <button
            type="button"
            className="media-lb-btn media-lb-close"
            aria-label="Close preview"
            onClick={onClose}
          >
            <Icon name="close" />
          </button>
        </div>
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
              onDoubleClick={() => {
                if (scale > 1.05) resetView();
                else setScale(2.5);
              }}
            />
          ) : (
            <div
              className="media-lightbox-svg"
              onDoubleClick={() => {
                if (scale > 1.05) resetView();
                else setScale(2.5);
              }}
              dangerouslySetInnerHTML={{ __html: item.svg }}
            />
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
