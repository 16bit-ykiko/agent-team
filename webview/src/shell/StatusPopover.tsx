import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { Icon } from "../panels/Icon";

const PHONE = "(max-width: 768px), (max-height: 500px)";

export type StatusPopoverTab = "status" | "previews";
export type StatusPopoverPlacement = "sidebar" | "header";

export interface StatusPopoverProps {
  open: boolean;
  tab: StatusPopoverTab;
  onTabChange: (tab: StatusPopoverTab) => void;
  hasPreviewsTab: boolean;
  previewCount?: number;
  anchor: HTMLElement | null;
  placement: StatusPopoverPlacement;
  onClose: () => void;
  onRefreshPreviews?: () => void;
  statusContent: ReactNode;
  previewsContent?: ReactNode;
}

export function StatusPopover({
  open,
  tab,
  onTabChange,
  hasPreviewsTab,
  previewCount = 0,
  anchor,
  placement,
  onClose,
  onRefreshPreviews,
  statusContent,
  previewsContent,
}: StatusPopoverProps) {
  const effectiveTab: StatusPopoverTab = hasPreviewsTab ? tab : "status";
  const popRef = useRef<HTMLDivElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const [pos, setPos] = useState<CSSProperties | undefined>(undefined);

  useEffect(() => {
    if (!open) return;
    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const frame = requestAnimationFrame(() => {
      popRef.current?.focus({ preventScroll: true });
    });
    return () => {
      cancelAnimationFrame(frame);
      const restoreTarget =
        anchor && anchor.isConnected
          ? anchor
          : previousFocusRef.current?.isConnected
            ? previousFocusRef.current
            : null;
      restoreTarget?.focus({ preventScroll: true });
    };
  }, [open, anchor]);

  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      if (window.matchMedia?.(PHONE).matches) {
        setPos(undefined);
        return;
      }
      const margin = 12;
      const width = Math.min(304, window.innerWidth - margin * 2);
      const maxH = Math.max(
        180,
        Math.min(effectiveTab === "previews" ? 420 : 500, window.innerHeight - margin * 2),
      );
      const el = anchor;
      if (!el || !el.isConnected) {
        setPos({ left: margin, bottom: margin, maxHeight: maxH });
        return;
      }
      const rect = el.getBoundingClientRect();
      const style: CSSProperties = { maxHeight: maxH };

      if (placement === "header") {
        const gap = 6;
        const right = Math.max(margin, window.innerWidth - rect.right);
        style.right = Math.min(right, Math.max(margin, window.innerWidth - width - margin));
        const below = window.innerHeight - rect.bottom - margin - gap;
        const above = rect.top - margin - gap;
        if (below >= 220 || below >= above) {
          style.top = Math.max(margin, rect.bottom + gap);
          style.maxHeight = Math.max(180, Math.min(maxH, below));
        } else {
          style.bottom = Math.max(margin, window.innerHeight - rect.top + gap);
          style.maxHeight = Math.max(180, Math.min(maxH, above));
        }
      } else {
        const gap = 8;
        const rightSpace = window.innerWidth - rect.right - gap - margin;
        if (rightSpace >= width) {
          style.left = rect.right + gap;
          style.bottom = Math.max(
            margin,
            Math.min(window.innerHeight - rect.bottom, window.innerHeight - margin - 220),
          );
        } else {
          style.left = Math.max(margin, Math.min(rect.left, window.innerWidth - width - margin));
          const above = rect.top - margin - gap;
          style.bottom = Math.max(margin, window.innerHeight - rect.top + gap);
          style.maxHeight = Math.max(180, Math.min(maxH, above));
        }
      }
      setPos(style);
    };

    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [open, anchor, placement, effectiveTab]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (popRef.current?.contains(target)) return;
      if (anchor?.contains(target)) return;
      if (target instanceof Element && target.closest(".dialog-overlay")) return;
      onClose();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing) return;
      if (e.key === "Escape") {
        if (e.defaultPrevented) return;
        if (document.querySelector(".dialog-overlay")) return;
        e.preventDefault();
        e.stopPropagation();
        onClose();
        return;
      }
      if (e.key === "Tab" && popRef.current) {
        const focusables = [
          ...popRef.current.querySelectorAll<HTMLElement>(
            'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])',
          ),
        ];
        if (focusables.length === 0) {
          e.preventDefault();
          popRef.current.focus();
          return;
        }
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        const active = document.activeElement;
        if (e.shiftKey) {
          if (active === first || active === popRef.current || !popRef.current.contains(active)) {
            e.preventDefault();
            last.focus();
          }
        } else if (active === last || !popRef.current.contains(active)) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open, anchor, onClose]);

  if (!open) return null;

  const isPhone = typeof window !== "undefined" && Boolean(window.matchMedia?.(PHONE).matches);

  return createPortal(
    <div className="status-popover-layer">
      <div className="status-popover-scrim" aria-hidden="true" onClick={onClose} />
      <div
        ref={popRef}
        tabIndex={-1}
        role="dialog"
        aria-modal={isPhone ? "true" : undefined}
        aria-label={effectiveTab === "previews" ? "UI Previews" : "System status"}
        className={`status-popover${effectiveTab === "previews" ? " is-previews" : ""}`}
        style={pos}
      >
        <div className="status-popover-handle" aria-hidden="true" />
        <header className="status-popover-head">
          {hasPreviewsTab ? (
            <div className="status-popover-tabs" role="tablist" aria-label="Status and previews">
              <button
                type="button"
                role="tab"
                aria-selected={effectiveTab === "status"}
                className={`status-popover-tab${effectiveTab === "status" ? " active" : ""}`}
                onClick={() => onTabChange("status")}
              >
                Status
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={effectiveTab === "previews"}
                className={`status-popover-tab${effectiveTab === "previews" ? " active" : ""}`}
                onClick={() => onTabChange("previews")}
              >
                <span>Previews</span>
                {previewCount > 0 && <span className="status-popover-count">{previewCount}</span>}
              </button>
            </div>
          ) : (
            <span className="status-popover-title">Status</span>
          )}
          <div className="status-popover-actions">
            {effectiveTab === "previews" && onRefreshPreviews && (
              <button
                type="button"
                className="status-popover-icon-btn"
                aria-label="Refresh previews"
                title="Refresh"
                onClick={onRefreshPreviews}
              >
                <Icon name="reload" />
              </button>
            )}
            <button
              type="button"
              className="status-popover-icon-btn"
              aria-label="Close"
              title="Close"
              onClick={onClose}
            >
              <Icon name="close" />
            </button>
          </div>
        </header>
        <div className="status-popover-content">
          {effectiveTab === "previews" ? previewsContent : statusContent}
        </div>
      </div>
    </div>,
    document.body,
  );
}
