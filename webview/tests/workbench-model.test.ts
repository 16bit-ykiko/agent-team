import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  computeLayout,
  defaultChatWidth,
  emptyEditorGroup,
  openTabInGroup,
  pinTabInGroup,
  closeTabInGroup,
  closeOtherTabsInGroup,
  setTabModeInGroup,
  resolveRootForPath,
  fallbackRootsFromWorkspaces,
  type FileRootDescriptor,
} from "../src/workbench/model";
import {
  loadLayoutState,
  saveLayoutState,
  loadScopeState,
  saveScopeState,
  loadSessionActiveTab,
  saveSessionActiveTab,
} from "../src/workbench/persistence";
import type { Workspace } from "../src/state/useServer";

describe("workbench layout math (Topology A)", () => {
  it("computes exact default chat and editor widths across desktop viewports", () => {
    const check = (viewportWidth: number) =>
      computeLayout({
        viewportWidth,
        viewportHeight: 900,
        layoutMode: "split",
        hasActiveTab: true,
        sidebarCollapsed: false,
        sidebarWidth: 260,
        chatWidth: null,
      });

    expect(defaultChatWidth(1280)).toBe(440);
    expect(check(1280)).toMatchObject({ chatWidth: 440, editorWidth: 580, maxSidebarWidth: 340 });
    expect(check(1440)).toMatchObject({ chatWidth: 480, editorWidth: 700, maxSidebarWidth: 380 });
    expect(check(1723)).toMatchObject({ chatWidth: 560, editorWidth: 903, maxSidebarWidth: 380 });
    expect(check(1920)).toMatchObject({ chatWidth: 600, editorWidth: 1060, maxSidebarWidth: 380 });
    expect(check(2560)).toMatchObject({ chatWidth: 600, editorWidth: 1700, maxSidebarWidth: 380 });
  });

  it("clamps sidebar against EDITOR_MIN and CHAT_MIN at 1280px and expands editor when collapsed or editor-only", () => {
    const clamped = computeLayout({
      viewportWidth: 1280,
      viewportHeight: 900,
      layoutMode: "split",
      hasActiveTab: true,
      sidebarCollapsed: false,
      sidebarWidth: 380,
      chatWidth: null,
    });
    expect(clamped.sidebarWidth).toBe(340);
    expect(clamped.editorWidth).toBe(520);
    expect(clamped.chatWidth).toBe(420);

    const collapsed = computeLayout({
      viewportWidth: 1280,
      viewportHeight: 900,
      layoutMode: "split",
      hasActiveTab: true,
      sidebarCollapsed: true,
      sidebarWidth: 260,
      chatWidth: null,
    });
    expect(collapsed.editorWidth).toBe(840);

    const editorOnly = computeLayout({
      viewportWidth: 1280,
      viewportHeight: 900,
      layoutMode: "editor",
      hasActiveTab: true,
      sidebarCollapsed: false,
      sidebarWidth: 260,
      chatWidth: null,
    });
    expect(editorOnly.editorWidth).toBe(1020);
    expect(editorOnly.showChat).toBe(false);
    expect(editorOnly.showEditor).toBe(true);
  });

  it("switches to overlay sidebar at 940-1159px, single main surface at 769-939px, and phone at <=768px or height <=500px", () => {
    const med = computeLayout({
      viewportWidth: 1024,
      viewportHeight: 800,
      layoutMode: "split",
      hasActiveTab: true,
      sidebarCollapsed: false,
      sidebarWidth: 260,
      chatWidth: null,
    });
    expect(med.sidebarOverlay).toBe(true);
    expect(med.canSplit).toBe(true);
    expect(med.effectiveMode).toBe("split");
    expect(med.editorWidth).toBeGreaterThanOrEqual(520);

    const narrow = computeLayout({
      viewportWidth: 900,
      viewportHeight: 800,
      layoutMode: "split",
      hasActiveTab: true,
      sidebarCollapsed: false,
      sidebarWidth: 260,
      chatWidth: null,
    });
    expect(narrow.sidebarOverlay).toBe(true);
    expect(narrow.canSplit).toBe(false);
    expect(narrow.effectiveMode).toBe("editor");
    expect(narrow.showChat).toBe(false);

    const phone = computeLayout({
      viewportWidth: 390,
      viewportHeight: 844,
      layoutMode: "split",
      hasActiveTab: true,
      sidebarCollapsed: false,
      sidebarWidth: 260,
      chatWidth: null,
    });
    expect(phone.isPhone).toBe(true);
    expect(phone.effectiveMode).toBe("editor");
    expect(phone.showChat).toBe(false);
    expect(phone.sidebarWidth).toBe(320);

    const compactPhone = computeLayout({
      viewportWidth: 320,
      viewportHeight: 568,
      layoutMode: "chat",
      hasActiveTab: false,
      sidebarCollapsed: false,
      sidebarWidth: 260,
      chatWidth: null,
    });
    expect(compactPhone.sidebarWidth).toBe(264);

    const landscapePhone = computeLayout({
      viewportWidth: 844,
      viewportHeight: 390,
      layoutMode: "chat",
      hasActiveTab: true,
      sidebarCollapsed: false,
      sidebarWidth: 260,
      chatWidth: null,
    });
    expect(landscapePhone.isPhone).toBe(true);
    expect(landscapePhone.effectiveMode).toBe("chat");
    expect(landscapePhone.sidebarWidth).toBe(280);
  });
});

