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
import type { DirEntry, FileView } from "../panels/CodeView";
import {
  changeTree,
  type ChangedFile,
  type ChangeDir,
  type ChangeStatus,
} from "../panels/ChangesView";
import type {
  ChangesScope,
  DiffComparison,
  EditorTab,
  FileRootDescriptor,
  FilesFilter,
} from "./model";
import {
  resolveChangeForScope,
  useExplorerChanges,
  type ExplorerChangesState,
  type ResolvedChangeRow,
} from "./useExplorerChanges";
import type { RevealRequest } from "./useWorkbench";

interface DirCacheEntry {
  loading?: boolean;
  error?: string;
  entries: DirEntry[];
  truncated: boolean;
}

type FlatRow =
  | {
      kind: "dir";
      key: string;
      root: FileRootDescriptor;
      relPath: string;
      name: string;
      depth: number;
      expanded: boolean;
      parentKey: string | null;
      hasDirty: boolean;
      dimmed?: boolean;
      changeMode?: boolean;
    }
  | {
      kind: "file";
      key: string;
      root: FileRootDescriptor;
      relPath: string;
      name: string;
      depth: number;
      parentKey: string | null;
      statusLetter?: string;
      colorStatus?: ChangeStatus;
      changeRow?: ResolvedChangeRow;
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

function basenameOf(filePath: string): string {
  const trimmed = filePath.replace(/\/+$/, "");
  return trimmed.slice(trimmed.lastIndexOf("/") + 1) + (trimmed === filePath ? "" : "/");
}

export interface ExplorerChangesSummary {
  counts: ExplorerChangesState["counts"];
  localLoaded: boolean;
  localSupported: boolean;
  truncated: boolean;
  branchBase: string | null;
}

export interface ExplorerViewProps {
  wsId: string;
  root: FileRootDescriptor | null;
  rootsApiSupported: boolean;
  activeTab: EditorTab | null;
  filter: FilesFilter;
  changesScope: ChangesScope;
  dirtyHint: number;
  refreshTick: number;
  collapseTick: number;
  expandedDirectories: string[];
  onExpandedChange: (dirs: string[]) => void;
  revealRequest: RevealRequest | null;
  onOpenFile: (params: { root: FileRootDescriptor; relPath: string; pin: boolean }) => void;
  onOpenDiff: (params: {
    root: FileRootDescriptor;
    file: ChangedFile;
    comparison: DiffComparison;
    against?: string;
    branchBase?: string | null;
    pin: boolean;
  }) => void;
  rememberKnownFiles: (rootId: string, paths: string[]) => void;
  onChangesSummary?: (summary: ExplorerChangesSummary) => void;
}

export function ExplorerView({
  wsId,
  root,
  rootsApiSupported,
  activeTab,
  filter,
  changesScope,
  dirtyHint,
  refreshTick,
  collapseTick,
  expandedDirectories,
  onExpandedChange,
  revealRequest,
  onOpenFile,
  onOpenDiff,
  rememberKnownFiles,
  onChangesSummary,
}: ExplorerViewProps) {
  const rootId = root?.id ?? null;
  const rootPath = root?.path ?? null;
  const checkoutKey = rootId ? `${wsId}:${rootId}:${rootPath ?? ""}` : "";

  const [dirs, setDirs] = useState<Record<string, DirCacheEntry>>({});
  const [foldedChangeDirs, setFoldedChangeDirs] = useState<Record<string, string[]>>({});
  const [focusedKey, setFocusedKey] = useState<string | null>(null);
  const treeRef = useRef<HTMLDivElement>(null);
  const mountedRef = useRef(true);
  const fetchedRef = useRef<Set<string>>(new Set());
  const dirGenRef = useRef<Map<string, number>>(new Map());
  const scrollPositionsRef = useRef<Map<string, number>>(new Map());
  const prevScrollKeyRef = useRef<string>("");

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const changes = useExplorerChanges({
    wsId,
    root,
    rootsApiSupported,
    enabled: !!root,
    scope: changesScope,
    refreshTick,
    dirtyHint,
  });

  useEffect(() => {
    onChangesSummary?.({
      counts: changes.counts,
      localLoaded: changes.localLoaded,
      localSupported: changes.localSupported,
      truncated: changes.truncated,
      branchBase: changes.branchBase,
    });
  }, [
    onChangesSummary,
    changes.counts,
    changes.localLoaded,
    changes.localSupported,
    changes.truncated,
    changes.branchBase,
  ]);

  // Preserve scroll position separately per checkout & filter mode.
  const scrollKey = `${rootId ?? ""}:${filter}:${filter === "changes" ? changesScope : ""}`;
  useEffect(() => {
    const el = treeRef.current;
    if (!el) return;
    if (prevScrollKeyRef.current && prevScrollKeyRef.current !== scrollKey) {
      scrollPositionsRef.current.set(prevScrollKeyRef.current, el.scrollTop);
    }
    prevScrollKeyRef.current = scrollKey;
    const saved = scrollPositionsRef.current.get(scrollKey) ?? 0;
    el.scrollTop = saved;
  }, [scrollKey]);

  // Clear dir fetch cache on explicit refresh or checkout switch so refreshed
  // directories reload cleanly and stale worktree results never linger.
  const lastRefreshRef = useRef(refreshTick);
  const lastCheckoutRef = useRef(checkoutKey);
  useEffect(() => {
    if (refreshTick !== lastRefreshRef.current || checkoutKey !== lastCheckoutRef.current) {
      lastRefreshRef.current = refreshTick;
      lastCheckoutRef.current = checkoutKey;
      fetchedRef.current.clear();
    }
  }, [refreshTick, checkoutKey]);

  // Handle Collapse All trigger from pane overflow menu.
  const lastCollapseRef = useRef(collapseTick);
  const effectiveChangesScope: ChangesScope = !changes.localSupported ? "branch" : changesScope;
  const changeScopeKey = `${rootId ?? ""}:${effectiveChangesScope}`;

  // Active root's top directory is always implicitly expanded in the single-checkout Explorer.
  const expandedSet = useMemo(() => {
    const s = new Set(expandedDirectories);
    if (rootId) s.add(dirKey(rootId, ""));
    return s;
  }, [expandedDirectories, rootId]);

  const cacheKeyFor = useCallback(
    (targetRoot: FileRootDescriptor, relDir: string) =>
      `${wsId}:${targetRoot.id}:${targetRoot.path}:${relDir}`,
    [wsId],
  );

  const fetchDir = useCallback(
    async (targetRoot: FileRootDescriptor, relDir: string) => {
      const k = cacheKeyFor(targetRoot, relDir);
      const gen = (dirGenRef.current.get(k) ?? 0) + 1;
      dirGenRef.current.set(k, gen);

      setDirs((prev) => ({
        ...prev,
        [k]: prev[k]
          ? { ...prev[k], loading: true, error: undefined }
          : { loading: true, entries: [], truncated: false },
      }));

      const fetchUnscoped = () => {
        const abs = relDir ? `${targetRoot.path}/${relDir}` : targetRoot.path;
        return fetch(`api/file?ws=${encodeURIComponent(wsId)}&path=${encodeURIComponent(abs)}`);
      };

      try {
        let res: Response;
        if (rootsApiSupported) {
          res = await fetch(
            `api/file?ws=${encodeURIComponent(wsId)}&root=${encodeURIComponent(targetRoot.id)}&path=${encodeURIComponent(relDir || ".")}`,
          );
          if (res.status === 404) {
            res = await fetchUnscoped();
          }
        } else {
          res = await fetchUnscoped();
        }
        const body = (await res.json()) as FileView & { error?: string };
        if (!mountedRef.current || dirGenRef.current.get(k) !== gen) return;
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
        if (filePaths.length > 0) rememberKnownFiles(targetRoot.id, filePaths);

        setDirs((prev) => ({
          ...prev,
          [k]: { loading: false, entries: body.entries, truncated: body.truncated },
        }));
      } catch (e: unknown) {
        if (!mountedRef.current || dirGenRef.current.get(k) !== gen) return;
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
    [wsId, rootsApiSupported, rememberKnownFiles, cacheKeyFor],
  );

  // Fetch any expanded directories not yet cached (normal mode only).
  useEffect(() => {
    if (!root || filter !== "all") return;
    const prefix = `${root.id}:`;
    for (const k of expandedSet) {
      if (!k.startsWith(prefix)) continue;
      const relDir = k.slice(prefix.length);
      const ck = cacheKeyFor(root, relDir);
      if (fetchedRef.current.has(ck)) continue;
      fetchedRef.current.add(ck);
      void fetchDir(root, relDir);
    }
  }, [root, rootPath, filter, expandedSet, fetchDir, cacheKeyFor, refreshTick]);

  // Reveal active file: expand its ancestor chain and scroll it into view.
  const lastRevealSeqRef = useRef(0);
  useEffect(() => {
    if (!revealRequest || revealRequest.seq === lastRevealSeqRef.current) return;
    lastRevealSeqRef.current = revealRequest.seq;
    const { rootId: targetRootId, path: relPath } = revealRequest;
    const parts = relPath.split("/").filter(Boolean);
    const next = new Set(expandedSet);
    next.add(dirKey(targetRootId, ""));
    let acc = "";
    for (let i = 0; i < parts.length - 1; i++) {
      acc = acc ? `${acc}/${parts[i]}` : parts[i];
      next.add(dirKey(targetRootId, acc));
    }
    onExpandedChange([...next]);
    const fileRowKey = `file:${targetRootId}:${relPath}`;
    setFocusedKey(fileRowKey);
    const frame = requestAnimationFrame(() => {
      findTreeItem(treeRef.current, fileRowKey)?.scrollIntoView({ block: "nearest" });
    });
    return () => cancelAnimationFrame(frame);
  }, [revealRequest, expandedSet, onExpandedChange]);

  const toggleNormalDir = useCallback(
    (k: string) => {
      const next = new Set(expandedSet);
      if (next.has(k)) next.delete(k);
      else next.add(k);
      onExpandedChange([...next]);
    },
    [expandedSet, onExpandedChange],
  );

  const toggleChangeDir = useCallback(
    (relDir: string) => {
      setFoldedChangeDirs((prev) => {
        const cur = new Set(prev[changeScopeKey] ?? []);
        if (!cur.delete(relDir)) cur.add(relDir);
        return { ...prev, [changeScopeKey]: [...cur] };
      });
    },
    [changeScopeKey],
  );

  // Build resolved changes list for Changes mode, and local status lookup for Normal mode.
  const resolvedChanges = useMemo(() => {
    const map = new Map<string, ResolvedChangeRow>();
    const files: ChangedFile[] = [];
    for (const [path, entry] of changes.byPath) {
      const resolved = resolveChangeForScope(entry, effectiveChangesScope, changes.branchAgainst);
      if (!resolved) continue;
      map.set(path, resolved);
      files.push(resolved.file);
    }
    return { map, files };
  }, [changes.byPath, changes.branchAgainst, effectiveChangesScope]);

  const normalStatusMap = useMemo(() => {
    const map = new Map<string, ResolvedChangeRow>();
    const scopeForBadges: ChangesScope = changes.localSupported ? "local" : "branch";
    for (const [path, entry] of changes.byPath) {
      const resolved = resolveChangeForScope(entry, scopeForBadges, changes.branchAgainst);
      if (resolved) map.set(path, resolved);
    }
    return map;
  }, [changes.byPath, changes.localSupported, changes.branchAgainst]);

  // Collapse All effect (must sit after resolvedChanges is available).
  useEffect(() => {
    if (collapseTick === lastCollapseRef.current) return;
    lastCollapseRef.current = collapseTick;
    if (filter === "all") {
      onExpandedChange(rootId ? [dirKey(rootId, "")] : []);
    } else {
      const tree = changeTree(resolvedChanges.files);
      const topDirs = tree.dirs.map((d) => d.path);
      setFoldedChangeDirs((prev) => ({ ...prev, [changeScopeKey]: topDirs }));
    }
  }, [collapseTick, filter, rootId, onExpandedChange, resolvedChanges.files, changeScopeKey]);

  const foldedSet = useMemo(
    () => new Set(foldedChangeDirs[changeScopeKey] ?? []),
    [foldedChangeDirs, changeScopeKey],
  );

  // Compute visible flat rows for rendering and keyboard navigation.
  const rows = useMemo<FlatRow[]>(() => {
    const out: FlatRow[] = [];
    if (!root) {
      out.push({ kind: "note", key: "no-root", depth: 0, text: "Select a workspace" });
      return out;
    }

    // Highlight active file whether opened as source or as diff tab.
    const activeDocKey = activeTab
      ? `${activeTab.document.rootId}:${activeTab.document.path}`
      : null;

    if (filter === "changes") {
      if (changes.loading && resolvedChanges.files.length === 0) {
        out.push({ kind: "note", key: "chg-load", depth: 0, text: "Loading changes…" });
        return out;
      }
      if (changes.error) {
        out.push({ kind: "note", key: "chg-err", depth: 0, text: changes.error, isError: true });
        return out;
      }
      if (resolvedChanges.files.length === 0) {
        const emptyLabel =
          effectiveChangesScope === "branch"
            ? "No branch changes"
            : effectiveChangesScope === "local"
              ? "Working tree clean"
              : `No ${effectiveChangesScope} changes`;
        out.push({ kind: "note", key: "chg-empty", depth: 0, text: emptyLabel });
        return out;
      }

      const tree = changeTree(resolvedChanges.files);
      const walkChanges = (dir: ChangeDir, depth: number, parentKey: string | null) => {
        for (const d of dir.dirs) {
          const shut = foldedSet.has(d.path);
          const dk = `cdir:${root.id}:${d.path}`;
          out.push({
            kind: "dir",
            key: dk,
            root,
            relPath: d.path,
            name: d.name,
            depth,
            expanded: !shut,
            parentKey,
            hasDirty: true,
            changeMode: true,
          });
          if (!shut) walkChanges(d, depth + 1, dk);
        }
        for (const f of dir.files) {
          const resolved = resolvedChanges.map.get(f.path);
          if (!resolved) continue;
          const fk = `cfile:${root.id}:${f.path}`;
          out.push({
            kind: "file",
            key: fk,
            root,
            relPath: f.path,
            name: basenameOf(f.path),
            depth,
            parentKey,
            statusLetter: resolved.statusLetter,
            colorStatus: resolved.colorStatus,
            changeRow: resolved,
            active: activeDocKey === `${root.id}:${f.path}`,
          });
        }
      };
      walkChanges(tree, 0, null);
      if (changes.truncated) {
        out.push({
          kind: "note",
          key: "chg-trunc",
          depth: 0,
          text: "Only the first changed files are listed.",
        });
      }
      return out;
    }

    // Normal Explorer mode
    const dirHasDirty = (relDir: string): boolean => {
      if (normalStatusMap.size === 0) return false;
      const prefix = relDir ? `${relDir}/` : "";
      for (const p of normalStatusMap.keys()) {
        if (p.startsWith(prefix)) return true;
      }
      return false;
    };

    const walkNormal = (relDir: string, depth: number, parentKey: string | null) => {
      const k = dirKey(root.id, relDir);
      const cached = dirs[cacheKeyFor(root, relDir)];
      if (!cached || (cached.loading && cached.entries.length === 0)) {
        out.push({ kind: "note", key: `load:${k}`, depth, text: "Loading…" });
        return;
      }
      if (cached.error) {
        out.push({ kind: "note", key: `err:${k}`, depth, text: cached.error, isError: true });
        return;
      }
      let added = 0;
      for (const e of cached.entries) {
        if (HIDDEN_ENTRIES.has(e.name)) continue;
        const relPath = relDir ? `${relDir}/${e.name}` : e.name;
        if (e.dir) {
          const dk = dirKey(root.id, relPath);
          const expanded = expandedSet.has(dk);
          const rowKey = `dir:${dk}`;
          out.push({
            kind: "dir",
            key: rowKey,
            root,
            relPath,
            name: e.name,
            depth,
            expanded,
            parentKey,
            hasDirty: dirHasDirty(relPath),
            dimmed: DIMMED_DIRS.has(e.name),
          });
          added++;
          if (expanded) {
            walkNormal(relPath, depth + 1, rowKey);
          }
        } else {
          const fk = `file:${root.id}:${relPath}`;
          const gitInfo = normalStatusMap.get(relPath);
          out.push({
            kind: "file",
            key: fk,
            root,
            relPath,
            name: e.name,
            depth,
            parentKey,
            statusLetter: gitInfo?.statusLetter,
            colorStatus: gitInfo?.colorStatus,
            changeRow: gitInfo,
            active: activeDocKey === `${root.id}:${relPath}`,
          });
          added++;
        }
      }
      if (added === 0) {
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

    walkNormal("", 0, null);
    return out;
  }, [
    root,
    activeTab,
    filter,
    changes.loading,
    changes.error,
    changes.truncated,
    resolvedChanges,
    effectiveChangesScope,
    foldedSet,
    normalStatusMap,
    dirs,
    cacheKeyFor,
    expandedSet,
  ]);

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

  const activateFileRow = useCallback(
    (row: Extract<FlatRow, { kind: "file" }>, pin: boolean) => {
      if (filter === "changes" && row.changeRow) {
        onOpenDiff({
          root: row.root,
          file: row.changeRow.file,
          comparison: row.changeRow.comparison,
          against: row.changeRow.against,
          branchBase: row.changeRow.comparison === "branch" ? changes.branchBase : undefined,
          pin,
        });
      } else {
        onOpenFile({ root: row.root, relPath: row.relPath, pin });
      }
    },
    [filter, changes.branchBase, onOpenDiff, onOpenFile],
  );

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
        if (cur.kind === "dir") {
          if (!cur.expanded) {
            if (cur.changeMode) toggleChangeDir(cur.relPath);
            else toggleNormalDir(dirKey(cur.root.id, cur.relPath));
          } else if (interactiveRows[curIdx + 1]) {
            focusRow(interactiveRows[curIdx + 1].key);
          }
        }
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        if (cur.kind === "dir" && cur.expanded) {
          if (cur.changeMode) toggleChangeDir(cur.relPath);
          else toggleNormalDir(dirKey(cur.root.id, cur.relPath));
        } else if (cur.parentKey) {
          focusRow(cur.parentKey);
        }
      } else if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        if (cur.kind === "dir") {
          if (cur.changeMode) toggleChangeDir(cur.relPath);
          else toggleNormalDir(dirKey(cur.root.id, cur.relPath));
        } else {
          activateFileRow(cur, e.shiftKey);
        }
      }
    },
    [interactiveRows, focusedKey, focusRow, toggleChangeDir, toggleNormalDir, activateFileRow],
  );

  return (
    <div
      className="explorer-tree"
      ref={treeRef}
      role="tree"
      aria-label={filter === "changes" ? "Changed files" : "Workspace files"}
      onKeyDown={handleTreeKeyDown}
    >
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
        const tabIndex = isFocused || (!focusedKey && row.key === interactiveRows[0]?.key) ? 0 : -1;

        if (row.kind === "dir") {
          const iconLeaf = row.name.slice(row.name.lastIndexOf("/") + 1);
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
              className={`explorer-row explorer-dir-row${row.dimmed ? " explorer-dim" : ""}`}
              style={{ "--depth": row.depth } as CSSProperties}
              title={row.relPath}
              onFocus={() => setFocusedKey(row.key)}
              onClick={() =>
                row.changeMode
                  ? toggleChangeDir(row.relPath)
                  : toggleNormalDir(dirKey(row.root.id, row.relPath))
              }
            >
              <span className={`explorer-caret${row.expanded ? " open" : ""}`} aria-hidden="true">
                ▸
              </span>
              <FileIcon name={iconLeaf} dir />
              <span className="explorer-name">{row.name}</span>
              <span className="explorer-status-slot">
                {row.hasDirty && !row.changeMode && (
                  <span className="explorer-dir-dirty" title="Contains changes" />
                )}
              </span>
            </button>
          );
        }

        const f = row.changeRow?.file;
        const showStats = filter === "changes" && f;
        const hasCounts = f && (f.added != null || f.removed != null);
        const tooltip = row.changeRow?.tooltip ?? row.relPath;

        return (
          <button
            key={row.key}
            type="button"
            role="treeitem"
            aria-level={row.depth + 1}
            aria-selected={row.active || isFocused}
            tabIndex={tabIndex}
            data-tree-key={row.key}
            className={`explorer-row explorer-file-row${row.active ? " active" : ""}${row.colorStatus ? ` git-${row.colorStatus}` : ""}`}
            style={{ "--depth": row.depth } as CSSProperties}
            title={tooltip}
            onFocus={() => setFocusedKey(row.key)}
            onClick={() => activateFileRow(row, false)}
            onDoubleClick={() => activateFileRow(row, true)}
          >
            <span className="explorer-caret-spacer" aria-hidden="true" />
            <FileIcon name={row.name.replace(/\/$/, "")} dir={row.relPath.endsWith("/")} />
            <span className="explorer-name">{row.name}</span>
            {showStats && (
              <span className="explorer-stats">
                {hasCounts ? (
                  <>
                    {f.added ? <span className="explorer-stat-add">+{f.added}</span> : null}
                    {f.removed ? <span className="explorer-stat-del">−{f.removed}</span> : null}
                  </>
                ) : (
                  <span className="explorer-stat-unknown" title="Line count unavailable">
                    —
                  </span>
                )}
              </span>
            )}
            <span className="explorer-status-slot">
              {row.statusLetter && (
                <span
                  className={`explorer-git-status${row.colorStatus ? ` cs-${row.colorStatus}` : ""}`}
                  title={row.colorStatus}
                >
                  {row.statusLetter}
                </span>
              )}
            </span>
          </button>
        );
      })}
    </div>
  );
}
