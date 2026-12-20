import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { Icon } from "../panels/Icon";
import { FileIcon } from "../panels/FileIcon";
import {
  ChangeCount,
  changeTotals,
  changeTree,
  type ChangedFile,
  type ChangeDir,
  type Changes,
  type ChangeStatus,
} from "../panels/ChangesView";
import type { DiffComparison, EditorTab, FileRootDescriptor } from "./model";

export type ChangesMode = "local" | "branch";

interface LocalChangesData {
  top: string;
  branch: string | null;
  mode: "local";
  staged: ChangedFile[];
  unstaged: ChangedFile[];
  untracked: ChangedFile[];
  truncated: boolean;
}

type Fetched<T> = { loading: true } | { error: string } | { value: T };

const STATUS_LETTER: Record<ChangeStatus, string> = {
  added: "A",
  modified: "M",
  deleted: "D",
  renamed: "R",
  untracked: "?",
};

function basenameOf(filePath: string): string {
  const trimmed = filePath.replace(/\/+$/, "");
  return trimmed.slice(trimmed.lastIndexOf("/") + 1) + (trimmed === filePath ? "" : "/");
}

function dirnameOf(filePath: string): string {
  const trimmed = filePath.replace(/\/+$/, "");
  const cut = trimmed.lastIndexOf("/");
  return cut <= 0 ? "" : trimmed.slice(0, cut);
}

export interface ChangesSidebarProps {
  wsId: string;
  roots: FileRootDescriptor[];
  activeRootId: string | null;
  rootsApiSupported: boolean;
  activeTab: EditorTab | null;
  onOpenDiff: (params: {
    root: FileRootDescriptor;
    file: ChangedFile;
    comparison: DiffComparison;
    against?: string;
    pin: boolean;
  }) => void;
  onRefresh?: () => void;
  inline?: boolean;
}