describe("VS Code tab lifecycle and worktree resolution", () => {
  const doc = (path: string, rootId = "r1") => ({ rootId, path, sourceWsId: "w1" });

  it("replaces temporary preview tab on single click, pins on double-click, prevents duplicates, and handles markdown lines", () => {
    let g = emptyEditorGroup();
    g = openTabInGroup(g, { document: doc("src/a.ts") });
    expect(g.tabs).toHaveLength(1);
    expect(g.tabs[0].pinned).toBe(false);
    expect(g.previewTabId).toBe(g.tabs[0].id);

    // Single-click another file replaces temporary preview tab.
    g = openTabInGroup(g, { document: doc("src/b.ts") });
    expect(g.tabs.map((t) => t.document.path)).toEqual(["src/b.ts"]);
    expect(g.tabs[0].pinned).toBe(false);

    // Pinning keeps it when another file is single-clicked.
    g = pinTabInGroup(g, g.tabs[0].id);
    expect(g.tabs[0].pinned).toBe(true);
    expect(g.previewTabId).toBeNull();

    g = openTabInGroup(g, { document: doc("docs/guide.md") });
    expect(g.tabs.map((t) => t.document.path)).toEqual(["src/b.ts", "docs/guide.md"]);
    expect(g.tabs[1].kind).toBe("markdown");
    expect(g.tabs[1].mode).toBe("preview");

    // Switching mode shares one tab without duplicating.
    g = setTabModeInGroup(g, g.tabs[1].id, "source");
    expect(g.tabs).toHaveLength(2);
    expect(g.tabs[1].mode).toBe("source");

    // Opening an existing markdown tab with a line jumps to source without duplicating.
    g = setTabModeInGroup(g, g.tabs[1].id, "preview");
    g = openTabInGroup(g, { document: doc("docs/guide.md"), line: 12, endLine: 15 });
    expect(g.tabs).toHaveLength(2);
    expect(g.tabs[1].mode).toBe("source");
    expect(g.tabs[1].line).toBe(12);
    expect(g.tabs[1].endLine).toBe(15);

    // Diff tab coexists with source tab of the same file.
    g = openTabInGroup(g, {
      document: doc("src/b.ts"),
      kind: "diff",
      comparison: "staged",
      pin: true,
    });
    expect(g.tabs).toHaveLength(3);
    expect(g.tabs[2].comparison).toBe("staged");

    // Close others keeps only the requested tab.
    const keepId = g.tabs[0].id;
    g = closeOtherTabsInGroup(g, keepId);
    expect(g.tabs.map((t) => t.id)).toEqual([keepId]);

    // Closing the final tab leaves activeTabId null.
    g = closeTabInGroup(g, keepId);
    expect(g.tabs).toEqual([]);
    expect(g.activeTabId).toBeNull();
  });

  it("resolves deepest root for nested worktrees and isolates fallback roots deterministically", () => {
    const roots: FileRootDescriptor[] = [
      {
        id: "r-main",
        path: "/repo",
        label: "repo · main",
        branch: "main",
        isGit: true,
        workspaceIds: ["w1"],
      },
      {
        id: "r-wt",
        path: "/repo/wt/editor",
        label: "editor · feat",
        branch: "feat",
        isGit: true,
        workspaceIds: ["w2"],
      },
    ];
    expect(resolveRootForPath("/repo/wt/editor/src/App.tsx", roots)).toEqual({
      root: roots[1],
      relPath: "src/App.tsx",
    });
    expect(resolveRootForPath("/repo/src/App.tsx", roots)).toEqual({
      root: roots[0],
      relPath: "src/App.tsx",
    });
    expect(resolveRootForPath("/tmp/report.md", roots)).toBeNull();

    const ws = (id: string, cwd: string, lastMessageAt: number): Workspace => ({
      id,
      name: id,
      project: "repo",
      hostId: "local",
      cwd,
      git: null,
      pr: null,
      agents: [],
      messages: [],
      createdAt: 0,
      lastMessageAt,
      projectLink: { projectId: "p1", role: "worker" },
    });

    const a = ws("w1", "/repo/b", 10);
    const b = ws("w2", "/repo/a", 999);
    const synthesized = fallbackRootsFromWorkspaces(a, [a, b]);
    expect(synthesized.map((r) => r.path)).toEqual(["/repo/b", "/repo/a"]);
    expect(synthesized[0].id).not.toBe(synthesized[1].id);
  });
});

