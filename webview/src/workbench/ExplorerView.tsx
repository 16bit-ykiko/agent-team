import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
} from "react";
import { FileIcon } from "../panels/FileIcon";
import { Icon } from "../panels/Icon";
import type { DirEntry, FileView } from "../panels/CodeView";
import type { ChangedFile, Changes, ChangeStatus } from "../panels/ChangesView";
import type { EditorTab, FileRootDescriptor } from "./model";
import type { RevealRequest } from "./useWorkbench";

interface LocalDiffShape {
  mode?: string;
  staged?: ChangedFile[];
  unstaged?: ChangedFile[];
  untracked?: ChangedFile[];
  files?: ChangedFile[];
}

interface DirCacheEntry {
  loading?: boolean;
  error?: string;
  entries: DirEntry[];
  truncated: boolean;
}

type FlatRow =
  | {
      kind: "root";
      key: string;
      root: FileRootDescriptor;
      depth: number;
      expanded: boolean;
      parentKey: string | null;
    }
  | {
      kind: "dir";
      key: string;
      root: FileRootDescriptor;
      relPath: string;
      name: string;
      depth: number;
      expanded: boolean;
      parentKey: string;
      hasDirty: boolean;
    }
  | {
      kind: "file";
      key: string;
      root: FileRootDescriptor;
      relPath: string;
      name: string;
      depth: number;
      parentKey: string;
      status?: ChangeStatus;
      active: boolean;
    }
  | {
      kind: "note";
      key: string;
      depth: number;
      text: string;
      isError?: boolean;
    };

const HIDDEN_ENTRIES = new Set([".git"]);

const DIMMED_DIRS = new Set([
  "node_modules",
  "dist",
  "build",
  ".next",
  ".nuxt",
  "target",
  ".cache",
  "coverage",
  "__pycache__",
  ".venv",
]);

const STATUS_BADGE: Record<ChangeStatus, string> = {
  added: "A",
  modified: "M",
  deleted: "D",
  renamed: "R",
  untracked: "?",
};

function findTreeItem(container: HTMLElement | null, key: string): HTMLElement | null {
  if (!container) return null;
  for (const el of container.querySelectorAll<HTMLElement>("[data-tree-key]")) {
    if (el.dataset.treeKey === key) return el;
  }
  return null;
}

function dirKey(rootId: string, relDir: string): string {
  return relDir ? `${rootId}:${relDir}` : `${rootId}:`;
}

export interface ExplorerViewProps {
  wsId: string;
  roots: FileRootDescriptor[];
  activeRootId: string | null;
  rootsApiSupported: boolean;
  activeTab: EditorTab | null;
  expandedDirectories: string[];
  onExpandedChange: (dirs: string[]) => void;
  revealRequest: RevealRequest | null;
  onOpenFile: (params: { root: FileRootDescriptor; relPath: string; pin: boolean }) => void;
  onOpenQuickOpen: () => void;
  rememberKnownFiles: (rootId: string, paths: string[]) => void;
  // Compact inline mode rendered directly beneath the active session in the sidebar.
  inline?: boolean;
}

