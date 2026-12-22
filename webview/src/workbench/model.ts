import type { FileRef } from "../chat/fileRef";
import type { Workspace } from "../state/useServer";
import type { PickedLines } from "../panels/selection";

export const SIDEBAR_DEFAULT = 260;
export const SIDEBAR_MIN = 220;
export const SIDEBAR_MAX = 380;
export const FILES_RATIO_DEFAULT = 0.45;
export const FILES_RATIO_MIN = 0.2;
export const FILES_RATIO_COLLAPSED_MIN = 0.06;
export const FILES_RATIO_MAX = 0.75;
export const EDITOR_MIN = 520;
export const CHAT_MIN = 420;
export const EXTERNAL_ROOT_ID = "__external__";

export type FilesFilter = "all" | "changes";
export type ChangesScope = "local" | "staged" | "unstaged" | "untracked" | "branch";

export type WorkbenchLayoutMode = "chat" | "split" | "editor";
export type DocumentKind = "file" | "diff" | "markdown" | "html" | "media";
export type DocumentViewMode = "source" | "preview" | "split" | "unified" | "side-by-side";
export type DiffComparison = "staged" | "unstaged" | "untracked" | "branch";

export interface FileRootDescriptor {
  id: string;
  path: string;
  label: string;
  branch: string | null;
  isGit: boolean;
  workspaceIds: string[];
}

export interface EditorScope {
  projectId?: string;
  rootId: string;
  hostId: string;
}

export interface DocumentRef {
  rootId: string;
  path: string;
  sourceWsId: string;
  absPath?: string;
  rootLabel?: string;
  external?: boolean;
  crossWorktree?: boolean;
}

export interface EditorTab {
  id: string;
  document: DocumentRef;
  kind: DocumentKind;
  mode: DocumentViewMode;
  pinned: boolean;
  comparison?: DiffComparison;
  oldPath?: string;
  against?: string;
  branchBase?: string | null;
  line?: number;
  endLine?: number;
  jumpSeq?: number;
}

export interface EditorGroup {
  tabs: EditorTab[];
  activeTabId: string | null;
  previewTabId: string | null;
  expandedDirectories: string[];
}

export interface CodeQuote extends PickedLines {
  path: string;
  lang: string | null;
  rootLabel?: string;
  crossWorktree?: boolean;
}

// Pluggable viewer interface shared with sibling markdown/HTML preview branch.
export interface DocumentViewerProps {
  document: DocumentRef;
  content?: string;
  mode: EditorTab["mode"];
  readOnly: boolean;

  onModeChange: (mode: EditorTab["mode"]) => void;
  onOpen: (ref: FileRef) => void;
  onAsk: (quote: CodeQuote) => void;
  onChange?: (content: string) => void;
}

export interface OpenTabRequest {
  document: DocumentRef;
  kind?: DocumentKind;
  mode?: DocumentViewMode;
  pin?: boolean;
  comparison?: DiffComparison;
  oldPath?: string;
  against?: string;
  branchBase?: string | null;
  line?: number;
  endLine?: number;
}

export interface ComputedLayout {
  isPhone: boolean;
  sidebarOverlay: boolean;
  canSplit: boolean;
  effectiveMode: WorkbenchLayoutMode;
  sidebarWidth: number;
  maxSidebarWidth: number;
  chatWidth: number;
  maxChatWidth: number;
  editorWidth: number;
  showChat: boolean;
  showEditor: boolean;
}

export const defaultChatWidth = (viewport: number): number =>
  Math.min(600, Math.max(440, Math.floor(viewport / 60) * 20));

