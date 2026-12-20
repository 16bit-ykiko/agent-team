import {
  FILES_RATIO_COLLAPSED_MIN,
  FILES_RATIO_DEFAULT,
  FILES_RATIO_MAX,
  FILES_RATIO_MIN,
  SIDEBAR_DEFAULT,
  emptyEditorGroup,
  scopeStorageKey,
  type ChangesScope,
  type EditorGroup,
  type EditorScope,
  type EditorTab,
  type FilesFilter,
  type WorkbenchLayoutMode,
} from "./model";

const LAYOUT_KEY = "workbench:v1:layout";
const SESSION_PREFIX = "workbench:v1:session:";

export interface PersistedLayout {
  sidebarWidth: number;
  chatWidth: number | null;
  sidebarCollapsed: boolean;
  layoutMode: WorkbenchLayoutMode;
  workspacesExpanded: boolean;
  filesExpanded: boolean;
  filesRatio: number;
  filesDocked: boolean;
  filesFilter: FilesFilter;
  changesScope: ChangesScope;
}

export interface PersistedScopeState {
  tabs: EditorTab[];
  activeTabId: string | null;
  expandedDirectories: string[];
}

export interface PersistedSessionState {
  activeTabId: string | null;
}

function readJson<T>(key: string): T | null {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function writeJson(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Private browsing or quota full: keep in memory for the session.
  }
}

export function loadLayoutState(): PersistedLayout {
  const raw = readJson<Partial<PersistedLayout>>(LAYOUT_KEY);
  const sidebarWidth =
    typeof raw?.sidebarWidth === "number" && Number.isFinite(raw.sidebarWidth)
      ? raw.sidebarWidth
      : SIDEBAR_DEFAULT;
  const chatWidth =
    typeof raw?.chatWidth === "number" && Number.isFinite(raw.chatWidth) ? raw.chatWidth : null;
  const layoutMode: WorkbenchLayoutMode =
    raw?.layoutMode === "split" || raw?.layoutMode === "editor" ? raw.layoutMode : "chat";
  const filesExpanded = Boolean(raw?.filesExpanded);
  const workspacesExpanded =
    typeof raw?.workspacesExpanded === "boolean" ? raw.workspacesExpanded : true;
  const minRatio = filesExpanded ? FILES_RATIO_MIN : FILES_RATIO_COLLAPSED_MIN;
  const filesRatio =
    typeof raw?.filesRatio === "number" && Number.isFinite(raw.filesRatio)
      ? Math.min(FILES_RATIO_MAX, Math.max(minRatio, raw.filesRatio))
      : FILES_RATIO_DEFAULT;
  const filesDocked = filesExpanded
    ? false
    : typeof raw?.filesDocked === "boolean"
      ? raw.filesDocked
      : Math.abs(filesRatio - FILES_RATIO_DEFAULT) < 0.001;
  const filesFilter: FilesFilter = raw?.filesFilter === "changes" ? "changes" : "all";
  const changesScope: ChangesScope =
    raw?.changesScope === "staged" ||
    raw?.changesScope === "unstaged" ||
    raw?.changesScope === "untracked" ||
    raw?.changesScope === "branch"
      ? raw.changesScope
      : "local";
  return {
    sidebarWidth,
    chatWidth,
    sidebarCollapsed: Boolean(raw?.sidebarCollapsed),
    layoutMode,
    workspacesExpanded,
    filesExpanded,
    filesRatio,
    filesDocked,
    filesFilter,
    changesScope,
  };
}

export function saveLayoutState(state: PersistedLayout): void {
  writeJson(LAYOUT_KEY, state);
}

export function loadScopeState(scope: EditorScope): EditorGroup {
  const raw = readJson<Partial<PersistedScopeState>>(scopeStorageKey(scope));
  if (!raw) return emptyEditorGroup();
  const tabs = Array.isArray(raw.tabs)
    ? raw.tabs.filter(
        (t): t is EditorTab =>
          !!t &&
          typeof t.id === "string" &&
          typeof t.document?.path === "string" &&
          typeof t.document?.rootId === "string" &&
          typeof t.document?.sourceWsId === "string" &&
          Boolean(t.pinned),
      )
    : [];
  const activeTabId =
    typeof raw.activeTabId === "string" && tabs.some((t) => t.id === raw.activeTabId)
      ? raw.activeTabId
      : (tabs[0]?.id ?? null);
  const expandedDirectories = Array.isArray(raw.expandedDirectories)
    ? raw.expandedDirectories.filter((d): d is string => typeof d === "string")
    : [];
  return {
    tabs,
    activeTabId,
    previewTabId: null,
    expandedDirectories,
  };
}

export function saveScopeState(scope: EditorScope, group: EditorGroup): void {
  // Only pinned tabs persist across reloads; transient preview tabs stay in memory.
  const pinnedTabs = group.tabs.filter((t) => t.pinned);
  const activeTabId =
    group.activeTabId && pinnedTabs.some((t) => t.id === group.activeTabId)
      ? group.activeTabId
      : (pinnedTabs[0]?.id ?? null);
  const payload: PersistedScopeState = {
    tabs: pinnedTabs,
    activeTabId,
    expandedDirectories: group.expandedDirectories,
  };
  writeJson(scopeStorageKey(scope), payload);
}

export function loadSessionActiveTab(workspaceId: string): string | null {
  const raw = readJson<Partial<PersistedSessionState>>(`${SESSION_PREFIX}${workspaceId}`);
  return typeof raw?.activeTabId === "string" ? raw.activeTabId : null;
}

export function saveSessionActiveTab(workspaceId: string, activeTabId: string | null): void {
  writeJson(`${SESSION_PREFIX}${workspaceId}`, { activeTabId } satisfies PersistedSessionState);
}
