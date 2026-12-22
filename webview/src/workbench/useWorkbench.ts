import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { parseFileRef, type FileRef } from "../chat/fileRef";
import type { Project, Workspace } from "../state/useServer";
import {
  CHAT_MIN,
  EXTERNAL_ROOT_ID,
  FILES_RATIO_COLLAPSED_MIN,
  FILES_RATIO_DEFAULT,
  FILES_RATIO_MAX,
  FILES_RATIO_MIN,
  SIDEBAR_DEFAULT,
  SIDEBAR_MIN,
  activateTabInGroup,
  closeOtherTabsInGroup,
  closeTabInGroup,
  computeLayout,
  emptyEditorGroup,
  fallbackRootsFromWorkspaces,
  normalizePosixPath,
  openTabInGroup,
  pinTabInGroup,
  resolveRootForPath,
  scopeMapKey,
  setTabModeInGroup,
  type ChangesScope,
  type DiffComparison,
  type DocumentRef,
  type DocumentViewMode,
  type EditorGroup,
  type EditorScope,
  type EditorTab,
  type FileRootDescriptor,
  type FilesFilter,
  type OpenTabRequest,
  type WorkbenchLayoutMode,
} from "./model";
import {
  loadLayoutState,
  loadScopeState,
  loadSessionActiveTab,
  saveLayoutState,
  saveScopeState,
  saveSessionActiveTab,
} from "./persistence";

export interface RevealRequest {
  rootId: string;
  path: string;
  seq: number;
}

export interface PaneFocusSnapshot {
  workspacesExpanded: boolean;
  filesExpanded: boolean;
  filesDocked: boolean;
  filesFilter: FilesFilter;
}

export interface WorkbenchController {
  workspacesExpanded: boolean;
  toggleWorkspacesExpanded: () => void;
  filesExpanded: boolean;
  setFilesExpanded: (expanded: boolean) => void;
  toggleFilesExpanded: () => void;
  openFilesPane: (opts?: { changesOnly?: boolean }) => void;
  diffFocusActive: boolean;
  toggleDiffFocus: () => boolean;
  filesRatio: number;
  filesDocked: boolean;
  setFilesRatio: (ratio: number, opts?: { collapsed?: boolean }) => void;
  setFilesDocked: (docked: boolean) => void;
  resetFilesRatio: () => void;
  filesFilter: FilesFilter;
  setFilesFilter: (filter: FilesFilter) => void;
  toggleFilesFilter: () => void;
  changesScope: ChangesScope;
  setChangesScope: (scope: ChangesScope) => void;
  sidebarCollapsed: boolean;
  setSidebarCollapsed: (collapsed: boolean) => void;
  toggleSidebarCollapsed: () => void;
  layoutMode: WorkbenchLayoutMode;
  setLayoutMode: (mode: WorkbenchLayoutMode) => void;
  layout: ReturnType<typeof computeLayout>;
  chatHidden: boolean;
  roots: FileRootDescriptor[];
  activeRoot: FileRootDescriptor | null;
  rootsApiSupported: boolean;
  activeScope: EditorScope | null;
  group: EditorGroup;
  activeTab: EditorTab | null;
  quickOpenOpen: boolean;
  openQuickOpen: () => void;
  closeQuickOpen: () => void;
  revealRequest: RevealRequest | null;
  revealInExplorer: (rootId: string, relPath: string) => void;
  openDocument: (req: OpenTabRequest) => void;
  openDiff: (params: {
    rootId: string;
    path: string;
    oldPath?: string;
    comparison: DiffComparison;
    against?: string;
    branchBase?: string | null;
    sourceWsId: string;
    rootLabel?: string;
    pin?: boolean;
  }) => void;
  openFileRef: (sourceWsId: string, ref: FileRef, opts?: { pin?: boolean }) => void;
  fileOpener: (wsId: string) => (ref: string) => void;
  activateTab: (tabId: string) => void;
  pinTab: (tabId: string) => void;
  closeTab: (tabId: string) => void;
  closeOtherTabs: (tabId: string) => void;
  setTabMode: (tabId: string, mode: DocumentViewMode) => void;
  setExpandedDirectories: (dirs: string[]) => void;
  onSidebarResizeStart: (e: React.PointerEvent) => void;
  onChatResizeStart: (e: React.PointerEvent) => void;
  adjustSidebarWidth: (delta: number) => void;
  adjustChatWidth: (delta: number) => void;
  resetSidebarWidth: () => void;
  resetChatWidth: () => void;
  revealComposer: () => void;
  diffRefreshSeq: number;
  bumpDiffRefresh: () => void;
  knownFilesByRoot: React.RefObject<Map<string, Set<string>>>;
  rememberKnownFiles: (rootId: string, paths: string[]) => void;
}