export function ExplorerView({
  wsId,
  roots,
  activeRootId,
  rootsApiSupported,
  activeTab,
  expandedDirectories,
  onExpandedChange,
  revealRequest,
  onOpenFile,
  onOpenQuickOpen,
  rememberKnownFiles,
  inline = false,
}: ExplorerViewProps) {
  const [filter, setFilter] = useState("");
  const [dirs, setDirs] = useState<Record<string, DirCacheEntry>>({});
  const [gitMap, setGitMap] = useState<Record<string, Map<string, ChangeStatus>>>({});
  const [refreshTick, setRefreshTick] = useState(0);
  const [focusedKey, setFocusedKey] = useState<string | null>(null);
  const [hasExplicitExpanded, setHasExplicitExpanded] = useState(
    () => expandedDirectories.length > 0,
  );
  const treeRef = useRef<HTMLDivElement>(null);
  const fetchedRef = useRef<Set<string>>(new Set());

  // Default to having the active root expanded only until the user explicitly
  // toggles any folder, so the sole root can be collapsed cleanly. In inline
  // mode the root itself is implicit, so its top level is always expanded.
  const expandedSet = useMemo(() => {
    const s = new Set(expandedDirectories);
    if (inline && activeRootId) {
      s.add(dirKey(activeRootId, ""));
    } else if (s.size === 0 && !hasExplicitExpanded && activeRootId) {
      s.add(dirKey(activeRootId, ""));
    }
    return s;
  }, [expandedDirectories, hasExplicitExpanded, activeRootId, inline]);

  const fetchDir = useCallback(
    async (root: FileRootDescriptor, relDir: string) => {
      const k = dirKey(root.id, relDir);
      setDirs((prev) => ({
        ...prev,
        [k]: prev[k]
          ? { ...prev[k], loading: true, error: undefined }
          : { loading: true, entries: [], truncated: false },
      }));

      const fetchUnscoped = () => {
        const abs = relDir ? `${root.path}/${relDir}` : root.path;
        return fetch(`api/file?ws=${encodeURIComponent(wsId)}&path=${encodeURIComponent(abs)}`);
      };

      try {
        let res: Response;
        if (rootsApiSupported) {
          res = await fetch(
            `api/file?ws=${encodeURIComponent(wsId)}&root=${encodeURIComponent(root.id)}&path=${encodeURIComponent(relDir || ".")}`,
          );
          if (res.status === 404) {
            res = await fetchUnscoped();
          }
        } else {
          res = await fetchUnscoped();
        }
        const body = (await res.json()) as FileView & { error?: string };
        if (!res.ok) {
          setDirs((prev) => ({
            ...prev,
            [k]: {
              loading: false,
              error: body.error ?? res.statusText,
              entries: [],
              truncated: false,
            },
          }));
          return;
        }
        if (body.kind !== "dir") {
          setDirs((prev) => ({
            ...prev,
            [k]: { loading: false, error: "Not a folder", entries: [], truncated: false },
          }));
          return;
        }
        const filePaths = body.entries
          .filter((e) => !e.dir && !HIDDEN_ENTRIES.has(e.name))
          .map((e) => (relDir ? `${relDir}/${e.name}` : e.name));
        if (filePaths.length > 0) rememberKnownFiles(root.id, filePaths);

        setDirs((prev) => ({
          ...prev,
          [k]: { loading: false, entries: body.entries, truncated: body.truncated },
        }));
      } catch (e: unknown) {
        setDirs((prev) => ({
          ...prev,
          [k]: {
            loading: false,
            error: e instanceof Error ? e.message : String(e),
            entries: [],
            truncated: false,
          },
        }));
      }
    },
    [wsId, rootsApiSupported, rememberKnownFiles],
  );

  // Fetch any expanded directories not yet cached.
  useEffect(() => {
    for (const root of roots) {
      for (const k of expandedSet) {
        const prefix = `${root.id}:`;
        if (!k.startsWith(prefix)) continue;
        if (fetchedRef.current.has(k)) continue;
        fetchedRef.current.add(k);
        void fetchDir(root, k.slice(prefix.length));
      }
    }
  }, [roots, expandedSet, fetchDir, refreshTick]);

  // Fetch Git status badges for expanded roots (preferring local mode with graceful fallback).
  useEffect(() => {
    let cancelled = false;
    for (const root of roots) {
      if (!expandedSet.has(dirKey(root.id, ""))) continue;
      const url = rootsApiSupported
        ? `api/diff?ws=${encodeURIComponent(wsId)}&root=${encodeURIComponent(root.id)}&mode=local`
        : `api/diff?ws=${encodeURIComponent(wsId)}&dir=${encodeURIComponent(root.path)}`;
      fetch(url)
        .then(async (res) => {
          if (!res.ok || cancelled) return;
          const body = (await res.json()) as LocalDiffShape & Changes;
          if (cancelled) return;
          const map = new Map<string, ChangeStatus>();
          const apply = (list?: ChangedFile[]) => {
            for (const f of list ?? []) {
              if (!map.has(f.path)) map.set(f.path, f.status);
            }
          };
          if (body.mode === "local") {
            apply(body.unstaged);
            apply(body.staged);
            apply(body.untracked);
          } else {
            apply(body.files);
          }
          setGitMap((prev) => ({ ...prev, [root.id]: map }));
        })
        .catch(() => {
          // Non-git folder or offline: no badges.
        });
    }
    return () => {
      cancelled = true;
    };
  }, [wsId, roots, expandedSet, rootsApiSupported, refreshTick]);

  // Reveal active file: expand only its ancestor chain and scroll it into view.
  const lastRevealSeqRef = useRef(0);
  useEffect(() => {
    if (!revealRequest || revealRequest.seq === lastRevealSeqRef.current) return;
    lastRevealSeqRef.current = revealRequest.seq;
    const { rootId, path: relPath } = revealRequest;
    const parts = relPath.split("/").filter(Boolean);
    const next = new Set(expandedSet);
    next.add(dirKey(rootId, ""));
    let acc = "";
    for (let i = 0; i < parts.length - 1; i++) {
      acc = acc ? `${acc}/${parts[i]}` : parts[i];
      next.add(dirKey(rootId, acc));
    }
    onExpandedChange([...next]);
    const fileRowKey = `file:${rootId}:${relPath}`;
    setFocusedKey(fileRowKey);
    const frame = requestAnimationFrame(() => {
      findTreeItem(treeRef.current, fileRowKey)?.scrollIntoView({ block: "nearest" });
    });
    return () => cancelAnimationFrame(frame);
  }, [revealRequest, expandedSet, onExpandedChange]);

  const toggleDir = useCallback(
    (k: string) => {
      setHasExplicitExpanded(true);
      const next = new Set(expandedSet);
      if (next.has(k)) next.delete(k);
      else next.add(k);
      onExpandedChange([...next]);
    },
    [expandedSet, onExpandedChange],
  );

  const handleRefresh = useCallback(() => {
    fetchedRef.current.clear();
    setRefreshTick((t) => t + 1);
  }, []);

  const handleCollapseAll = useCallback(() => {
    onExpandedChange(activeRootId ? [dirKey(activeRootId, "")] : []);
  }, [activeRootId, onExpandedChange]);

  const query = filter.trim().toLowerCase();

  // Compute visible flat rows for rendering and keyboard navigation.
  const rows = useMemo<FlatRow[]>(() => {
    const out: FlatRow[] = [];
    const activeDocKey =
      activeTab && activeTab.kind !== "diff"
        ? `${activeTab.document.rootId}:${activeTab.document.path}`
        : null;

    const dirHasDirty = (rootId: string, relDir: string): boolean => {
      const map = gitMap[rootId];
      if (!map || map.size === 0) return false;
      const prefix = relDir ? `${relDir}/` : "";
      for (const p of map.keys()) {
        if (p.startsWith(prefix)) return true;
      }
      return false;
    };

    const matchesLoadedSubtree = (rootId: string, relDir: string): boolean => {
      if (!query) return true;
      if (relDir.toLowerCase().includes(query)) return true;
      const cached = dirs[dirKey(rootId, relDir)];
      if (!cached) return false;
      for (const e of cached.entries) {
        const childPath = relDir ? `${relDir}/${e.name}` : e.name;
        if (e.name.toLowerCase().includes(query) || childPath.toLowerCase().includes(query)) {
          return true;
        }
        if (e.dir && matchesLoadedSubtree(rootId, childPath)) return true;
      }
      return false;
    };

    const walk = (root: FileRootDescriptor, relDir: string, depth: number, parentKey: string) => {
      const k = dirKey(root.id, relDir);
      const cached = dirs[k];
      if (!cached || (cached.loading && cached.entries.length === 0)) {
        out.push({ kind: "note", key: `load:${k}`, depth, text: "Loading…" });
        return;
      }
      if (cached.error) {
        out.push({ kind: "note", key: `err:${k}`, depth, text: cached.error, isError: true });
        return;
      }
      const statusMap = gitMap[root.id];
      let added = 0;
      for (const e of cached.entries) {
        if (HIDDEN_ENTRIES.has(e.name)) continue;
        const relPath = relDir ? `${relDir}/${e.name}` : e.name;
        if (e.dir) {
          if (query && !matchesLoadedSubtree(root.id, relPath)) continue;
          const dk = dirKey(root.id, relPath);
          const expanded = expandedSet.has(dk) || !!query;
          out.push({
            kind: "dir",
            key: `dir:${dk}`,
            root,
            relPath,
            name: e.name,
            depth,
            expanded,
            parentKey,
            hasDirty: dirHasDirty(root.id, relPath),
          });
          added++;
          if (expanded && dirs[dk]) {
            walk(root, relPath, depth + 1, `dir:${dk}`);
          } else if (expandedSet.has(dk)) {
            walk(root, relPath, depth + 1, `dir:${dk}`);
          }
        } else {
          if (
            query &&
            !e.name.toLowerCase().includes(query) &&
            !relPath.toLowerCase().includes(query)
          ) {
            continue;
          }
          const fk = `file:${root.id}:${relPath}`;
          out.push({
            kind: "file",
            key: fk,
            root,
            relPath,
            name: e.name,
            depth,
            parentKey,
            status: statusMap?.get(relPath),
            active: activeDocKey === `${root.id}:${relPath}`,
          });
          added++;
        }
      }
      if (added === 0 && !query) {
        out.push({ kind: "note", key: `empty:${k}`, depth, text: "Empty folder" });
      }
      if (cached.truncated) {
        out.push({
          kind: "note",
          key: `trunc:${k}`,
          depth,
          text: "Only the first entries are listed.",
        });
      }
    };

    for (const root of roots) {
      const rk = dirKey(root.id, "");
      const rowKey = `root:${root.id}`;
      if (inline && roots.length === 1) {
        // Inline under the active session: start files/folders right at depth 0
        // to maximize horizontal room in the 260px sidebar.
        walk(root, "", 0, rowKey);
        continue;
      }
      const expanded = expandedSet.has(rk);
      out.push({
        kind: "root",
        key: rowKey,
        root,
        depth: 0,
        expanded,
        parentKey: null,
      });
      if (expanded) {
        walk(root, "", 1, rowKey);
      }
    }

    return out;
  }, [roots, dirs, gitMap, expandedSet, query, activeTab, inline]);

  const interactiveRows = useMemo(
    () => rows.filter((r): r is Exclude<FlatRow, { kind: "note" }> => r.kind !== "note"),
    [rows],
  );

  const focusRow = useCallback((key: string) => {
    setFocusedKey(key);
    requestAnimationFrame(() => {
      findTreeItem(treeRef.current, key)?.focus();
    });
  }, []);

  const handleTreeKeyDown = useCallback(
    (e: KeyboardEvent<HTMLDivElement>) => {
      if (interactiveRows.length === 0) return;
      const curIdx = Math.max(
        0,
        interactiveRows.findIndex((r) => r.key === focusedKey),
      );
      const cur = interactiveRows[curIdx];
      if (e.key === "ArrowDown") {
        e.preventDefault();
        const next = interactiveRows[Math.min(interactiveRows.length - 1, curIdx + 1)];
        if (next) focusRow(next.key);
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        const prev = interactiveRows[Math.max(0, curIdx - 1)];
        if (prev) focusRow(prev.key);
      } else if (e.key === "Home") {
        e.preventDefault();
        focusRow(interactiveRows[0].key);
      } else if (e.key === "End") {
        e.preventDefault();
        focusRow(interactiveRows[interactiveRows.length - 1].key);
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        if (cur.kind === "root" || cur.kind === "dir") {
          const dk =
            cur.kind === "root" ? dirKey(cur.root.id, "") : dirKey(cur.root.id, cur.relPath);
          if (!cur.expanded) toggleDir(dk);
          else if (interactiveRows[curIdx + 1]) focusRow(interactiveRows[curIdx + 1].key);
        }
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        if ((cur.kind === "root" || cur.kind === "dir") && cur.expanded) {
          const dk =
            cur.kind === "root" ? dirKey(cur.root.id, "") : dirKey(cur.root.id, cur.relPath);
          toggleDir(dk);
        } else if (cur.parentKey) {
          focusRow(cur.parentKey);
        }
      } else if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        if (cur.kind === "root") toggleDir(dirKey(cur.root.id, ""));
        else if (cur.kind === "dir") toggleDir(dirKey(cur.root.id, cur.relPath));
        else onOpenFile({ root: cur.root, relPath: cur.relPath, pin: e.shiftKey });
      }
    },
    [interactiveRows, focusedKey, focusRow, toggleDir, onOpenFile],
  );

  return (
    <div className={`explorer-pane${inline ? " explorer-pane-inline" : ""}`}>
      {!inline && (
        <div className="sidebar-header">
          <span className="sidebar-title">Explorer</span>
          <span className="sidebar-actions">
            <button
              type="button"
              title="Quick Open (⌘P / Ctrl+P)"
              aria-label="Quick Open"
              onClick={onOpenQuickOpen}
            >
              <Icon name="search" />
            </button>
            <button
              type="button"
              title="Refresh explorer"
              aria-label="Refresh explorer"
              onClick={handleRefresh}
            >
              <Icon name="reload" />
            </button>
            <button
              type="button"
              title="Collapse folders"
              aria-label="Collapse folders"
              onClick={handleCollapseAll}
            >
              <Icon name="collapseAll" />
            </button>
          </span>
        </div>
      )}

      <div className={`explorer-filter${inline ? " explorer-filter-inline" : ""}`}>
        <input
          type="text"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          placeholder="Filter files…"
          aria-label="Filter files"
          autoComplete="off"
        />
        {filter ? (
          <button
            type="button"
            className="explorer-filter-clear"
            aria-label="Clear filter"
            onClick={() => setFilter("")}
          >
            ×
          </button>
        ) : !inline ? (
          <button
            type="button"
            className="explorer-quick-open-btn"
            title="Quick Open (⌘P / Ctrl+P)"
            onClick={onOpenQuickOpen}
          >
            ⌘P
          </button>
        ) : null}
        {inline && (
          <span className="explorer-inline-actions">
            <button
              type="button"
              title="Refresh explorer"
              aria-label="Refresh explorer"
              onClick={handleRefresh}
            >
              <Icon name="reload" />
            </button>
            <button
              type="button"
              title="Collapse folders"
              aria-label="Collapse folders"
              onClick={handleCollapseAll}
            >
              <Icon name="collapseAll" />
            </button>
          </span>
        )}
      </div>

      <div
        className="explorer-tree"
        ref={treeRef}
        role="tree"
        aria-label="Workspace files"
        onKeyDown={handleTreeKeyDown}
      >
        {roots.length === 0 && <div className="file-note">Select a workspace to browse files.</div>}
        {rows.map((row) => {
          if (row.kind === "note") {
            return (
              <div
                key={row.key}
                className={`explorer-note${row.isError ? " file-error" : ""}`}
                style={{ "--depth": row.depth } as CSSProperties}
              >
                {row.text}
              </div>
            );
          }

          const isFocused = focusedKey === row.key;
          const tabIndex =
            isFocused || (!focusedKey && row.key === interactiveRows[0]?.key) ? 0 : -1;

          if (row.kind === "root") {
            const name = row.root.path.split("/").filter(Boolean).pop() ?? row.root.path;
            return (
              <button
                key={row.key}
                type="button"
                role="treeitem"
                aria-level={1}
                aria-expanded={row.expanded}
                aria-selected={isFocused}
                tabIndex={tabIndex}
                data-tree-key={row.key}
                className="explorer-row explorer-root-row"
                style={{ "--depth": 0 } as CSSProperties}
                title={row.root.path}
                onFocus={() => setFocusedKey(row.key)}
                onClick={() => toggleDir(dirKey(row.root.id, ""))}
              >
                <span className={`explorer-caret${row.expanded ? " open" : ""}`} aria-hidden="true">
                  ▸
                </span>
                <span className="explorer-root-name">{name}</span>
                {row.root.branch && <span className="explorer-root-branch">{row.root.branch}</span>}
              </button>
            );
          }

          if (row.kind === "dir") {
            const dimmed = DIMMED_DIRS.has(row.name);
            return (
              <button
                key={row.key}
                type="button"
                role="treeitem"
                aria-level={row.depth + 1}
                aria-expanded={row.expanded}
                aria-selected={isFocused}
                tabIndex={tabIndex}
                data-tree-key={row.key}
                className={`explorer-row explorer-dir-row${dimmed ? " explorer-dim" : ""}`}
                style={{ "--depth": row.depth } as CSSProperties}
                title={row.relPath}
                onFocus={() => setFocusedKey(row.key)}
                onClick={() => toggleDir(dirKey(row.root.id, row.relPath))}
              >
                <span className={`explorer-caret${row.expanded ? " open" : ""}`} aria-hidden="true">
                  ▸
                </span>
                <FileIcon name={row.name} dir />
                <span className="explorer-name">{row.name}</span>
                {row.hasDirty && <span className="explorer-dir-dirty" title="Contains changes" />}
              </button>
            );
          }

          return (
            <button
              key={row.key}
              type="button"
              role="treeitem"
              aria-level={row.depth + 1}
              aria-selected={row.active || isFocused}
              tabIndex={tabIndex}
              data-tree-key={row.key}
              className={`explorer-row explorer-file-row${row.active ? " active" : ""}`}
              style={{ "--depth": row.depth } as CSSProperties}
              title={row.relPath}
              onFocus={() => setFocusedKey(row.key)}
              onClick={() => onOpenFile({ root: row.root, relPath: row.relPath, pin: false })}
              onDoubleClick={() => onOpenFile({ root: row.root, relPath: row.relPath, pin: true })}
            >
              <span className="explorer-caret-spacer" aria-hidden="true" />
              <FileIcon name={row.name} />
              <span className="explorer-name">{row.name}</span>
              {row.status && (
                <span className={`explorer-git-badge cs-${row.status}`} title={row.status}>
                  {STATUS_BADGE[row.status]}
                </span>
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
}
