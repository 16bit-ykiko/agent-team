import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";

const VIEWPORT_MARGIN = 8;
const ANCHOR_GAP = 4;
const FLIP_EXTRA = 12;
const MENU_ITEM_SELECTOR =
  '[role="menuitem"]:not(:disabled), [role="menuitemradio"]:not(:disabled), [role="menuitemcheckbox"]:not(:disabled)';

// Enforce exclusive open state across all AnchoredMenu instances in the app.
const openMenus = new Set<() => void>();

function claimExclusive(closeSelf: () => void) {
  for (const closeOther of [...openMenus]) {
    if (closeOther !== closeSelf) closeOther();
  }
  openMenus.add(closeSelf);
}

export interface AnchoredMenuProps {
  open: boolean;
  anchorRef?: RefObject<HTMLElement | null>;
  anchorEl?: HTMLElement | null;
  onClose: () => void;
  align?: "start" | "end";
  ariaLabel: string;
  className?: string;
  children: ReactNode;
}

export function AnchoredMenu({
  open,
  anchorRef,
  anchorEl,
  onClose,
  align = "end",
  ariaLabel,
  className,
  children,
}: AnchoredMenuProps) {
  const menuRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const [pos, setPos] = useState<CSSProperties | undefined>(undefined);

  const getAnchor = () => anchorEl ?? anchorRef?.current ?? null;

  useEffect(() => {
    if (!open) return;
    const closeSelf = () => onCloseRef.current();
    claimExclusive(closeSelf);
    return () => {
      openMenus.delete(closeSelf);
    };
  }, [open]);

  useLayoutEffect(() => {
    if (!open) {
      setPos(undefined);
      return;
    }

    const place = () => {
      const anchor = getAnchor();
      const menu = menuRef.current;
      if (!anchor || !anchor.isConnected) {
        onCloseRef.current();
        return;
      }
      if (!menu) return;

      const anchorRect = anchor.getBoundingClientRect();
      const menuRect = menu.getBoundingClientRect();
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const menuW = menuRect.width || menu.offsetWidth || 184;
      const menuH = menuRect.height || menu.offsetHeight || 120;

      const spaceBelow = vh - anchorRect.bottom;
      const spaceAbove = anchorRect.top;
      const shouldFlipUp = spaceBelow < menuH + FLIP_EXTRA && spaceAbove > spaceBelow;

      let top: number;
      let maxHeight: number;
      if (shouldFlipUp) {
        maxHeight = Math.max(80, anchorRect.top - ANCHOR_GAP - VIEWPORT_MARGIN);
        const usedH = Math.min(menuH, maxHeight);
        top = Math.max(VIEWPORT_MARGIN, anchorRect.top - usedH - ANCHOR_GAP);
      } else {
        top = Math.max(VIEWPORT_MARGIN, anchorRect.bottom + ANCHOR_GAP);
        maxHeight = Math.max(80, vh - top - VIEWPORT_MARGIN);
      }

      const rawLeft = align === "start" ? anchorRect.left : anchorRect.right - menuW;
      const maxLeft = Math.max(VIEWPORT_MARGIN, vw - menuW - VIEWPORT_MARGIN);
      const left = Math.max(VIEWPORT_MARGIN, Math.min(maxLeft, rawLeft));

      setPos({
        left: Math.round(left),
        top: Math.round(top),
        maxHeight: Math.round(maxHeight),
      });
    };

    place();

    const onScroll = (e: Event) => {
      const target = e.target as Node | null;
      if (target && menuRef.current?.contains(target)) return;
      onCloseRef.current();
    };

    window.addEventListener("resize", place);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", onScroll, true);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- re-measures when anchor element or alignment changes
  }, [open, anchorEl, align]);

  useEffect(() => {
    if (!open) return;

    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (menuRef.current?.contains(target)) return;
      const anchor = getAnchor();
      if (anchor?.contains(target)) return;
      onCloseRef.current();
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onCloseRef.current();
        const anchor = getAnchor();
        if (anchor && anchor.isConnected) {
          anchor.focus({ preventScroll: true });
        }
        return;
      }

      if (e.key !== "ArrowDown" && e.key !== "ArrowUp" && e.key !== "Home" && e.key !== "End") {
        return;
      }
      const menu = menuRef.current;
      if (!menu) return;
      const anchor = getAnchor();
      const active = document.activeElement;
      const inScope = (active && menu.contains(active)) || (anchor !== null && active === anchor);
      if (!inScope) return;

      const items = [...menu.querySelectorAll<HTMLElement>(MENU_ITEM_SELECTOR)];
      if (items.length === 0) return;

      e.preventDefault();
      e.stopPropagation();
      const idx = active ? items.indexOf(active as HTMLElement) : -1;
      if (e.key === "Home") {
        items[0].focus();
      } else if (e.key === "End") {
        items[items.length - 1].focus();
      } else if (e.key === "ArrowDown") {
        items[(idx + 1 + items.length) % items.length].focus();
      } else if (e.key === "ArrowUp") {
        items[idx <= 0 ? items.length - 1 : idx - 1].focus();
      }
    };

    document.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- anchorRef is stable; anchorEl tracked below
  }, [open, anchorEl]);

  if (!open) return null;

  return createPortal(
    <div
      ref={menuRef}
      className={
        className
          ? `sidebar-popover-menu anchored-menu ${className}`
          : "sidebar-popover-menu anchored-menu"
      }
      role="menu"
      aria-label={ariaLabel}
      style={pos}
    >
      {children}
    </div>,
    document.body,
  );
}