export function computeLayout(params: {
  viewportWidth: number;
  viewportHeight: number;
  layoutMode: WorkbenchLayoutMode;
  hasActiveTab: boolean;
  sidebarCollapsed: boolean;
  sidebarWidth: number;
  chatWidth: number | null;
}): ComputedLayout {
  const {
    viewportWidth,
    viewportHeight,
    layoutMode,
    hasActiveTab,
    sidebarCollapsed,
    sidebarWidth,
    chatWidth,
  } = params;

  const isPhone = viewportWidth <= 768 || viewportHeight <= 500;
  if (isPhone) {
    const effectiveMode: WorkbenchLayoutMode =
      hasActiveTab && layoutMode !== "chat" ? "editor" : "chat";
    // Narrow mobile screens get up to 320px drawer width while keeping >= 56px
    // of backdrop to dismiss; wide-but-short desktop windows keep 280px.
    const mobileSidebarWidth =
      viewportWidth <= 768 ? Math.min(320, Math.max(240, viewportWidth - 56)) : 280;
    return {
      isPhone: true,
      sidebarOverlay: true,
      canSplit: false,
      effectiveMode,
      sidebarWidth: mobileSidebarWidth,
      maxSidebarWidth: mobileSidebarWidth,
      chatWidth: viewportWidth,
      maxChatWidth: viewportWidth,
      editorWidth: viewportWidth,
      showChat: effectiveMode === "chat",
      showEditor: effectiveMode === "editor",
    };
  }

  // Without an Activity Bar, docked sidebar + Split fits at >= 220 + 520 + 420 = 1160px;
  // overlay sidebar + Split fits at >= 520 + 420 = 940px.
  const sidebarOverlay = viewportWidth < SIDEBAR_MIN + EDITOR_MIN + CHAT_MIN;
  const canSplit = viewportWidth >= EDITOR_MIN + CHAT_MIN;

  let effectiveMode: WorkbenchLayoutMode = hasActiveTab ? layoutMode : "chat";
  if (effectiveMode === "split" && !canSplit) {
    effectiveMode = "editor";
  }

  const splitActive = effectiveMode === "split";
  const maxSidebarWidth =
    !sidebarOverlay && splitActive
      ? Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, viewportWidth - EDITOR_MIN - CHAT_MIN))
      : SIDEBAR_MAX;

  const resolvedSidebarWidth = Math.round(
    Math.min(maxSidebarWidth, Math.max(SIDEBAR_MIN, sidebarWidth)),
  );
  const dockedSidebar = sidebarOverlay || sidebarCollapsed ? 0 : resolvedSidebarWidth;
  const availableMain = Math.max(0, viewportWidth - dockedSidebar);

  const maxChatWidth = Math.max(CHAT_MIN, availableMain - EDITOR_MIN);
  const desiredChat = chatWidth ?? defaultChatWidth(viewportWidth);
  const resolvedChatWidth = splitActive
    ? Math.round(Math.min(maxChatWidth, Math.max(CHAT_MIN, desiredChat)))
    : availableMain;

  const editorWidth = splitActive
    ? Math.max(EDITOR_MIN, availableMain - resolvedChatWidth)
    : availableMain;

  return {
    isPhone: false,
    sidebarOverlay,
    canSplit,
    effectiveMode,
    sidebarWidth: resolvedSidebarWidth,
    maxSidebarWidth,
    chatWidth: resolvedChatWidth,
    maxChatWidth,
    editorWidth,
    showChat: effectiveMode !== "editor",
    showEditor: effectiveMode !== "chat",
  };
}

export function emptyEditorGroup(): EditorGroup {
  return {
    tabs: [],
    activeTabId: null,
    previewTabId: null,
    expandedDirectories: [],
  };
}

export function scopeStorageKey(scope: EditorScope): string {
  return `workbench:v1:scope:${scope.hostId}:${scope.projectId ?? "_"}:${scope.rootId}`;
}

export function scopeMapKey(scope: EditorScope): string {
  return `${scope.hostId}:${scope.projectId ?? "_"}:${scope.rootId}`;
}

const IMAGE_EXT = /\.(png|jpe?g|gif|webp|avif|apng|svg|bmp|ico)$/i;
const MEDIA_EXT = /\.(mp4|webm|mov|m4v|ogv|mkv|mp3|wav|m4a|ogg|opus|flac|aac)$/i;
const MARKDOWN_EXT = /\.(md|mdx)$/i;
const HTML_EXT = /\.html?$/i;

export function inferDocumentKind(filePath: string, isDiff = false): DocumentKind {
  if (isDiff) return "diff";
  if (MARKDOWN_EXT.test(filePath)) return "markdown";
  if (HTML_EXT.test(filePath)) return "html";
  if (IMAGE_EXT.test(filePath) || MEDIA_EXT.test(filePath)) return "media";
  return "file";
}

export function defaultModeFor(kind: DocumentKind, hasLine?: boolean): DocumentViewMode {
  if (kind === "diff") return "unified";
  if (kind === "media") return "preview";
  if ((kind === "markdown" || kind === "html") && !hasLine) return "preview";
  return "source";
}

