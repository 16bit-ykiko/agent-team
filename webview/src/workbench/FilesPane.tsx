import { lazy, useCallback, useEffect, useRef, useState } from "react";
import { Icon } from "../panels/Icon";
import { LazyView } from "../shell/LazyView";
import type { ChangedFile } from "../panels/ChangesView";
import type {
  ChangesScope,
  DiffComparison,
  EditorTab,
  FileRootDescriptor,
  FilesFilter,
} from "./model";
import type { ExplorerChangesSummary } from "./ExplorerView";
import type { RevealRequest } from "./useWorkbench";

// Lazy-loaded so fresh Chat-only boots (with Files collapsed) download ZERO
// Explorer / FileIcon / ChangesView chunks.
const ExplorerView = lazy(async () => ({
  default: (await import("./ExplorerView")).ExplorerView,
}));

export interface FilesPaneProps {
  wsId: string | null;
  wsName: string | null;
  dirtyHint: number;
  branchHint: string | null;
  expanded: boolean;
  filter: FilesFilter;
  changesScope: ChangesScope;
  activeRoot: FileRootDescriptor | null;
  rootsApiSupported: boolean;
  activeTab: EditorTab | null;
  expandedDirectories: string[];
  revealRequest: RevealRequest | null;
  onToggleExpanded: () => void;
  onToggleFilter: () => void;
  onChangeScope: (scope: ChangesScope) => void;
  onExpandedChange: (dirs: string[]) => void;
  onOpenFile: (params: { root: FileRootDescriptor; relPath: string; pin: boolean }) => void;
  onOpenDiff: (params: {
    root: FileRootDescriptor;
    file: ChangedFile;
    comparison: DiffComparison;
    against?: string;
    pin: boolean;
  }) => void;
  onOpenQuickOpen: () => void;
  onRefreshChanges: () => void;
  rememberKnownFiles: (rootId: string, paths: string[]) => void;
  style?: React.CSSProperties;
}

function scopeChipLabel(scope: ChangesScope, branchBase: string | null): string {
  switch (scope) {
    case "local":
      return "Local";
    case "staged":
      return "Staged";
    case "unstaged":
      return "Unstaged";
    case "untracked":
      return "Untracked";
    case "branch":
      return branchBase ? `vs ${branchBase.replace(/^origin\//, "")}` : "Branch";
  }
}