export function ChangesSidebar({
  wsId,
  roots,
  activeRootId,
  rootsApiSupported,
  activeTab,
  onOpenDiff,
  onRefresh,
  inline = false,
}: ChangesSidebarProps) {
  const [mode, setMode] = useState<ChangesMode>("local");
  const [selectedRootId, setSelectedRootId] = useState<string | null>(activeRootId);
  const [refreshTick, setRefreshTick] = useState(0);
  const [localFallbackNote, setLocalFallbackNote] = useState(false);

  // Collapsible local groups and branch folders.
  const [collapsedGroups, setCollapsedGroups] = useState<ReadonlySet<string>>(new Set());
  const [foldedBranchDirs, setFoldedBranchDirs] = useState<ReadonlySet<string>>(new Set());

  const currentRoot = useMemo(() => {
    if (selectedRootId) {
      const hit = roots.find((r) => r.id === selectedRootId);
      if (hit) return hit;
    }
    if (activeRootId) {
      const hit = roots.find((r) => r.id === activeRootId);
      if (hit) return hit;
    }
    return roots[0] ?? null;
  }, [roots, selectedRootId, activeRootId]);

  useEffect(() => {
    if (activeRootId && (!selectedRootId || !roots.some((r) => r.id === selectedRootId))) {
      setSelectedRootId(activeRootId);
    }
  }, [activeRootId, selectedRootId, roots]);

  const [localState, setLocalState] = useState<Fetched<LocalChangesData>>({ loading: true });
  const [branchState, setBranchState] = useState<Fetched<Changes>>({ loading: true });

  useEffect(() => {
    if (!currentRoot) return;
    let cancelled = false;
    const baseQuery = rootsApiSupported
      ? `ws=${encodeURIComponent(wsId)}&root=${encodeURIComponent(currentRoot.id)}`
      : `ws=${encodeURIComponent(wsId)}&dir=${encodeURIComponent(currentRoot.path)}`;

    if (mode === "local") {
      setLocalState({ loading: true });
      setLocalFallbackNote(false);
      fetch(`api/diff?${baseQuery}&mode=local`)
        .then(async (res) => {
          const body = (await res.json()) as Partial<LocalChangesData> &
            Partial<Changes> & { error?: string };
          if (cancelled) return;
          if (!res.ok) {
            setLocalState({ error: body.error ?? res.statusText });
            return;
          }
          if (
            body.mode === "local" &&
            Array.isArray(body.staged) &&
            Array.isArray(body.unstaged) &&
            Array.isArray(body.untracked)
          ) {
            setLocalState({ value: body as LocalChangesData });
          } else {
            // Older backend ignores `mode=local` and returns branch Changes.
            setLocalFallbackNote(true);
            setBranchState({ value: body as Changes });
            setMode("branch");
          }
        })
        .catch((e: unknown) => {
          if (!cancelled) {
            setLocalState({ error: e instanceof Error ? e.message : String(e) });
          }
        });
    } else {
      setBranchState({ loading: true });
      fetch(`api/diff?${baseQuery}&mode=branch`)
        .then(async (res) => {
          const body = (await res.json()) as Changes & { error?: string };
          if (cancelled) return;
          setBranchState(res.ok ? { value: body } : { error: body.error ?? res.statusText });
        })
        .catch((e: unknown) => {
          if (!cancelled) {
            setBranchState({ error: e instanceof Error ? e.message : String(e) });
          }
        });
    }

    return () => {
      cancelled = true;
    };
  }, [wsId, currentRoot, mode, rootsApiSupported, refreshTick]);

  const toggleGroup = useCallback((name: string) => {
    setCollapsedGroups((prev) => {
      const next = new Set(prev);
      if (!next.delete(name)) next.add(name);
      return next;
    });
  }, []);

  const toggleBranchDir = useCallback((dir: string) => {
    setFoldedBranchDirs((prev) => {
      const next = new Set(prev);
      if (!next.delete(dir)) next.add(dir);
      return next;
    });
  }, []);

  const isSelectedDiff = useCallback(
    (comparison: DiffComparison, filePath: string) =>
      !!activeTab &&
      activeTab.kind === "diff" &&
      activeTab.comparison === comparison &&
      activeTab.document.rootId === currentRoot?.id &&
      activeTab.document.path === filePath,
    [activeTab, currentRoot?.id],
  );

  const renderLocalSection = (
    title: string,
    comparison: "staged" | "unstaged" | "untracked",
    files: ChangedFile[],
  ) => {
    if (files.length === 0) return null;
    const collapsed = collapsedGroups.has(comparison);
    return (
      <div className="changes-group" key={comparison}>
        <button
          type="button"
          className="changes-group-header"
          aria-expanded={!collapsed}
          onClick={() => toggleGroup(comparison)}
        >
          <span className={`explorer-caret${collapsed ? "" : " open"}`} aria-hidden="true">
            ▸
          </span>
          <span className="changes-group-title">{title}</span>
          <span className="changes-group-count">{files.length}</span>
        </button>
        {!collapsed &&
          currentRoot &&
          files.map((f) => {
            const name = basenameOf(f.path);
            const dir = dirnameOf(f.path);
            const selected = isSelectedDiff(comparison, f.path);
            return (
              <button
                key={`${comparison}:${f.path}`}
                type="button"
                className={`dir-entry change-entry${selected ? " active" : ""}`}
                title={f.oldPath ? `${f.oldPath} → ${f.path}` : f.path}
                onClick={() => onOpenDiff({ root: currentRoot, file: f, comparison, pin: false })}
                onDoubleClick={() =>
                  onOpenDiff({ root: currentRoot, file: f, comparison, pin: true })
                }
              >
                <span className={`change-status cs-${f.status}`} title={f.status}>
                  {STATUS_LETTER[f.status]}
                </span>
                <FileIcon name={name.replace(/\/$/, "")} dir={f.path.endsWith("/")} />
                <span className="change-file-text">
                  <span className="dir-entry-name">{name}</span>
                  {dir && <span className="change-file-dir">{dir}</span>}
                </span>
                <ChangeCount added={f.added} removed={f.removed} />
              </button>
            );
          })}
      </div>
    );
  };

  const renderBranchTree = (data: Changes) => {
    const tree = changeTree(data.files);
    const rows: ReactNode[] = [];
    const walk = (dir: ChangeDir, depth: number) => {
      for (const d of dir.dirs) {
        const shut = foldedBranchDirs.has(d.path);
        rows.push(
          <button
            key={`d:${d.path}`}
            type="button"
            className="dir-entry change-folder"
            style={{ "--depth": depth } as CSSProperties}
            title={d.path}
            aria-expanded={!shut}
            onClick={() => toggleBranchDir(d.path)}
          >
            <span className={`explorer-caret${shut ? "" : " open"}`} aria-hidden="true">
              ▸
            </span>
            <FileIcon name={d.name.slice(d.name.lastIndexOf("/") + 1)} dir />
            <span className="dir-entry-name">{d.name}</span>
          </button>,
        );
        if (!shut) walk(d, depth + 1);
      }
      for (const f of dir.files) {
        const name = basenameOf(f.path);
        const selected = isSelectedDiff("branch", f.path);
        rows.push(
          <button
            key={f.path}
            type="button"
            className={`dir-entry change-entry${selected ? " active" : ""}`}
            style={{ "--depth": depth } as CSSProperties}
            title={f.oldPath ? `${f.oldPath} → ${f.path}` : f.path}
            onClick={() =>
              currentRoot &&
              onOpenDiff({
                root: currentRoot,
                file: f,
                comparison: f.status === "untracked" ? "untracked" : "branch",
                against: data.against,
                pin: false,
              })
            }
            onDoubleClick={() =>
              currentRoot &&
              onOpenDiff({
                root: currentRoot,
                file: f,
                comparison: f.status === "untracked" ? "untracked" : "branch",
                against: data.against,
                pin: true,
              })
            }
          >
            <span className={`change-status cs-${f.status}`} title={f.status}>
              {STATUS_LETTER[f.status]}
            </span>
            <FileIcon name={name.replace(/\/$/, "")} dir={f.path.endsWith("/")} />
            <span className="dir-entry-name">{name}</span>
            <ChangeCount added={f.added} removed={f.removed} />
          </button>,
        );
      }
    };
    walk(tree, 0);
    const totals = changeTotals(data.files);
    return (
      <div className="dir-view changes">
        <div className="changes-head">
          <span>
            {data.base ? (
              <>
                against <span className="changes-base">{data.base}</span>
              </>
            ) : (
              "not committed"
            )}
            {" · "}
            {data.files.length} {data.files.length === 1 ? "file" : "files"}
          </span>
          <ChangeCount {...totals} />
        </div>
        {rows}
        {data.files.length === 0 && <div className="file-note">No changes</div>}
        {data.truncated && <div className="file-note">Only the first files are listed.</div>}
      </div>
    );
  };

  return (
    <div className={`changes-sidebar${inline ? " changes-sidebar-inline" : ""}`}>
      {!inline && (
        <div className="sidebar-header">
          <span className="sidebar-title">Changes</span>
          <span className="sidebar-actions">
            <button
              type="button"
              title="Refresh changes"
              aria-label="Refresh changes"
              onClick={() => {
                setRefreshTick((t) => t + 1);
                onRefresh?.();
              }}
            >
              <Icon name="reload" />
            </button>
          </span>
        </div>
      )}

      {!inline && roots.length > 1 && currentRoot && (
        <div className="changes-root-picker">
          <select
            aria-label="Repository root"
            value={currentRoot.id}
            onChange={(e) => setSelectedRootId(e.target.value)}
          >
            {roots.map((r) => (
              <option key={r.id} value={r.id}>
                {r.label}
              </option>
            ))}
          </select>
        </div>
      )}

      <div className="changes-mode-bar">
        <div className="changes-mode-tabs" role="tablist" aria-label="Diff mode">
          <button
            type="button"
            role="tab"
            aria-selected={mode === "local"}
            className={`changes-mode-btn${mode === "local" ? " active" : ""}`}
            onClick={() => setMode("local")}
          >
            Local
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === "branch"}
            className={`changes-mode-btn${mode === "branch" ? " active" : ""}`}
            onClick={() => setMode("branch")}
          >
            Branch
          </button>
        </div>
        {inline && (
          <button
            type="button"
            className="changes-inline-refresh"
            title="Refresh changes"
            aria-label="Refresh changes"
            onClick={() => {
              setRefreshTick((t) => t + 1);
              onRefresh?.();
            }}
          >
            <Icon name="reload" />
          </button>
        )}
      </div>

      {localFallbackNote && mode === "branch" && (
        <div className="changes-fallback-note">
          Showing branch diff (server does not support Local mode yet).
        </div>
      )}

      <div className="changes-sidebar-body">
        {!currentRoot && <div className="file-note">Select a workspace to inspect changes.</div>}

        {currentRoot && mode === "local" && (
          <>
            {"loading" in localState && <div className="file-note">Loading…</div>}
            {"error" in localState && (
              <div className="file-note file-error">{localState.error}</div>
            )}
            {"value" in localState && (
              <>
                {renderLocalSection("Staged", "staged", localState.value.staged)}
                {renderLocalSection("Unstaged", "unstaged", localState.value.unstaged)}
                {renderLocalSection("Untracked", "untracked", localState.value.untracked)}
                {localState.value.staged.length === 0 &&
                  localState.value.unstaged.length === 0 &&
                  localState.value.untracked.length === 0 && (
                    <div className="file-note">Working tree clean</div>
                  )}
                {localState.value.truncated && (
                  <div className="file-note">Only the first files are listed.</div>
                )}
              </>
            )}
          </>
        )}

        {currentRoot && mode === "branch" && (
          <>
            {"loading" in branchState && <div className="file-note">Loading…</div>}
            {"error" in branchState && (
              <div className="file-note file-error">{branchState.error}</div>
            )}
            {"value" in branchState && renderBranchTree(branchState.value)}
          </>
        )}
      </div>
    </div>
  );
}