export function tabIdFor(
  document: Pick<DocumentRef, "rootId" | "path">,
  kind: DocumentKind,
  comparison?: DiffComparison,
): string {
  if (kind === "diff") {
    return `diff:${comparison ?? "branch"}:${document.rootId}:${document.path}`;
  }
  return `${document.rootId}:${document.path}`;
}

export function openTabInGroup(group: EditorGroup, req: OpenTabRequest): EditorGroup {
  const kind = req.kind ?? inferDocumentKind(req.document.path, !!req.comparison);
  const id = tabIdFor(req.document, kind, req.comparison);
  const existingIdx = group.tabs.findIndex((t) => t.id === id);

  if (existingIdx >= 0) {
    const cur = group.tabs[existingIdx];
    const nextPinned = cur.pinned || !!req.pin;
    const nextMode =
      req.mode ??
      (req.line && (cur.kind === "markdown" || cur.kind === "html") ? "source" : cur.mode);
    const shouldRefresh = req.line !== undefined || kind === "diff";
    const updated: EditorTab = {
      ...cur,
      document: { ...cur.document, ...req.document },
      pinned: nextPinned,
      mode: nextMode,
      ...(req.oldPath !== undefined && { oldPath: req.oldPath }),
      ...(req.against !== undefined && { against: req.against }),
      ...(req.branchBase !== undefined && { branchBase: req.branchBase }),
      ...(req.line !== undefined && { line: req.line, endLine: req.endLine }),
      ...(shouldRefresh && { jumpSeq: (cur.jumpSeq ?? 0) + 1 }),
    };
    const tabs = group.tabs.slice();
    tabs[existingIdx] = updated;
    return {
      ...group,
      tabs,
      activeTabId: id,
      previewTabId: nextPinned && group.previewTabId === id ? null : group.previewTabId,
    };
  }

  const mode = req.mode ?? defaultModeFor(kind, !!req.line);
  const nextTab: EditorTab = {
    id,
    document: req.document,
    kind,
    mode,
    pinned: !!req.pin,
    ...(req.comparison && { comparison: req.comparison }),
    ...(req.oldPath && { oldPath: req.oldPath }),
    ...(req.against && { against: req.against }),
    ...(req.branchBase !== undefined && { branchBase: req.branchBase }),
    ...(req.line !== undefined && { line: req.line, endLine: req.endLine, jumpSeq: 1 }),
  };

  let tabs: EditorTab[];
  let previewTabId = group.previewTabId;

  if (!nextTab.pinned && previewTabId) {
    const previewIdx = group.tabs.findIndex((t) => t.id === previewTabId && !t.pinned);
    if (previewIdx >= 0) {
      tabs = group.tabs.slice();
      tabs[previewIdx] = nextTab;
    } else {
      tabs = [...group.tabs, nextTab];
    }
    previewTabId = id;
  } else {
    tabs = [...group.tabs, nextTab];
    if (!nextTab.pinned) previewTabId = id;
  }

  return {
    ...group,
    tabs,
    activeTabId: id,
    previewTabId,
  };
}

export function pinTabInGroup(group: EditorGroup, tabId: string): EditorGroup {
  const idx = group.tabs.findIndex((t) => t.id === tabId);
  if (idx < 0 || group.tabs[idx].pinned) return group;
  const tabs = group.tabs.slice();
  tabs[idx] = { ...tabs[idx], pinned: true };
  return {
    ...group,
    tabs,
    previewTabId: group.previewTabId === tabId ? null : group.previewTabId,
  };
}

export function closeTabInGroup(group: EditorGroup, tabId: string): EditorGroup {
  const idx = group.tabs.findIndex((t) => t.id === tabId);
  if (idx < 0) return group;
  const tabs = group.tabs.filter((t) => t.id !== tabId);
  const previewTabId = group.previewTabId === tabId ? null : group.previewTabId;
  let activeTabId = group.activeTabId;
  if (activeTabId === tabId) {
    activeTabId = tabs[Math.min(idx, tabs.length - 1)]?.id ?? null;
  }
  return { ...group, tabs, activeTabId, previewTabId };
}

export function closeOtherTabsInGroup(group: EditorGroup, keepTabId: string): EditorGroup {
  const kept = group.tabs.find((t) => t.id === keepTabId);
  if (!kept) return group;
  return {
    ...group,
    tabs: [kept],
    activeTabId: kept.id,
    previewTabId: group.previewTabId === kept.id ? kept.id : null,
  };
}