export function FilesPane({
  wsId,
  wsName,
  dirtyHint,
  branchHint,
  expanded,
  filter,
  changesScope,
  activeRoot,
  rootsApiSupported,
  activeTab,
  expandedDirectories,
  revealRequest,
  onToggleExpanded,
  onToggleFilter,
  onChangeScope,
  onExpandedChange,
  onOpenFile,
  onOpenDiff,
  onOpenQuickOpen,
  onRefreshChanges,
  rememberKnownFiles,
  style,
}: FilesPaneProps) {
  const [refreshTick, setRefreshTick] = useState(0);
  const [collapseTick, setCollapseTick] = useState(0);
  const [summary, setSummary] = useState<ExplorerChangesSummary | null>(null);
  const [scopeMenuOpen, setScopeMenuOpen] = useState(false);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const headerRef = useRef<HTMLDivElement>(null);

  // Reset cached summary when switching checkout so stale counts never linger.
  const rootKey = `${wsId ?? ""}:${activeRoot?.id ?? ""}`;
  const prevRootKeyRef = useRef(rootKey);
  useEffect(() => {
    if (prevRootKeyRef.current !== rootKey) {
      prevRootKeyRef.current = rootKey;
      setSummary(null);
    }
  }, [rootKey]);

  // Close menus on outside click or Escape.
  useEffect(() => {
    if (!scopeMenuOpen && !moreMenuOpen) return;
    const onDown = (e: PointerEvent) => {
      if (headerRef.current?.contains(e.target as Node)) return;
      setScopeMenuOpen(false);
      setMoreMenuOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setScopeMenuOpen(false);
        setMoreMenuOpen(false);
      }
    };
    window.addEventListener("pointerdown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [scopeMenuOpen, moreMenuOpen]);

  const handleRefresh = useCallback(() => {
    setRefreshTick((t) => t + 1);
    onRefreshChanges();
  }, [onRefreshChanges]);

  const handleCollapseAll = useCallback(() => {
    setCollapseTick((t) => t + 1);
  }, []);

  const effectiveScope: ChangesScope = summary && !summary.localSupported ? "branch" : changesScope;

  // Displayed change count: deduplicated Local/selected scope count once loaded,
  // lightweight ws.git.dirty summary while Files stays collapsed.
  const activeCount = (() => {
    if (expanded && summary?.localLoaded) {
      if (filter === "changes") {
        if (effectiveScope === "branch") return summary.counts.branch ?? summary.counts.local;
        if (effectiveScope === "staged") return summary.counts.staged;
        if (effectiveScope === "unstaged") return summary.counts.unstaged;
        if (effectiveScope === "untracked") return summary.counts.untracked;
      }
      return summary.counts.local;
    }
    return dirtyHint;
  })();

  const changesActive = expanded && filter === "changes";
  const branchLabel = activeRoot?.branch ?? branchHint;
  const headerTitle = activeRoot
    ? `${activeRoot.path}${wsName ? ` · ${wsName}` : ""}${branchLabel ? ` (${branchLabel})` : ""}`
    : (wsName ?? "Files");

  return (
    <section
      className={`sidebar-pane sidebar-files-pane${expanded ? " is-expanded" : " is-collapsed"}`}
      aria-label="Files"
      style={style}
    >
      <div className="sidebar-pane-header" ref={headerRef}>
        <button
          type="button"
          className="sidebar-pane-toggle"
          aria-expanded={expanded}
          title={headerTitle}
          onClick={onToggleExpanded}
        >
          <span className={`explorer-caret${expanded ? " open" : ""}`} aria-hidden="true">
            ▸
          </span>
          <span className="sidebar-pane-title">FILES</span>
          {!changesActive && branchLabel && (
            <span className="sidebar-pane-meta">{branchLabel}</span>
          )}
        </button>

        {changesActive && (
          <div className="sidebar-menu-anchor">
            <button
              type="button"
              className="files-scope-trigger"
              aria-haspopup="menu"
              aria-expanded={scopeMenuOpen}
              title="Change comparison scope"
              onClick={() => {
                setMoreMenuOpen(false);
                setScopeMenuOpen((o) => !o);
              }}
            >
              <span>{scopeChipLabel(effectiveScope, summary?.branchBase ?? null)}</span>
              <Icon name="chevronDown" />
            </button>
            {scopeMenuOpen && (
              <div className="sidebar-popover-menu" role="menu" aria-label="Comparison scope">
                <div className="sidebar-menu-heading">Compare</div>
                {(!summary || summary.localSupported) && (
                  <button
                    type="button"
                    role="menuitemradio"
                    aria-checked={effectiveScope === "local"}
                    className={effectiveScope === "local" ? "is-checked" : undefined}
                    onClick={() => {
                      onChangeScope("local");
                      setScopeMenuOpen(false);
                    }}
                  >
                    <span className="sidebar-menu-check">
                      {effectiveScope === "local" ? "✓" : ""}
                    </span>
                    <span className="sidebar-menu-label">Local changes</span>
                    {summary?.localLoaded && (
                      <span className="sidebar-menu-count">{summary.counts.local}</span>
                    )}
                  </button>
                )}
                <button
                  type="button"
                  role="menuitemradio"
                  aria-checked={effectiveScope === "branch"}
                  className={effectiveScope === "branch" ? "is-checked" : undefined}
                  onClick={() => {
                    onChangeScope("branch");
                    setScopeMenuOpen(false);
                  }}
                >
                  <span className="sidebar-menu-check">
                    {effectiveScope === "branch" ? "✓" : ""}
                  </span>
                  <span className="sidebar-menu-label">
                    {summary?.branchBase ? `Branch vs ${summary.branchBase}` : "Branch changes"}
                  </span>
                  {summary?.counts.branch != null && (
                    <span className="sidebar-menu-count">{summary.counts.branch}</span>
                  )}
                </button>
                {(!summary || summary.localSupported) && (
                  <>
                    <div className="sidebar-menu-sep" />
                    <div className="sidebar-menu-heading">Local scope</div>
                    {(
                      [
                        ["staged", "Staged", summary?.counts.staged],
                        ["unstaged", "Unstaged", summary?.counts.unstaged],
                        ["untracked", "Untracked", summary?.counts.untracked],
                      ] as const
                    ).map(([id, label, count]) => (
                      <button
                        key={id}
                        type="button"
                        role="menuitemradio"
                        aria-checked={effectiveScope === id}
                        className={effectiveScope === id ? "is-checked" : undefined}
                        onClick={() => {
                          onChangeScope(id);
                          setScopeMenuOpen(false);
                        }}
                      >
                        <span className="sidebar-menu-check">
                          {effectiveScope === id ? "✓" : ""}
                        </span>
                        <span className="sidebar-menu-label">{label}</span>
                        {summary?.localLoaded && (
                          <span className="sidebar-menu-count">{count}</span>
                        )}
                      </button>
                    ))}
                  </>
                )}
              </div>
            )}
          </div>
        )}

        <div className="sidebar-pane-actions">
          <button
            type="button"
            className={`files-changes-toggle${changesActive ? " is-active" : ""}`}
            aria-pressed={changesActive}
            aria-label={
              activeCount > 0
                ? `Show changed files only, ${activeCount} files`
                : "Show changed files only"
            }
            title={changesActive ? "Show all files" : "Show changed files only"}
            onClick={onToggleFilter}
          >
            <Icon name="changes" />
            {activeCount > 0 && (
              <span className="files-changes-count">
                {activeCount}
                {summary?.truncated ? "+" : ""}
              </span>
            )}
          </button>

          {expanded && (
            <>
              <button
                type="button"
                className="sidebar-pane-icon-btn"
                aria-label="Quick Open"
                title="Quick Open (⌘P / Ctrl+P)"
                onClick={onOpenQuickOpen}
              >
                <Icon name="search" />
              </button>
              <div className="sidebar-menu-anchor">
                <button
                  type="button"
                  className="sidebar-pane-icon-btn"
                  aria-label="More Explorer actions"
                  aria-haspopup="menu"
                  aria-expanded={moreMenuOpen}
                  title="More actions"
                  onClick={() => {
                    setScopeMenuOpen(false);
                    setMoreMenuOpen((o) => !o);
                  }}
                >
                  <Icon name="more" />
                </button>
                {moreMenuOpen && (
                  <div className="sidebar-popover-menu" role="menu" aria-label="Explorer actions">
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setMoreMenuOpen(false);
                        handleRefresh();
                      }}
                    >
                      <span className="sidebar-menu-label">Refresh</span>
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setMoreMenuOpen(false);
                        handleCollapseAll();
                      }}
                    >
                      <span className="sidebar-menu-label">Collapse all folders</span>
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setMoreMenuOpen(false);
                        onOpenQuickOpen();
                      }}
                    >
                      <span className="sidebar-menu-label">Quick Open…</span>
                      <span className="sidebar-menu-kbd">⌘P</span>
                    </button>
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      </div>

      {expanded && wsId && (
        <div className="sidebar-pane-body">
          <LazyView name="Explorer">
            <ExplorerView
              wsId={wsId}
              root={activeRoot}
              rootsApiSupported={rootsApiSupported}
              activeTab={activeTab}
              filter={filter}
              changesScope={changesScope}
              dirtyHint={dirtyHint}
              refreshTick={refreshTick}
              collapseTick={collapseTick}
              expandedDirectories={expandedDirectories}
              onExpandedChange={onExpandedChange}
              revealRequest={revealRequest}
              onOpenFile={onOpenFile}
              onOpenDiff={onOpenDiff}
              rememberKnownFiles={rememberKnownFiles}
              onChangesSummary={setSummary}
            />
          </LazyView>
        </div>
      )}
    </section>
  );
}