describe("workbench persistence", () => {
  beforeEach(() => {
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, String(v)),
      removeItem: (k: string) => void store.delete(k),
      clear: () => store.clear(),
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("persists layout, pinned scope tabs (not preview tabs), and session preferred active tab", () => {
    saveLayoutState({
      sidebarWidth: 300,
      chatWidth: 500,
      sidebarCollapsed: true,
      layoutMode: "split",
      workspacesExpanded: true,
      filesExpanded: true,
      filesRatio: 0.5,
      filesDocked: false,
      filesFilter: "changes",
      changesScope: "staged",
    });
    expect(loadLayoutState()).toEqual({
      sidebarWidth: 300,
      chatWidth: 500,
      sidebarCollapsed: true,
      layoutMode: "split",
      workspacesExpanded: true,
      filesExpanded: true,
      filesRatio: 0.5,
      filesDocked: false,
      filesFilter: "changes",
      changesScope: "staged",
    });

    const scope = { hostId: "local", projectId: "p1", rootId: "r-wt1" };
    let g = emptyEditorGroup();
    g = openTabInGroup(g, {
      document: { rootId: "r-wt1", path: "pinned.ts", sourceWsId: "w1" },
      pin: true,
    });
    g = openTabInGroup(g, { document: { rootId: "r-wt1", path: "preview.ts", sourceWsId: "w1" } });
    g = { ...g, expandedDirectories: ["r-wt1:src"] };
    saveScopeState(scope, g);

    const reloaded = loadScopeState(scope);
    expect(reloaded.tabs.map((t) => t.document.path)).toEqual(["pinned.ts"]);
    expect(reloaded.expandedDirectories).toEqual(["r-wt1:src"]);

    saveSessionActiveTab("w1", reloaded.tabs[0].id);
    expect(loadSessionActiveTab("w1")).toBe(reloaded.tabs[0].id);
  });
});