export function setTabModeInGroup(
  group: EditorGroup,
  tabId: string,
  mode: DocumentViewMode,
): EditorGroup {
  const idx = group.tabs.findIndex((t) => t.id === tabId);
  if (idx < 0 || group.tabs[idx].mode === mode) return group;
  const tabs = group.tabs.slice();
  tabs[idx] = { ...tabs[idx], mode };
  return { ...group, tabs };
}

export function activateTabInGroup(group: EditorGroup, tabId: string): EditorGroup {
  if (group.activeTabId === tabId) return group;
  if (!group.tabs.some((t) => t.id === tabId)) return group;
  return { ...group, activeTabId: tabId };
}

export function fallbackRootId(dir: string): string {
  let hash = 2166136261;
  for (let i = 0; i < dir.length; i++) {
    hash ^= dir.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `local-${(hash >>> 0).toString(16).padStart(8, "0")}`;
}

// Synthesize stable, deterministically ordered roots when the backend does not
// implement GET /api/files/roots yet (legacy backend preview fallback).
export function fallbackRootsFromWorkspaces(
  activeWs: Workspace | undefined,
  workspaces: Workspace[],
): FileRootDescriptor[] {
  if (!activeWs) return [];
  const projectId = activeWs.projectLink?.projectId;
  const scoped = projectId
    ? workspaces.filter(
        (w) =>
          w.projectLink?.projectId === projectId && (w.archivedAt == null || w.id === activeWs.id),
      )
    : [activeWs];

  const byPath = new Map<string, FileRootDescriptor & { primary: boolean }>();
  for (const w of scoped) {
    const clean = w.cwd.replace(/\/+$/, "") || "/";
    const existing = byPath.get(clean);
    const isPrimary = w.id === activeWs.id;
    if (existing) {
      if (!existing.workspaceIds.includes(w.id)) existing.workspaceIds.push(w.id);
      if (isPrimary) existing.primary = true;
      if (!existing.branch && w.git?.branch) {
        existing.branch = w.git.branch;
        const name = clean.split("/").filter(Boolean).pop() ?? clean;
        existing.label = `${name} · ${w.git.branch}`;
      }
    } else {
      const name = clean.split("/").filter(Boolean).pop() ?? clean;
      const branch = w.git?.branch ?? null;
      byPath.set(clean, {
        id: fallbackRootId(clean),
        path: clean,
        label: branch ? `${name} · ${branch}` : name,
        branch,
        isGit: w.git !== null,
        workspaceIds: [w.id],
        primary: isPrimary,
      });
    }
  }

  return [...byPath.values()]
    .sort((a, b) => Number(b.primary) - Number(a.primary) || a.path.localeCompare(b.path))
    .map(({ primary: _primary, ...rest }) => rest);
}

// Deepest-root-wins resolution so nested worktrees resolve to their own root.
export function resolveRootForPath(
  absPath: string,
  roots: FileRootDescriptor[],
): { root: FileRootDescriptor; relPath: string } | null {
  let best: FileRootDescriptor | null = null;
  for (const r of roots) {
    const normRoot = r.path === "/" ? "/" : r.path.replace(/\/+$/, "");
    const prefix = normRoot === "/" ? "/" : `${normRoot}/`;
    if (absPath === normRoot || absPath.startsWith(prefix)) {
      if (!best || normRoot.length > best.path.length) best = r;
    }
  }
  if (!best) return null;
  const normRoot = best.path === "/" ? "/" : best.path.replace(/\/+$/, "");
  const relPath =
    absPath === normRoot
      ? "."
      : normRoot === "/"
        ? absPath.slice(1)
        : absPath.slice(normRoot.length + 1);
  return { root: best, relPath };
}

export function normalizePosixPath(baseDir: string, input: string): string {
  const trimmed = input.trim();
  if (trimmed.startsWith("/") || trimmed.startsWith("~")) return trimmed;
  const baseParts = baseDir.replace(/\/+$/, "").split("/").filter(Boolean);
  const leadingSlash = baseDir.startsWith("/");
  for (const seg of trimmed.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") baseParts.pop();
    else baseParts.push(seg);
  }
  return (leadingSlash ? "/" : "") + baseParts.join("/") || (leadingSlash ? "/" : ".");
}

export function fileBasename(p: string): string {
  const clean = p.replace(/\/+$/, "");
  return clean.split("/").pop() || clean;
}