export function useWorkbench(params: {
  activeWs: Workspace | undefined;
  activeProject: Project | undefined;
  workspaces: Workspace[];
  boardOpen: boolean;
  sidebarOpen: boolean;
  openSidebarOverlay: () => void;
  closeMobileDrawer: () => void;
  toggleSidebarOverlay: () => void;
}): WorkbenchController {
  const {
    activeWs,
    activeProject,
    workspaces,
    boardOpen,
    sidebarOpen,
    openSidebarOverlay,
    closeMobileDrawer,
    toggleSidebarOverlay,
  } = params;
  const activeWsId = activeWs?.id ?? null;

  const initialLayout = useMemo(() => loadLayoutState(), []);
  const [paneState, setPaneState] = useState<{
    workspacesExpanded: boolean;
    filesExpanded: boolean;
    filesRatio: number;
    filesDocked: boolean;
    filesFilter: FilesFilter;
  }>(() => ({
    workspacesExpanded: initialLayout.workspacesExpanded,
    filesExpanded: initialLayout.filesExpanded,
    filesRatio: initialLayout.filesRatio,
    filesDocked: initialLayout.filesDocked,
    filesFilter: initialLayout.filesFilter,
  }));
  const { workspacesExpanded, filesExpanded, filesRatio, filesDocked, filesFilter } = paneState;
  const paneStateRef = useRef(paneState);
  paneStateRef.current = paneState;
  const [diffFocusSnapshot, setDiffFocusSnapshot] = useState<PaneFocusSnapshot | null>(null);
  const diffFocusRef = useRef<PaneFocusSnapshot | null>(null);
  const [changesScope, setChangesScopeState] = useState<ChangesScope>(initialLayout.changesScope);
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(initialLayout.sidebarCollapsed);
  const [sidebarWidth, setSidebarWidth] = useState<number>(initialLayout.sidebarWidth);
  const [chatWidth, setChatWidth] = useState<number | null>(initialLayout.chatWidth);
  const [layoutMode, setLayoutModeState] = useState<WorkbenchLayoutMode>(initialLayout.layoutMode);
  const [quickOpenOpen, setQuickOpenOpen] = useState(false);
  const [workbenchEngaged, setWorkbenchEngaged] = useState(
    () => initialLayout.layoutMode !== "chat" || initialLayout.filesExpanded,
  );
  const [revealRequest, setRevealRequest] = useState<RevealRequest | null>(null);
  const [diffRefreshSeq, setDiffRefreshSeq] = useState(0);
  const bumpDiffRefresh = useCallback(() => setDiffRefreshSeq((n) => n + 1), []);
  const revealSeqRef = useRef(0);

  // Engage workbench automatically whenever Files becomes expanded (e.g. via
  // collapsing Workspaces or toggling Changes), without nested setState calls.
  useEffect(() => {
    if (filesExpanded) setWorkbenchEngaged(true);
  }, [filesExpanded]);

  const [viewport, setViewport] = useState(() => ({
    width: window.innerWidth,
    height: window.innerHeight,
  }));
  useEffect(() => {
    const onResize = () => setViewport({ width: window.innerWidth, height: window.innerHeight });
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  // Persist layout metadata whenever it changes.
  useEffect(() => {
    saveLayoutState({
      sidebarWidth,
      chatWidth,
      sidebarCollapsed,
      layoutMode,
      workspacesExpanded,
      filesExpanded,
      filesRatio,
      filesDocked,
      filesFilter,
      changesScope,
    });
  }, [
    sidebarWidth,
    chatWidth,
    sidebarCollapsed,
    layoutMode,
    workspacesExpanded,
    filesExpanded,
    filesRatio,
    filesDocked,
    filesFilter,
    changesScope,
  ]);

  // Fallback roots synthesized deterministically from workspace list.
  // Keyed on a structural string so streaming messages / ticks never create new
  // root object references or trigger spurious file/diff refetches.
  const fallbackSpec = JSON.stringify({
    activeId: activeWs?.id ?? null,
    activeProjectId: activeWs?.projectLink?.projectId ?? null,
    items: activeWs
      ? (activeWs.projectLink?.projectId
          ? workspaces.filter(
              (w) =>
                w.projectLink?.projectId === activeWs.projectLink!.projectId &&
                (w.archivedAt == null || w.id === activeWs.id),
            )
          : [activeWs]
        ).map((w) => ({
          id: w.id,
          cwd: w.cwd,
          branch: w.git?.branch ?? null,
        }))
      : [],
  });

  const fallbackRoots = useMemo(() => {
    const parsed = JSON.parse(fallbackSpec) as {
      activeId: string | null;
      activeProjectId: string | null;
      items: Array<{ id: string; cwd: string; branch: string | null }>;
    };
    if (!parsed.activeId || parsed.items.length === 0) return [];
    const synthetic = parsed.items.map(
      (item) =>
        ({
          id: item.id,
          cwd: item.cwd,
          git: item.branch ? { branch: item.branch, dirty: 0, ahead: 0, behind: 0 } : null,
          projectLink: parsed.activeProjectId
            ? { projectId: parsed.activeProjectId, role: "worker" as const }
            : undefined,
        }) as Workspace,
    );
    const activeSynthetic = synthetic.find((w) => w.id === parsed.activeId);
    return fallbackRootsFromWorkspaces(activeSynthetic, synthetic);
  }, [fallbackSpec]);

  // Server-authorized roots per workspace (with graceful fallback when running
  // against an older backend lacking GET /api/files/roots).
  const [serverRoots, setServerRoots] = useState<{
    wsId: string;
    roots: FileRootDescriptor[];
    activeRootId: string | null;
  } | null>(null);
  const [rootsApiSupported, setRootsApiSupported] = useState(false);
  const [rootsSettledForWs, setRootsSettledForWs] = useState<string | null>(null);

  const rootsKey = useMemo(
    () => fallbackRoots.map((r) => `${r.path}\0${r.branch ?? ""}`).join("\n"),
    [fallbackRoots],
  );

  // Only query /api/files/roots once the user actually engages the workbench
  // (Explorer, Changes, Quick Open, or opening a document) so fresh Chat-only
  // boots perform zero extra workbench network requests.
  useEffect(() => {
    if (!activeWsId || !workbenchEngaged) {
      return;
    }
    let cancelled = false;
    fetch(`api/files/roots?ws=${encodeURIComponent(activeWsId)}`)
      .then(async (res) => {
        if (cancelled) return;
        if (!res.ok) {
          if (res.status === 404) setRootsApiSupported(false);
          setRootsSettledForWs(activeWsId);
          return;
        }
        const body = (await res.json()) as {
          roots?: FileRootDescriptor[];
          activeRootId?: string | null;
        };
        if (cancelled) return;
        if (!Array.isArray(body.roots)) {
          setRootsSettledForWs(activeWsId);
          return;
        }
        setRootsApiSupported(true);
        setServerRoots({
          wsId: activeWsId,
          roots: body.roots,
          activeRootId: body.activeRootId ?? body.roots[0]?.id ?? null,
        });
        setRootsSettledForWs(activeWsId);
      })
      .catch(() => {
        // Offline or legacy backend: fall back quietly to workspace-derived roots.
        if (!cancelled) setRootsSettledForWs(activeWsId);
      });
    return () => {
      cancelled = true;
    };
  }, [activeWsId, rootsKey, workbenchEngaged]);

  // Freeze root ordering per project/workspace so streaming agents never jump folders.
  // Keep server roots active across sibling workspaces already authorized in the
  // same root set so switching sessions in one checkout never flickers through fallback.
  const rootOrderRef = useRef<Map<string, string[]>>(new Map());
  const serverRootsMatchesActive =
    !!serverRoots &&
    serverRoots.roots.length > 0 &&
    (serverRoots.wsId === activeWsId ||
      (!!activeWsId && serverRoots.roots.some((r) => r.workspaceIds.includes(activeWsId))));
  const rawRoots = serverRootsMatchesActive ? serverRoots.roots : fallbackRoots;

  const roots = useMemo(() => {
    const bucket = activeProject?.id ?? activeWsId ?? "_";
    const order = rootOrderRef.current.get(bucket) ?? [];
    const nextOrder = order.slice();
    for (const r of rawRoots) {
      if (!nextOrder.includes(r.path)) nextOrder.push(r.path);
    }
    rootOrderRef.current.set(bucket, nextOrder);
    const rank = new Map(nextOrder.map((p, i) => [p, i]));
    return [...rawRoots].sort((a, b) => (rank.get(a.path) ?? 999) - (rank.get(b.path) ?? 999));
  }, [rawRoots, activeProject?.id, activeWsId]);

  const activeRoot = useMemo(() => {
    if (!roots.length) return null;
    if (serverRoots && serverRoots.wsId === activeWsId && serverRoots.activeRootId) {
      const hit = roots.find((r) => r.id === serverRoots.activeRootId);
      if (hit) return hit;
    }
    if (activeWsId) {
      const owned = roots.find((r) => r.workspaceIds.includes(activeWsId));
      if (owned) return owned;
    }
    return roots[0] ?? null;
  }, [roots, serverRoots, activeWsId]);

  const activeProjectId = activeProject?.id;
  const activeWsHostId = activeWs?.hostId || "local";
  const activeRootId = activeRoot?.id ?? null;

  const activeScope = useMemo<EditorScope | null>(() => {
    if (!activeWsId || !activeRootId) return null;
    return {
      hostId: activeWsHostId,
      ...(activeProjectId && { projectId: activeProjectId }),
      rootId: activeRootId,
    };
  }, [activeWsId, activeWsHostId, activeProjectId, activeRootId]);

  const activeScopeKey = activeScope ? scopeMapKey(activeScope) : null;

  // Per-checkout tab groups, lazily hydrated from localStorage.
  const [groups, setGroups] = useState<Record<string, EditorGroup>>({});
  const sessionTabsRef = useRef<Record<string, string | null>>({});

  const group = useMemo(() => {
    if (!activeScope || !activeScopeKey) return emptyEditorGroup();
    return groups[activeScopeKey] ?? loadScopeState(activeScope);
  }, [activeScope, activeScopeKey, groups]);

  // Ensure scope state is materialized, merge any temporary fallback-scope
  // tabs onto persisted server scope state without losing saved pinned tabs,
  // and restore per-session preferred active tabs once the real scope resolves.
  const prevWsIdRef = useRef<string | null>(activeWsId);
  const prevScopeKeyRef = useRef<string | null>(activeScopeKey);
  const pendingSessionRestoreRef = useRef<string | null>(null);
  useEffect(() => {
    if (!activeScope || !activeScopeKey || !activeWsId) return;
    const prevWsId = prevWsIdRef.current;
    const isInitialHydration = prevWsId === null;
    const switchedSession = prevWsId !== null && prevWsId !== activeWsId;
    const prevScopeKey = prevScopeKeyRef.current;
    prevWsIdRef.current = activeWsId;
    prevScopeKeyRef.current = activeScopeKey;
    if (isInitialHydration || switchedSession) pendingSessionRestoreRef.current = activeWsId;

    const isServerScope = !activeScope.rootId.startsWith("local-");

    setGroups((prev) => {
      let current = prev[activeScopeKey] ?? loadScopeState(activeScope);
      const migratingFromFallback =
        !switchedSession &&
        prevScopeKey &&
        prevScopeKey !== activeScopeKey &&
        prevScopeKey.includes(":local-") &&
        isServerScope &&
        prev[prevScopeKey];

      if (migratingFromFallback) {
        const oldGroup = prev[prevScopeKey];
        const fallbackIdToPath = new Map(fallbackRoots.map((r) => [r.id, r.path]));
        const remapDir = (d: string): string => {
          const cut = d.indexOf(":");
          if (cut < 0) return d;
          const oldId = d.slice(0, cut);
          const rel = d.slice(cut + 1);
          const fbPath = fallbackIdToPath.get(oldId);
          if (!fbPath) return d;
          const abs = rel ? `${fbPath}/${rel}` : fbPath;
          const matched = resolveRootForPath(abs, roots);
          if (!matched) return d;
          return `${matched.root.id}:${matched.relPath === "." ? "" : matched.relPath}`;
        };
        const remapTab = (t: EditorTab): EditorTab => {
          const fbPath = fallbackIdToPath.get(t.document.rootId);
          const abs = t.document.absPath ?? (fbPath ? `${fbPath}/${t.document.path}` : undefined);
          const matched = abs ? resolveRootForPath(abs, roots) : null;
          if (!matched || matched.relPath === ".") return t;
          const nextRootId = matched.root.id;
          const nextPath = matched.relPath;
          const nextId =
            t.kind === "diff"
              ? `diff:${t.comparison ?? "branch"}:${nextRootId}:${nextPath}`
              : `${nextRootId}:${nextPath}`;
          return {
            ...t,
            id: nextId,
            document: {
              ...t.document,
              rootId: nextRootId,
              path: nextPath,
              absPath: abs,
              rootLabel: matched.root.label,
              external: false,
              crossWorktree: nextRootId !== activeScope.rootId,
            },
          };
        };

        let merged = current;
        let lastMigratedActiveId: string | null = null;
        for (const oldTab of oldGroup.tabs) {
          const remapped = remapTab(oldTab);
          merged = openTabInGroup(merged, {
            document: remapped.document,
            kind: remapped.kind,
            mode: remapped.mode,
            pin: remapped.pinned,
            comparison: remapped.comparison,
            oldPath: remapped.oldPath,
            against: remapped.against,
            line: remapped.line,
            endLine: remapped.endLine,
          });
          if (oldTab.id === oldGroup.activeTabId) lastMigratedActiveId = remapped.id;
        }
        if (lastMigratedActiveId && merged.tabs.some((t) => t.id === lastMigratedActiveId)) {
          merged = activateTabInGroup(merged, lastMigratedActiveId);
        }
        const mergedDirs = Array.from(
          new Set([...merged.expandedDirectories, ...oldGroup.expandedDirectories.map(remapDir)]),
        );
        current = { ...merged, expandedDirectories: mergedDirs };
        if (oldGroup.tabs.some((t) => t.pinned) || oldGroup.expandedDirectories.length > 0) {
          saveScopeState(activeScope, current);
        }
      }

      let next = current;
      if (pendingSessionRestoreRef.current === activeWsId) {
        const preferred =
          activeWsId in sessionTabsRef.current
            ? sessionTabsRef.current[activeWsId]
            : loadSessionActiveTab(activeWsId);
        if (preferred && current.tabs.some((t) => t.id === preferred)) {
          next = activateTabInGroup(current, preferred);
          pendingSessionRestoreRef.current = null;
        } else if (isServerScope || !workbenchEngaged) {
          pendingSessionRestoreRef.current = null;
        }
      }

      if (prev[activeScopeKey] === next) return prev;
      return { ...prev, [activeScopeKey]: next };
    });

    // Switching sessions always reveals destination Chat, restoring Split when appropriate.
    if (switchedSession) {
      setLayoutModeState((cur) => {
        if (cur !== "editor") return cur;
        const current = groups[activeScopeKey] ?? loadScopeState(activeScope);
        return current.tabs.length > 0 ? "split" : "chat";
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- intentionally runs when active workspace or checkout scope changes
  }, [activeWsId, activeScopeKey]);

  const updateActiveGroup = useCallback(
    (updater: (g: EditorGroup) => EditorGroup, opts?: { autoCloseEmpty?: boolean }) => {
      if (!activeScope || !activeScopeKey) return;
      setGroups((prev) => {
        const cur = prev[activeScopeKey] ?? loadScopeState(activeScope);
        const next = updater(cur);
        if (next === cur) return prev;
        saveScopeState(activeScope, next);
        if (activeWsId) {
          sessionTabsRef.current[activeWsId] = next.activeTabId;
          saveSessionActiveTab(activeWsId, next.activeTabId);
        }
        if (opts?.autoCloseEmpty && next.tabs.length === 0) {
          setLayoutModeState("chat");
        }
        return { ...prev, [activeScopeKey]: next };
      });
    },
    [activeScope, activeScopeKey, activeWsId],
  );

  const activeTab = useMemo(
    () => (group.activeTabId ? (group.tabs.find((t) => t.id === group.activeTabId) ?? null) : null),
    [group.tabs, group.activeTabId],
  );

  const layout = useMemo(
    () =>
      computeLayout({
        viewportWidth: viewport.width,
        viewportHeight: viewport.height,
        layoutMode,
        hasActiveTab: !!activeTab,
        sidebarCollapsed,
        sidebarWidth,
        chatWidth,
      }),
    [
      viewport.width,
      viewport.height,
      layoutMode,
      activeTab,
      sidebarCollapsed,
      sidebarWidth,
      chatWidth,
    ],
  );

  // Hold mark_seen while a persisted document layout (mobile, narrow, or Editor-only)
  // is still awaiting canonical /api/files/roots hydration so unread messages aren't
  // silently marked read before the restored document covers Chat.
  const awaitingCanonicalScope =
    Boolean(activeWsId) &&
    workbenchEngaged &&
    !serverRootsMatchesActive &&
    rootsSettledForWs !== activeWsId;
  const restoringHiddenChat =
    awaitingCanonicalScope &&
    layoutMode !== "chat" &&
    !activeTab &&
    (layout.isPhone || !layout.canSplit || layoutMode === "editor");

  const chatHidden = boardOpen || !layout.showChat || restoringHiddenChat;

  const setFilesExpanded = useCallback((expanded: boolean) => {
    setPaneState((prev) => ({
      ...prev,
      filesExpanded: expanded,
      filesDocked: false,
      filesRatio: expanded
        ? Math.max(FILES_RATIO_MIN, Math.min(FILES_RATIO_MAX, prev.filesRatio))
        : prev.filesRatio,
    }));
  }, []);

  const toggleWorkspacesExpanded = useCallback(() => {
    if (!paneStateRef.current.workspacesExpanded && diffFocusRef.current) {
      diffFocusRef.current = null;
      setDiffFocusSnapshot(null);
    }
    setPaneState((prev) => ({
      ...prev,
      workspacesExpanded: !prev.workspacesExpanded,
    }));
  }, []);

  const toggleFilesExpanded = useCallback(() => {
    setPaneState((prev) => {
      const nextExpanded = !prev.filesExpanded;
      return {
        ...prev,
        filesExpanded: nextExpanded,
        filesDocked: false,
        filesRatio: nextExpanded
          ? Math.max(FILES_RATIO_MIN, Math.min(FILES_RATIO_MAX, prev.filesRatio))
          : prev.filesRatio,
      };
    });
  }, []);

  const openFilesPane = useCallback((opts?: { changesOnly?: boolean }) => {
    setWorkbenchEngaged(true);
    setSidebarCollapsed(false);
    setPaneState((prev) => ({
      ...prev,
      filesExpanded: true,
      filesDocked: false,
      filesRatio: Math.max(FILES_RATIO_MIN, Math.min(FILES_RATIO_MAX, prev.filesRatio)),
      filesFilter:
        opts?.changesOnly !== undefined ? (opts.changesOnly ? "changes" : "all") : prev.filesFilter,
    }));
  }, []);

  const toggleDiffFocus = useCallback((): boolean => {
    const saved = diffFocusRef.current;
    if (saved) {
      diffFocusRef.current = null;
      setDiffFocusSnapshot(null);
      setPaneState((prev) => ({
        ...prev,
        workspacesExpanded: saved.workspacesExpanded,
        filesExpanded: saved.filesExpanded,
        filesDocked: saved.filesDocked,
        filesFilter: saved.filesFilter,
      }));
      return false;
    }
    const cur = paneStateRef.current;
    const snap: PaneFocusSnapshot = {
      workspacesExpanded: cur.workspacesExpanded,
      filesExpanded: cur.filesExpanded,
      filesDocked: cur.filesDocked,
      filesFilter: cur.filesFilter,
    };
    diffFocusRef.current = snap;
    setDiffFocusSnapshot(snap);
    setWorkbenchEngaged(true);
    setSidebarCollapsed(false);
    setPaneState((prev) => ({
      ...prev,
      workspacesExpanded: false,
      filesExpanded: true,
      filesDocked: false,
      filesFilter: "changes",
      filesRatio: Math.max(FILES_RATIO_MIN, Math.min(FILES_RATIO_MAX, prev.filesRatio)),
    }));
    return true;
  }, []);

  const setFilesRatio = useCallback((ratio: number, opts?: { collapsed?: boolean }) => {
    setPaneState((prev) => {
      const min = opts?.collapsed ? FILES_RATIO_COLLAPSED_MIN : FILES_RATIO_MIN;
      return {
        ...prev,
        filesDocked: false,
        filesRatio: Math.min(FILES_RATIO_MAX, Math.max(min, ratio)),
      };
    });
  }, []);

  const setFilesDocked = useCallback((docked: boolean) => {
    setPaneState((prev) => (prev.filesExpanded ? prev : { ...prev, filesDocked: docked }));
  }, []);

  const resetFilesRatio = useCallback(() => {
    setPaneState((prev) =>
      prev.filesExpanded
        ? { ...prev, filesDocked: false, filesRatio: FILES_RATIO_DEFAULT }
        : prev.filesDocked
          ? { ...prev, filesDocked: false, filesRatio: FILES_RATIO_DEFAULT }
          : { ...prev, filesDocked: true },
    );
  }, []);

  const setFilesFilter = useCallback((filter: FilesFilter) => {
    setPaneState((prev) => {
      const nextExpanded = filter === "changes" ? true : prev.filesExpanded;
      return {
        ...prev,
        filesExpanded: nextExpanded,
        filesDocked: nextExpanded ? false : prev.filesDocked,
        filesRatio: nextExpanded
          ? Math.max(FILES_RATIO_MIN, Math.min(FILES_RATIO_MAX, prev.filesRatio))
          : prev.filesRatio,
        filesFilter: filter,
      };
    });
  }, []);

  const toggleFilesFilter = useCallback(() => {
    setPaneState((prev) => {
      if (!prev.filesExpanded) {
        // One-click path from collapsed Files: expand directly into Changes mode.
        return {
          ...prev,
          filesExpanded: true,
          filesDocked: false,
          filesRatio: Math.max(FILES_RATIO_MIN, Math.min(FILES_RATIO_MAX, prev.filesRatio)),
          filesFilter: "changes",
        };
      }
      return { ...prev, filesFilter: prev.filesFilter === "changes" ? "all" : "changes" };
    });
  }, []);

  const setChangesScope = useCallback((scope: ChangesScope) => {
    setWorkbenchEngaged(true);
    setChangesScopeState(scope);
  }, []);

  const toggleSidebarCollapsed = useCallback(() => {
    setSidebarCollapsed((c) => !c);
  }, []);

  const setLayoutMode = useCallback(
    (mode: WorkbenchLayoutMode) => {
      if (mode !== "chat" && !activeTab) return;
      setLayoutModeState(mode);
    },
    [activeTab],
  );

  const openDocument = useCallback(
    (req: OpenTabRequest) => {
      setWorkbenchEngaged(true);
      updateActiveGroup((g) => openTabInGroup(g, req));
      setLayoutModeState((cur) => (cur === "chat" ? "split" : cur));
      closeMobileDrawer();
    },
    [updateActiveGroup, closeMobileDrawer],
  );

  const openDiff = useCallback(
    (p: {
      rootId: string;
      path: string;
      oldPath?: string;
      comparison: DiffComparison;
      against?: string;
      branchBase?: string | null;
      sourceWsId: string;
      rootLabel?: string;
      pin?: boolean;
    }) => {
      const rootObj = roots.find((r) => r.id === p.rootId);
      const doc: DocumentRef = {
        rootId: p.rootId,
        path: p.path,
        sourceWsId: p.sourceWsId,
        absPath: rootObj ? `${rootObj.path}/${p.path}` : undefined,
        rootLabel: p.rootLabel ?? rootObj?.label,
        crossWorktree: !!activeRoot && p.rootId !== activeRoot.id,
      };
      openDocument({
        document: doc,
        kind: "diff",
        comparison: p.comparison,
        oldPath: p.oldPath,
        against: p.against,
        branchBase: p.branchBase,
        pin: p.pin,
      });
    },
    [roots, activeRoot, openDocument],
  );

  const workspacesRef = useRef(workspaces);
  workspacesRef.current = workspaces;
  const rootsRef = useRef(roots);
  rootsRef.current = roots;
  const activeRootRef = useRef(activeRoot);
  activeRootRef.current = activeRoot;

  const openFileRef = useCallback(
    (sourceWsId: string, ref: FileRef, opts?: { pin?: boolean }) => {
      const senderWs = workspacesRef.current.find((w) => w.id === sourceWsId);
      const rawPath = ref.path.trim();
      const isNoteRef = /^notes(\/|$)/.test(rawPath);
      const isHomeRef = rawPath === "~" || rawPath.startsWith("~/");
      const currentRoots = rootsRef.current;
      const curActiveRoot = activeRootRef.current;

      let doc: DocumentRef;
      if (isNoteRef || isHomeRef) {
        doc = {
          rootId: EXTERNAL_ROOT_ID,
          path: rawPath,
          sourceWsId,
          external: true,
        };
      } else {
        const abs = rawPath.startsWith("/")
          ? rawPath
          : senderWs
            ? normalizePosixPath(senderWs.cwd, rawPath)
            : rawPath;
        const matched = abs.startsWith("/") ? resolveRootForPath(abs, currentRoots) : null;
        if (matched && matched.relPath !== ".") {
          doc = {
            rootId: matched.root.id,
            path: matched.relPath,
            sourceWsId,
            absPath: abs,
            rootLabel: matched.root.label,
            external: false,
            crossWorktree: !!curActiveRoot && matched.root.id !== curActiveRoot.id,
          };
        } else {
          doc = {
            rootId: EXTERNAL_ROOT_ID,
            path: abs.startsWith("/") ? abs : rawPath,
            sourceWsId,
            absPath: abs.startsWith("/") ? abs : undefined,
            external: true,
          };
        }
      }

      openDocument({
        document: doc,
        line: ref.line,
        endLine: ref.endLine,
        pin: opts?.pin,
      });
    },
    [openDocument],
  );

  // Opens a file reference clicked in Chat without switching sidebar away from Sessions.
  const fileOpener = useMemo(() => {
    const byWs = new Map<string, (raw: string) => void>();
    return (wsId: string) => {
      let fn = byWs.get(wsId);
      if (!fn) {
        fn = (raw: string) => openFileRef(wsId, parseFileRef(raw) ?? { path: raw });
        byWs.set(wsId, fn);
      }
      return fn;
    };
  }, [openFileRef]);

  const activateTab = useCallback(
    (tabId: string) => {
      updateActiveGroup((g) => activateTabInGroup(g, tabId));
      setLayoutModeState((cur) => (cur === "chat" ? "split" : cur));
    },
    [updateActiveGroup],
  );

  const pinTab = useCallback(
    (tabId: string) => updateActiveGroup((g) => pinTabInGroup(g, tabId)),
    [updateActiveGroup],
  );

  const closeTab = useCallback(
    (tabId: string) =>
      updateActiveGroup((g) => closeTabInGroup(g, tabId), { autoCloseEmpty: true }),
    [updateActiveGroup],
  );

  const closeOtherTabs = useCallback(
    (tabId: string) => updateActiveGroup((g) => closeOtherTabsInGroup(g, tabId)),
    [updateActiveGroup],
  );

  const setTabMode = useCallback(
    (tabId: string, mode: DocumentViewMode) =>
      updateActiveGroup((g) => setTabModeInGroup(g, tabId, mode)),
    [updateActiveGroup],
  );

  const setExpandedDirectories = useCallback(
    (dirs: string[]) => updateActiveGroup((g) => ({ ...g, expandedDirectories: dirs })),
    [updateActiveGroup],
  );

  const revealInExplorer = useCallback(
    (rootId: string, relPath: string) => {
      setWorkbenchEngaged(true);
      setSidebarCollapsed(false);
      setPaneState((prev) => ({
        ...prev,
        filesExpanded: true,
        filesDocked: false,
        filesRatio: Math.max(FILES_RATIO_MIN, Math.min(FILES_RATIO_MAX, prev.filesRatio)),
        filesFilter: "all",
      }));
      if (layoutRef.current.sidebarOverlay) openSidebarOverlay();
      setRevealRequest({ rootId, path: relPath, seq: ++revealSeqRef.current });
    },
    [openSidebarOverlay],
  );

  const openQuickOpen = useCallback(() => {
    if (!activeWsId) return;
    setWorkbenchEngaged(true);
    setQuickOpenOpen(true);
  }, [activeWsId]);
  const closeQuickOpen = useCallback(() => setQuickOpenOpen(false), []);

  // Resize handles (pointer drag + keyboard + double-click reset).
  const layoutRef = useRef(layout);
  layoutRef.current = layout;

  const onSidebarResizeStart = useCallback((e: React.PointerEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = layoutRef.current.sidebarWidth;
    const onMove = (ev: PointerEvent) => {
      const maxW = layoutRef.current.maxSidebarWidth;
      const next = Math.round(Math.min(maxW, Math.max(SIDEBAR_MIN, startW + ev.clientX - startX)));
      setSidebarWidth(next);
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    };
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  }, []);

  const onChatResizeStart = useCallback((e: React.PointerEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const startChatW = layoutRef.current.chatWidth;
    const onMove = (ev: PointerEvent) => {
      const maxChat = layoutRef.current.maxChatWidth;
      const next = Math.round(
        Math.min(maxChat, Math.max(CHAT_MIN, startChatW + (startX - ev.clientX))),
      );
      setChatWidth(next);
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    };
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  }, []);

  const adjustSidebarWidth = useCallback((delta: number) => {
    setSidebarWidth((w) =>
      Math.round(Math.min(layoutRef.current.maxSidebarWidth, Math.max(SIDEBAR_MIN, w + delta))),
    );
  }, []);

  const adjustChatWidth = useCallback((delta: number) => {
    setChatWidth((cur) => {
      const base = cur ?? layoutRef.current.chatWidth;
      return Math.round(Math.min(layoutRef.current.maxChatWidth, Math.max(CHAT_MIN, base + delta)));
    });
  }, []);

  const resetSidebarWidth = useCallback(() => setSidebarWidth(SIDEBAR_DEFAULT), []);
  const resetChatWidth = useCallback(() => setChatWidth(null), []);

  const revealComposer = useCallback(() => {
    if (layoutRef.current.isPhone || !layoutRef.current.canSplit) {
      setLayoutModeState("chat");
    } else if (layoutRef.current.effectiveMode === "editor") {
      setLayoutModeState("split");
    }
  }, []);

  // Known files cache populated by Explorer so Quick Open has an instant
  // fallback even if previewed against a backend lacking /api/files/list.
  const knownFilesByRoot = useRef<Map<string, Set<string>>>(new Map());
  const rememberKnownFiles = useCallback((rootId: string, paths: string[]) => {
    let set = knownFilesByRoot.current.get(rootId);
    if (!set) {
      set = new Set();
      knownFilesByRoot.current.set(rootId, set);
    }
    for (const p of paths) set.add(p);
  }, []);

  // Global keyboard shortcuts: Cmd/Ctrl+P, Cmd/Ctrl+K, Cmd/Ctrl+B, Alt+W, Esc.
  const activeTabRef = useRef(activeTab);
  activeTabRef.current = activeTab;
  const sidebarOpenRef = useRef(sidebarOpen);
  sidebarOpenRef.current = sidebarOpen;
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.defaultPrevented) return;
      const mod = e.metaKey || e.ctrlKey;
      if (
        mod &&
        !e.altKey &&
        !e.shiftKey &&
        (e.key === "p" || e.key === "P" || e.key === "k" || e.key === "K")
      ) {
        if (!activeWsId) return;
        e.preventDefault();
        setWorkbenchEngaged(true);
        setQuickOpenOpen((open) => !open);
        return;
      }
      if (mod && !e.altKey && !e.shiftKey && (e.key === "b" || e.key === "B")) {
        e.preventDefault();
        if (layoutRef.current.sidebarOverlay) {
          toggleSidebarOverlay();
        } else {
          setSidebarCollapsed((c) => !c);
        }
        return;
      }
      if (e.altKey && !mod && (e.key === "w" || e.key === "W")) {
        const tab = activeTabRef.current;
        if (tab && layoutRef.current.showEditor) {
          e.preventDefault();
          closeTab(tab.id);
        }
        return;
      }
      if (e.key === "Escape") {
        if (quickOpenOpen) {
          e.preventDefault();
          setQuickOpenOpen(false);
          return;
        }
        if (
          layoutRef.current.sidebarOverlay &&
          sidebarOpenRef.current &&
          !document.querySelector(
            ".dialog-overlay, .anchored-menu, .wb-context-menu, .status-popover",
          )
        ) {
          e.preventDefault();
          closeMobileDrawer();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [activeWsId, closeTab, quickOpenOpen, toggleSidebarOverlay, closeMobileDrawer]);

  return {
    workspacesExpanded,
    toggleWorkspacesExpanded,
    filesExpanded,
    setFilesExpanded,
    toggleFilesExpanded,
    openFilesPane,
    diffFocusActive: diffFocusSnapshot !== null,
    toggleDiffFocus,
    filesRatio,
    filesDocked,
    setFilesRatio,
    setFilesDocked,
    resetFilesRatio,
    filesFilter,
    setFilesFilter,
    toggleFilesFilter,
    changesScope,
    setChangesScope,
    sidebarCollapsed,
    setSidebarCollapsed,
    toggleSidebarCollapsed,
    layoutMode,
    setLayoutMode,
    layout,
    chatHidden,
    roots,
    activeRoot,
    rootsApiSupported,
    activeScope,
    group,
    activeTab,
    quickOpenOpen,
    openQuickOpen,
    closeQuickOpen,
    revealRequest,
    revealInExplorer,
    openDocument,
    openDiff,
    openFileRef,
    fileOpener,
    activateTab,
    pinTab,
    closeTab,
    closeOtherTabs,
    setTabMode,
    setExpandedDirectories,
    onSidebarResizeStart,
    onChatResizeStart,
    adjustSidebarWidth,
    adjustChatWidth,
    resetSidebarWidth,
    resetChatWidth,
    revealComposer,
    diffRefreshSeq,
    bumpDiffRefresh,
    knownFilesByRoot,
    rememberKnownFiles,
  };
}
