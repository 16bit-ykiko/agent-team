import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { FileIcon } from "../panels/FileIcon";
import { Icon } from "../panels/Icon";
import { EXTERNAL_ROOT_ID, fileBasename, type DiffComparison, type EditorTab } from "./model";

export interface EditorTabBarProps {
  tabs: EditorTab[];
  activeTabId: string | null;
  onActivate: (tabId: string) => void;
  onPin: (tabId: string) => void;
  onClose: (tabId: string) => void;
  onCloseOthers: (tabId: string) => void;
  onCopyPath: (tab: EditorTab) => void;
  onReveal: (tab: EditorTab) => void;
}

const COMPARISON_TAG: Record<DiffComparison, string> = {
  staged: "Staged",
  unstaged: "Unstaged",
  untracked: "Untracked",
  branch: "Diff",
};

interface ContextMenuState {
  tab: EditorTab;
  x: number;
  y: number;
}

export function EditorTabBar({
  tabs,
  activeTabId,
  onActivate,
  onPin,
  onClose,
  onCloseOthers,
  onCopyPath,
  onReveal,
}: EditorTabBarProps) {
  const [menu, setMenu] = useState<ContextMenuState | null>(null);
  const [menuPos, setMenuPos] = useState<{ left: number; top: number } | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    if (!menu) {
      setMenuPos(null);
      return;
    }
    const clamp = () => {
      const el = menuRef.current;
      const w = el?.getBoundingClientRect().width || el?.offsetWidth || 168;
      const h = el?.getBoundingClientRect().height || el?.offsetHeight || 160;
      const margin = 8;
      const left = Math.max(margin, Math.min(window.innerWidth - w - margin, menu.x));
      const top = Math.max(margin, Math.min(window.innerHeight - h - margin, menu.y));
      setMenuPos({ left: Math.round(left), top: Math.round(top) });
    };
    clamp();
    window.addEventListener("resize", clamp);
    return () => window.removeEventListener("resize", clamp);
  }, [menu]);

  useEffect(() => {
    if (!menu) return;
    const onPointerDown = (e: PointerEvent) => {
      if (menuRef.current && menuRef.current.contains(e.target as Node)) return;
      setMenu(null);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setMenu(null);
      }
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [menu]);

  return (
    <div className="wb-tabbar" role="tablist" aria-label="Open documents">
      {tabs.map((tab) => {
        const active = tab.id === activeTabId;
        const name = fileBasename(tab.document.path);
        const diffTag = tab.kind === "diff" ? COMPARISON_TAG[tab.comparison ?? "branch"] : null;
        const tooltip = [
          tab.document.absPath ?? tab.document.path,
          tab.document.rootLabel ? `(${tab.document.rootLabel})` : null,
          tab.document.external ? "External · Read-only" : null,
        ]
          .filter(Boolean)
          .join(" ");

        return (
          <div
            key={tab.id}
            role="tab"
            tabIndex={active ? 0 : -1}
            aria-selected={active}
            className={`wb-tab${active ? " active" : ""}${!tab.pinned ? " wb-tab-preview" : ""}`}
            title={tooltip}
            onClick={() => onActivate(tab.id)}
            onDoubleClick={() => onPin(tab.id)}
            onMouseDown={(e) => {
              if (e.button === 1) e.preventDefault();
            }}
            onAuxClick={(e) => {
              if (e.button === 1) {
                e.preventDefault();
                onClose(tab.id);
              }
            }}
            onContextMenu={(e) => {
              e.preventDefault();
              setMenu({ tab, x: e.clientX, y: e.clientY });
            }}
            onKeyDown={(e) => {
              if (e.target !== e.currentTarget) return;
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                onActivate(tab.id);
              }
            }}
          >
            <FileIcon name={name} />
            <span className="wb-tab-label">{name}</span>
            {diffTag && <span className="wb-tab-tag">{diffTag}</span>}
            {tab.document.external && (
              <span className="wb-tab-ext" title="External · Read-only">
                Ext
              </span>
            )}
            <button
              type="button"
              className="wb-tab-close"
              aria-label={`Close ${name}`}
              title="Close (Alt+W)"
              onClick={(e) => {
                e.stopPropagation();
                onClose(tab.id);
              }}
            >
              <Icon name="close" />
            </button>
          </div>
        );
      })}

      {menu &&
        createPortal(
          <div
            ref={menuRef}
            className="wb-context-menu"
            role="menu"
            style={menuPos ?? { left: menu.x, top: menu.y }}
          >
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                onClose(menu.tab.id);
                setMenu(null);
              }}
            >
              Close
            </button>
            <button
              type="button"
              role="menuitem"
              disabled={tabs.length <= 1}
              onClick={() => {
                onCloseOthers(menu.tab.id);
                setMenu(null);
              }}
            >
              Close Others
            </button>
            {!menu.tab.pinned && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  onPin(menu.tab.id);
                  setMenu(null);
                }}
              >
                Pin
              </button>
            )}
            <div className="wb-context-sep" />
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                onCopyPath(menu.tab);
                setMenu(null);
              }}
            >
              Copy Path
            </button>
            {!menu.tab.document.external && menu.tab.document.rootId !== EXTERNAL_ROOT_ID && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  onReveal(menu.tab);
                  setMenu(null);
                }}
              >
                Reveal in Explorer
              </button>
            )}
          </div>,
          document.body,
        )}
    </div>
  );
}
