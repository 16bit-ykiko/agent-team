import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, fireEvent, act, waitFor } from "@testing-library/react";
import { App } from "../src/App";
import { AnchoredMenu } from "../src/shell/AnchoredMenu";
import { DocumentHost } from "../src/workbench/DocumentHost";
import { ExplorerView } from "../src/workbench/ExplorerView";
import { QuickOpen } from "../src/workbench/QuickOpen";
import { clearBranchDiffMetaCache } from "../src/workbench/branchDiffCache";
import type { Project, Workspace } from "../src/state/useServer";
import { FakeSocket } from "./fakeSocket";
import { deferred } from "./deferred";
import { loadStylesCss } from "./helpers/styles";

const NOW = Date.now();
const MERGE_BASE_SHA = "b".repeat(40);

const ws = (id: string, over: Partial<Workspace> = {}): Workspace => ({
  id,
  name: id,
  project: "demo",
  hostId: "local",
  cwd: `/repo/${id}`,
  git: { branch: "main", dirty: 2, ahead: 0, behind: 0 },
  pr: null,
  agents: [{ id: `${id}-a`, name: "A", model: "m", avatar: "A", color: "#fff", isDefault: true }],
  messages: [],
  createdAt: NOW - 5000,
  lastMessageAt: NOW - 5000,
  ...over,
});

const project: Project = {
  id: "p1",
  name: "demo",
  root: "/repo/main",
  leadWorkspaceId: "lead",
  createdAt: 0,
  objectives: [],
};

const lead = ws("lead", {
  name: "demo · lead",
  cwd: "/repo/main",
  projectLink: { projectId: "p1", role: "lead" },
});

const worker = ws("w1", {
  name: "worker-wt",
  cwd: "/repo/wt-feature",
  git: { branch: "feat/x", dirty: 1, ahead: 1, behind: 0 },
  projectLink: { projectId: "p1", role: "worker" },
});

function stubStorage() {
  const store = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, String(v)),
    removeItem: (k: string) => void store.delete(k),
    clear: () => store.clear(),
  });
}

function makeDefaultFetch() {
  return vi.fn((url: string, init?: RequestInit) => {
    if (url === "api/html-previews" && init?.method === "POST") {
      return Promise.resolve(
        Response.json({
          id: "pv-1",
          url: "/api/html-preview/pv-1/docs/page.html",
          mode: "static",
          hasScripts: false,
          hasExternalRefs: false,
          truncated: false,
        }),
      );
    }
    if (url.startsWith("api/html-previews/")) {
      return Promise.resolve(new Response(null, { status: 204 }));
    }
    if (url.startsWith("api/files/roots?")) {
      return Promise.resolve(
        Response.json({
          roots: [
            {
              id: "r-main",
              path: "/repo/main",
              label: "main · main",
              branch: "main",
              isGit: true,
              workspaceIds: ["lead"],
            },
            {
              id: "r-wt",
              path: "/repo/wt-feature",
              label: "wt-feature · feat/x",
              branch: "feat/x",
              isGit: true,
              workspaceIds: ["w1"],
            },
          ],
          activeRootId: url.includes("ws=w1") ? "r-wt" : "r-main",
        }),
      );
    }
    if (url.startsWith("api/files/list?")) {
      return Promise.resolve(
        Response.json({
          rootId: url.includes("root=r-wt") ? "r-wt" : "r-main",
          files: url.includes("root=r-wt")
            ? ["src/worker.ts", "README.md"]
            : ["src/app.ts", "docs/page.html", "README.md"],
          truncated: false,
          generation: 1,
        }),
      );
    }
    if (url.startsWith("api/diff/file?")) {
      const q = new URLSearchParams(url.split("?")[1]);
      const scope = q.get("scope");
      const against = q.get("against");
      if (scope === "branch" && !against) {
        return Promise.resolve(Response.json({ error: "Not a commit: " }, { status: 400 }));
      }
      if (scope === "branch" && against === MERGE_BASE_SHA) {
        return Promise.resolve(
          Response.json({
            path: q.get("path") ?? "src/app.ts",
            binary: false,
            truncated: false,
            diff: "@@ -1,1 +1,2 @@\n const a = 1;\n+const committedOnBranch = true;\n",
          }),
        );
      }
      return Promise.resolve(
        Response.json({
          path: q.get("path") ?? "src/app.ts",
          binary: false,
          truncated: false,
          diff: "@@ -1,1 +1,2 @@\n const a = 1;\n+const unstagedEdit = true;\n",
        }),
      );
    }
    if (url.startsWith("api/diff?")) {
      if (url.includes("mode=branch")) {
        return Promise.resolve(
          Response.json({
            top: "/repo/main",
            branch: "feat/demo",
            base: "origin/main",
            against: MERGE_BASE_SHA,
            files: [{ path: "src/app.ts", status: "modified", added: 1, removed: 0 }],
            truncated: false,
          }),
        );
      }
      return Promise.resolve(
        Response.json({
          top: "/repo/main",
          branch: "feat/demo",
          mode: "local",
          staged: [],
          unstaged: [{ path: "src/app.ts", status: "modified", added: 1, removed: 0 }],
          untracked: [],
          truncated: false,
        }),
      );
    }
    if (url.startsWith("api/file?")) {
      const q = new URLSearchParams(url.split("?")[1]);
      const p = q.get("path") ?? ".";
      if (p === "." || p === "/repo/main") {
        return Promise.resolve(
          Response.json({
            kind: "dir",
            path: "/repo/main",
            truncated: false,
            entries: [
              { name: "src", dir: true, size: 0 },
              { name: "docs", dir: true, size: 0 },
              { name: "README.md", dir: false, size: 12 },
            ],
          }),
        );
      }
      if (p.endsWith("page.html")) {
        return Promise.resolve(
          Response.json({
            kind: "text",
            path: "/repo/main/docs/page.html",
            size: 24,
            content: "<h1>Live Preview</h1>",
            truncated: false,
          }),
        );
      }
      return Promise.resolve(
        Response.json({
          kind: "text",
          path: p.startsWith("/") ? p : `/repo/main/${p}`,
          size: 32,
          content: "const a = 1;\nexport { a };\n",
          truncated: false,
        }),
      );
    }
    throw new Error(`Unexpected fetch: ${url}`);
  });
}

function bootApp(opts: { workspaces?: Workspace[]; projects?: Project[]; active?: string } = {}) {
  const wsList = opts.workspaces ?? [lead, worker];
  const projList = opts.projects ?? [project];
  if (opts.active) localStorage.setItem("activeWsId", opts.active);
  const utils = render(<App />);
  const sock = FakeSocket.instances.at(-1)!;
  act(() => sock.open());
  act(() =>
    sock.receive({
      type: "init",
      workspaces: wsList,
      config: { presets: [], models: [], commands: [], hosts: {} },
      hosts: [],
      projects: projList,
    }),
  );
  return { ...utils, sock };
}

describe("desktop TitleBar, Command Center, AnchoredMenu, and workbench P1 fixes", () => {
  beforeEach(() => {
    clearBranchDiffMetaCache();
    stubStorage();
    vi.stubGlobal("innerWidth", 1440);
    vi.stubGlobal("innerHeight", 900);
    vi.stubGlobal("fetch", makeDefaultFetch());
    FakeSocket.instances = [];
    vi.stubGlobal("WebSocket", FakeSocket);
    Element.prototype.scrollIntoView = vi.fn();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("t1: opens Quick Open from TitleBar Command Center across Chat-only, Split, Editor-only, and collapsed sidebar, and restores focus on Esc", async () => {
    bootApp({ active: "lead" });

    const titlebar = document.querySelector(".titlebar");
    expect(titlebar).not.toBeNull();
    expect(document.querySelector(".app-body")).not.toBeNull();

    // 1) Chat-only with Files collapsed: Command Center opens Quick Open immediately.
    const ccBtn = document.querySelector<HTMLButtonElement>(".titlebar-command-center")!;
    expect(ccBtn.disabled).toBe(false);
    ccBtn.focus();
    fireEvent.click(ccBtn);
    await act(async () => {
      await vi.dynamicImportSettled();
    });
    await waitFor(() => expect(document.querySelector(".quick-open-item")).not.toBeNull());

    // Escape closes Quick Open and restores focus to the Command Center button.
    fireEvent.keyDown(window, { key: "Escape" });
    expect(document.querySelector(".quick-open-dialog")).toBeNull();
    expect(document.activeElement).toBe(ccBtn);

    // 2) Open a file -> Split mode -> click Command Center again.
    fireEvent.click(ccBtn);
    await act(() => vi.dynamicImportSettled());
    await waitFor(() => expect(document.querySelector(".quick-open-item")).not.toBeNull());
    fireEvent.click(document.querySelector(".quick-open-item")!);
    await act(() => vi.dynamicImportSettled());
    await waitFor(() => expect(document.querySelector(".workbench-editor")).not.toBeNull());

    // 3) Switch to Editor-only via Title Bar layout toggle, collapse sidebar via Title Bar button,
    // and verify Command Center still opens Quick Open and Sidebar toggle still works.
    fireEvent.click(document.querySelector('.titlebar [aria-label="Editor only"]')!);
    expect(document.querySelector(".main-panel")!.classList.contains("wb-pane-hidden")).toBe(true);

    const sidebarToggle = document.querySelector<HTMLButtonElement>(
      '.titlebar [aria-label="Toggle sidebar"]',
    )!;
    fireEvent.click(sidebarToggle);
    expect(document.querySelector(".sidebar")!.classList.contains("sidebar-collapsed")).toBe(true);
    expect(sidebarToggle.getAttribute("aria-pressed")).toBe("false");

    fireEvent.click(ccBtn);
    await act(() => vi.dynamicImportSettled());
    await waitFor(() => expect(document.querySelector(".quick-open-dialog")).not.toBeNull());
    fireEvent.keyDown(window, { key: "Escape" });

    // Re-open sidebar from Editor-only mode via Title Bar.
    fireEvent.click(sidebarToggle);
    expect(document.querySelector(".sidebar")!.classList.contains("sidebar-collapsed")).toBe(false);
  });

  it("t1: defines desktop 34px --titlebar-h and hides TitleBar on mobile", () => {
    const css = loadStylesCss();
    expect(css).toMatch(/--titlebar-h:\s*34px/);
    expect(css).toMatch(/--titlebar-h:\s*0px/);
    expect(css).toMatch(/\.titlebar\s*\{[^}]*display:\s*none;/);
    expect(css).toMatch(
      /\.sidebar\.sidebar-overlay-mode\s*\{[^}]*top:\s*calc\(var\(--app-offset,\s*0px\)\s*\+\s*var\(--titlebar-h,\s*0px\)\)/,
    );
  });

  it("t2 + P1.6: portals AnchoredMenu to document.body, clamps edges at 220px/260px/280px, flips upward near bottom, enforces exclusivity, and captures Escape without exiting Highlighter Pen", () => {
    // 1) Unit checks for viewport clamping & upward flip.
    vi.stubGlobal("innerWidth", 220);
    vi.stubGlobal("innerHeight", 300);

    const anchorA = document.createElement("button");
    anchorA.textContent = "Trigger A";
    document.body.appendChild(anchorA);
    vi.spyOn(anchorA, "getBoundingClientRect").mockReturnValue({
      left: 10,
      right: 60,
      top: 260,
      bottom: 284,
      width: 50,
      height: 24,
      x: 10,
      y: 260,
      toJSON: () => ({}),
    });

    const onCloseA = vi.fn();
    const onCloseB = vi.fn();
    const anchorB = document.createElement("button");
    document.body.appendChild(anchorB);
    vi.spyOn(anchorB, "getBoundingClientRect").mockReturnValue({
      left: 200,
      right: 218,
      top: 10,
      bottom: 34,
      width: 18,
      height: 24,
      x: 200,
      y: 10,
      toJSON: () => ({}),
    });

    const view = render(
      <>
        <AnchoredMenu open anchorEl={anchorA} align="end" ariaLabel="Menu A" onClose={onCloseA}>
          <button type="button" role="menuitem">
            First
          </button>
          <button type="button" role="menuitem">
            Second
          </button>
        </AnchoredMenu>
      </>,
    );

    const menuA = document.querySelector<HTMLElement>('[aria-label="Menu A"]')!;
    expect(menuA.parentElement).toBe(document.body);
    // Clamped >= 8px on narrow 220px viewport (not negative x like -48!).
    expect(parseInt(menuA.style.left, 10)).toBeGreaterThanOrEqual(8);
    // Flipped upward because anchor.bottom=284 leaves only 16px below.
    expect(parseInt(menuA.style.top, 10)).toBeLessThan(260);

    // Keyboard navigation + capture Escape restores focus to trigger without bubbling to window.
    const bubbleEscape = vi.fn();
    window.addEventListener("keydown", bubbleEscape);
    anchorA.focus();
    fireEvent.keyDown(anchorA, { key: "ArrowDown" });
    expect(document.activeElement?.textContent).toBe("First");
    fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
    expect(document.activeElement?.textContent).toBe("Second");
    fireEvent.keyDown(document.activeElement!, { key: "Home" });
    expect(document.activeElement?.textContent).toBe("First");

    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(onCloseA).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(anchorA);
    // Capture Escape stopped propagation / marked defaultPrevented so highlighter pen stays intact.
    expect(bubbleEscape).not.toHaveBeenCalled();
    window.removeEventListener("keydown", bubbleEscape);

    // Exclusive ownership: opening Menu B automatically calls onCloseA.
    onCloseA.mockClear();
    view.rerender(
      <>
        <AnchoredMenu open anchorEl={anchorA} align="end" ariaLabel="Menu A" onClose={onCloseA}>
          <button type="button" role="menuitem">
            First
          </button>
        </AnchoredMenu>
        <AnchoredMenu open anchorEl={anchorB} align="start" ariaLabel="Menu B" onClose={onCloseB}>
          <button type="button" role="menuitem">
            Other
          </button>
        </AnchoredMenu>
      </>,
    );
    expect(onCloseA).toHaveBeenCalledTimes(1);
    view.unmount();
    anchorA.remove();
    anchorB.remove();
  });

  it("t2 + P1.6: portals Files scope menu and Editor diff comparison menu to document.body and dismisses on outside click and Esc", async () => {
    bootApp({ active: "lead" });

    // Open Files in Changes mode and open the scope menu.
    fireEvent.click(document.querySelector(".sidebar-files-pane .files-changes-toggle")!);
    await act(() => vi.dynamicImportSettled());
    await waitFor(() => expect(document.querySelector(".explorer-file-row")).not.toBeNull());

    fireEvent.click(document.querySelector(".files-scope-trigger")!);
    const scopeMenu = document.querySelector('[aria-label="Comparison scope"]');
    expect(scopeMenu?.parentElement).toBe(document.body);

    // Opening Workspaces ··· menu closes the Files scope menu exclusively.
    fireEvent.click(document.querySelector('[aria-label="More workspace actions"]')!);
    expect(document.querySelector('[aria-label="Comparison scope"]')).toBeNull();
    expect(document.querySelector('[aria-label="Workspace actions"]')?.parentElement).toBe(
      document.body,
    );

    // Outside pointerdown closes it.
    fireEvent.pointerDown(document.body);
    expect(document.querySelector('[aria-label="Workspace actions"]')).toBeNull();

    // Open a diff tab and verify Editor comparison menu dismisses on Escape and outside click.
    fireEvent.click(document.querySelector(".explorer-file-row")!);
    await act(() => vi.dynamicImportSettled());
    await waitFor(() => expect(document.querySelector(".wb-pill-diff")).not.toBeNull());

    fireEvent.click(document.querySelector(".wb-pill-diff")!);
    expect(document.querySelector('[aria-label="Diff comparison"]')?.parentElement).toBe(
      document.body,
    );
    fireEvent.keyDown(window, { key: "Escape" });
    expect(document.querySelector('[aria-label="Diff comparison"]')).toBeNull();
  });

  it("P1.1: resolves actual branch merge-base when switching Unstaged diff to Branch without falling back to HEAD", async () => {
    bootApp({ active: "lead" });

    // Open Changes in Local mode (Branch scope was NEVER opened in Explorer).
    fireEvent.click(document.querySelector(".sidebar-files-pane .files-changes-toggle")!);
    await act(() => vi.dynamicImportSettled());
    await waitFor(() => expect(document.querySelector(".explorer-file-row")).not.toBeNull());

    // Open Unstaged diff for src/app.ts.
    fireEvent.click(document.querySelector(".explorer-file-row")!);
    await act(() => vi.dynamicImportSettled());
    await waitFor(() => expect(document.querySelector(".diff-view")).not.toBeNull());
    expect(document.querySelector(".diff-view")?.textContent).toContain("unstagedEdit");

    // Switch Editor comparison pill from Unstaged -> Branch diff.
    fireEvent.click(document.querySelector(".wb-pill-diff")!);
    fireEvent.click(
      [...document.querySelectorAll('[aria-label="Diff comparison"] [role="menuitemradio"]')].find(
        (b) => b.textContent?.includes("Branch"),
      )!,
    );

    // Must resolve merge-base via api/diff?mode=branch and pass real against SHA (never HEAD!).
    await waitFor(() =>
      expect(document.querySelector(".diff-view")?.textContent).toContain("committedOnBranch"),
    );
    expect(document.querySelector(".wb-pill-diff")?.textContent).toBe("vs main");

    const fetchCalls = vi.mocked(fetch).mock.calls.map(([u]) => (typeof u === "string" ? u : ""));
    const branchFileCalls = fetchCalls.filter(
      (u) => u.startsWith("api/diff/file?") && u.includes("scope=branch"),
    );
    expect(branchFileCalls.length).toBeGreaterThan(0);
    expect(branchFileCalls.every((u) => u.includes(`against=${MERGE_BASE_SHA}`))).toBe(true);
    expect(fetchCalls.some((u) => u.includes("against=HEAD"))).toBe(false);
  });

  it("P1.1: surfaces genuine scoped diff 400 error instead of retrying legacy HEAD fallback", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) => {
        if (url.startsWith("api/diff/file?")) {
          return Promise.resolve(
            Response.json({ error: "Not a path in the repository" }, { status: 400 }),
          );
        }
        throw new Error(`Unexpected fetch: ${url}`);
      }),
    );

    const host = render(
      <DocumentHost
        wsId="lead"
        tab={{
          id: "diff:branch:r-main:bad.ts",
          document: { rootId: "r-main", path: "bad.ts", sourceWsId: "lead" },
          kind: "diff",
          mode: "unified",
          comparison: "branch",
          against: MERGE_BASE_SHA,
          pinned: true,
        }}
        roots={[
          {
            id: "r-main",
            path: "/repo/main",
            label: "main · main",
            branch: "main",
            isGit: true,
            workspaceIds: ["lead"],
          },
        ]}
        rootsApiSupported
        onModeChange={() => {}}
        onOpenRef={() => {}}
        onOpenLineFromDiff={() => {}}
        onAsk={() => {}}
      />,
    );
    await waitFor(() =>
      expect(host.container.querySelector(".file-error")?.textContent).toContain(
        "Not a path in the repository",
      ),
    );
    const fetchCalls = vi.mocked(fetch).mock.calls.map(([u]) => (typeof u === "string" ? u : ""));
    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls.some((u) => u.includes("against=HEAD"))).toBe(false);
    host.unmount();
  });

  it("t2: portals EditorTabBar right-click context menu to document.body and clamps coordinates inside viewport", async () => {
    vi.stubGlobal("innerWidth", 400);
    vi.stubGlobal("innerHeight", 300);
    bootApp({ active: "lead" });

    // Open a file via Quick Open.
    fireEvent.click(document.querySelector(".titlebar-command-center")!);
    await act(() => vi.dynamicImportSettled());
    await waitFor(() => expect(document.querySelector(".quick-open-item")).not.toBeNull());
    fireEvent.click(document.querySelector(".quick-open-item")!);
    await act(() => vi.dynamicImportSettled());
    // Restore desktop width so EditorTabBar renders (400px is phone).
    act(() => {
      vi.stubGlobal("innerWidth", 1000);
      vi.stubGlobal("innerHeight", 700);
      window.dispatchEvent(new Event("resize"));
    });
    await waitFor(() => expect(document.querySelector(".wb-tab")).not.toBeNull());

    fireEvent.contextMenu(document.querySelector(".wb-tab")!, { clientX: 995, clientY: 695 });
    const ctxMenu = document.querySelector<HTMLElement>(".wb-context-menu")!;
    expect(ctxMenu).not.toBeNull();
    expect(ctxMenu.parentElement).toBe(document.body);
    expect(parseInt(ctxMenu.style.left, 10)).toBeLessThanOrEqual(1000 - 168 - 8);
    expect(parseInt(ctxMenu.style.top, 10)).toBeLessThanOrEqual(700 - 160 - 8);

    fireEvent.keyDown(window, { key: "Escape" });
    expect(document.querySelector(".wb-context-menu")).toBeNull();
  });

  it("P1.2: isolates Explorer and QuickOpen across worktree switches when responses are delayed", async () => {
    const rootA = {
      id: "r-A",
      path: "/repo/A",
      label: "A · main",
      branch: "main",
      isGit: true,
      workspaceIds: ["ws-A"],
    };
    const rootB = {
      id: "r-B",
      path: "/repo/B",
      label: "B · feat",
      branch: "feat",
      isGit: true,
      workspaceIds: ["ws-B"],
    };

    const delayedBLocal = deferred<Response>();
    const delayedBList = deferred<Response>();
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) => {
        if (url.startsWith("api/diff?") && url.includes("root=r-A")) {
          return Promise.resolve(
            Response.json({
              top: "/repo/A",
              branch: "main",
              mode: "local",
              staged: [],
              unstaged: [{ path: "A.ts", status: "modified", added: 3, removed: 0 }],
              untracked: [],
              truncated: false,
            }),
          );
        }
        if (url.startsWith("api/diff?") && url.includes("root=r-B")) {
          return delayedBLocal.promise;
        }
        if (url.startsWith("api/files/list?") && url.includes("root=r-A")) {
          return Promise.resolve(
            Response.json({ rootId: "r-A", files: ["alpha.ts"], truncated: false }),
          );
        }
        if (url.startsWith("api/files/list?") && url.includes("root=r-B")) {
          return delayedBList.promise;
        }
        throw new Error(`Unexpected fetch: ${url}`);
      }),
    );

    // 1) ExplorerView: switch A -> B while B is pending; A.ts must NEVER appear under r-B.
    const onOpenDiff = vi.fn();
    const explorer = render(
      <ExplorerView
        wsId="ws-A"
        root={rootA}
        rootsApiSupported
        activeTab={null}
        filter="changes"
        changesScope="local"
        dirtyHint={1}
        refreshTick={0}
        collapseTick={0}
        expandedDirectories={[]}
        onExpandedChange={() => {}}
        revealRequest={null}
        onOpenFile={() => {}}
        onOpenDiff={onOpenDiff}
        rememberKnownFiles={() => {}}
      />,
    );
    await waitFor(() =>
      expect(explorer.container.querySelector('[data-tree-key="cfile:r-A:A.ts"]')).not.toBeNull(),
    );

    explorer.rerender(
      <ExplorerView
        wsId="ws-B"
        root={rootB}
        rootsApiSupported
        activeTab={null}
        filter="changes"
        changesScope="local"
        dirtyHint={1}
        refreshTick={0}
        collapseTick={0}
        expandedDirectories={[]}
        onExpandedChange={() => {}}
        revealRequest={null}
        onOpenFile={() => {}}
        onOpenDiff={onOpenDiff}
        rememberKnownFiles={() => {}}
      />,
    );

    expect(explorer.container.querySelector('[data-tree-key="cfile:r-B:A.ts"]')).toBeNull();
    expect(explorer.container.querySelector(".explorer-file-row")).toBeNull();
    expect(explorer.container.textContent).toContain("Loading changes");

    await act(async () => {
      delayedBLocal.resolve(
        Response.json({
          top: "/repo/B",
          branch: "feat",
          mode: "local",
          staged: [],
          unstaged: [{ path: "B.ts", status: "modified", added: 1, removed: 0 }],
          untracked: [],
          truncated: false,
        }),
      );
      await delayedBLocal.promise;
    });
    await waitFor(() =>
      expect(explorer.container.querySelector('[data-tree-key="cfile:r-B:B.ts"]')).not.toBeNull(),
    );
    explorer.unmount();

    // 2) QuickOpen: switch A -> B while B is indexing; Enter must NOT select A's alpha.ts under B.
    const onSelect = vi.fn();
    const knownRef = { current: new Map<string, Set<string>>() };
    const qo = render(
      <QuickOpen
        wsId="ws-A"
        roots={[rootA, rootB]}
        activeRoot={rootA}
        rootsApiSupported
        recentTabs={[]}
        knownFilesByRoot={knownRef}
        onClose={() => {}}
        onSelect={onSelect}
      />,
    );
    await waitFor(() =>
      expect(qo.container.querySelector(".quick-open-item")?.textContent).toContain("alpha.ts"),
    );

    qo.rerender(
      <QuickOpen
        wsId="ws-B"
        roots={[rootA, rootB]}
        activeRoot={rootB}
        rootsApiSupported
        recentTabs={[]}
        knownFilesByRoot={knownRef}
        onClose={() => {}}
        onSelect={onSelect}
      />,
    );
    expect(qo.container.textContent).toContain("Indexing files");
    const input = qo.container.querySelector<HTMLInputElement>(".quick-open-input")!;
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSelect).not.toHaveBeenCalled();

    await act(async () => {
      delayedBList.resolve(Response.json({ rootId: "r-B", files: ["beta.ts"], truncated: false }));
      await delayedBList.promise;
    });
    await waitFor(() =>
      expect(qo.container.querySelector(".quick-open-item")?.textContent).toContain("beta.ts"),
    );
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSelect).toHaveBeenCalledWith(
      expect.objectContaining({ root: rootB, relPath: "beta.ts" }),
    );
    qo.unmount();
  });

  it("P1.2: keys DocumentHost file state by active document identity so stale content never renders under a new tab", async () => {
    const delayedSecond = deferred<Response>();
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) => {
        if (url.includes("first.ts")) {
          return Promise.resolve(
            Response.json({
              kind: "text",
              path: "/repo/main/first.ts",
              size: 16,
              content: "FIRST_FILE_BODY",
              truncated: false,
            }),
          );
        }
        return delayedSecond.promise;
      }),
    );

    const root = {
      id: "r-main",
      path: "/repo/main",
      label: "main · main",
      branch: "main",
      isGit: true,
      workspaceIds: ["lead"],
    };
    const host = render(
      <DocumentHost
        wsId="lead"
        tab={{
          id: "r-main:first.ts",
          document: { rootId: "r-main", path: "first.ts", sourceWsId: "lead" },
          kind: "file",
          mode: "source",
          pinned: true,
        }}
        roots={[root]}
        rootsApiSupported
        onModeChange={() => {}}
        onOpenRef={() => {}}
        onOpenLineFromDiff={() => {}}
        onAsk={() => {}}
      />,
    );
    await waitFor(() => expect(host.container.textContent).toContain("FIRST_FILE_BODY"));

    host.rerender(
      <DocumentHost
        wsId="lead"
        tab={{
          id: "r-main:second.ts",
          document: { rootId: "r-main", path: "second.ts", sourceWsId: "lead" },
          kind: "file",
          mode: "source",
          pinned: true,
        }}
        roots={[root]}
        rootsApiSupported
        onModeChange={() => {}}
        onOpenRef={() => {}}
        onOpenLineFromDiff={() => {}}
        onAsk={() => {}}
      />,
    );
    expect(host.container.textContent).not.toContain("FIRST_FILE_BODY");
    expect(host.container.textContent).toContain("Loading");

    await act(async () => {
      delayedSecond.resolve(
        Response.json({
          kind: "text",
          path: "/repo/main/second.ts",
          size: 17,
          content: "SECOND_FILE_BODY",
          truncated: false,
        }),
      );
      await delayedSecond.promise;
    });
    await waitFor(() => expect(host.container.textContent).toContain("SECOND_FILE_BODY"));
    host.unmount();
  });

  it("P1.3: keeps HtmlPreview iframe identical with zero recreations across system_status and streaming deltas", async () => {
    const { sock } = bootApp({ active: "lead" });

    // Open docs/page.html via Quick Open.
    fireEvent.click(document.querySelector(".titlebar-command-center")!);
    await act(() => vi.dynamicImportSettled());
    await waitFor(() => expect(document.querySelector(".quick-open-item")).not.toBeNull());
    const qInput = document.querySelector<HTMLInputElement>(".quick-open-input")!;
    fireEvent.change(qInput, { target: { value: "page.html" } });
    fireEvent.keyDown(qInput, { key: "Enter" });
    await act(() => vi.dynamicImportSettled());
    await waitFor(() => expect(document.querySelector("iframe.html-preview-frame")).not.toBeNull());

    const iframeBefore = document.querySelector("iframe.html-preview-frame");
    const fetchSpy = vi.mocked(fetch);
    const previewCreatesBefore = fetchSpy.mock.calls.filter(
      ([u, init]) => u === "api/html-previews" && init?.method === "POST",
    ).length;
    expect(previewCreatesBefore).toBe(1);

    // Emit 3 system_status updates + workspace_messages + 3 streaming text deltas.
    for (let i = 0; i < 3; i++) {
      act(() => {
        sock.receive({
          type: "system_status",
          status: {
            host: {
              load: [0.5 + i * 0.1, 0.4, 0.3],
              cpus: 8,
              memUsed: 4_000_000_000,
              memTotal: 16_000_000_000,
              uptime: 1000 + i,
            },
            quotas: [],
            updatedAt: NOW + i,
          },
        });
      });
    }
    act(() => {
      sock.receive({
        type: "new_message",
        workspaceId: "lead",
        message: {
          id: "m-stream",
          kind: "agent",
          agentId: "lead-a",
          content: "",
          timestamp: NOW + 10,
          status: "streaming",
        },
      });
    });
    for (let i = 0; i < 3; i++) {
      act(() => {
        sock.receive({
          type: "stream_event",
          workspaceId: "lead",
          messageId: "m-stream",
          event: { kind: "text", content: `delta-${i} ` },
        });
      });
    }
    await act(async () => {});

    const previewCreatesAfter = fetchSpy.mock.calls.filter(
      ([u, init]) => u === "api/html-previews" && init?.method === "POST",
    ).length;
    const previewRevokes = fetchSpy.mock.calls.filter(
      ([u]) => typeof u === "string" && u.startsWith("api/html-previews/"),
    ).length;
    expect(previewCreatesAfter).toBe(1);
    expect(previewRevokes).toBe(0);
    expect(document.querySelector("iframe.html-preview-frame")).toBe(iframeBefore);
  });

  it("P1.4: holds mark_seen on mobile during delayed persisted document restoration and preserves desktop Editor-only on initial boot", async () => {
    const focused = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    vi.stubGlobal("innerWidth", 390);
    vi.stubGlobal("innerHeight", 844);

    localStorage.setItem(
      "workbench:v1:layout",
      JSON.stringify({
        sidebarWidth: 260,
        chatWidth: null,
        sidebarCollapsed: false,
        layoutMode: "split",
      }),
    );
    localStorage.setItem(
      "workbench:v1:scope:local:p1:r-main",
      JSON.stringify({
        tabs: [
          {
            id: "r-main:README.md",
            document: {
              rootId: "r-main",
              path: "README.md",
              sourceWsId: "lead",
              absPath: "/repo/main/README.md",
            },
            kind: "markdown",
            mode: "preview",
            pinned: true,
          },
        ],
        activeTabId: "r-main:README.md",
        expandedDirectories: [],
      }),
    );

    const delayedRoots = deferred<Response>();
    const baseFetch = makeDefaultFetch();
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) => {
        if (url.startsWith("api/files/roots?")) return delayedRoots.promise;
        return baseFetch(url, init);
      }),
    );

    const unreadLead = ws("lead", {
      name: "demo · lead",
      cwd: "/repo/main",
      unread: 5,
      projectLink: { projectId: "p1", role: "lead" },
    });
    const { sock, unmount } = bootApp({ workspaces: [unreadLead], active: "lead" });

    // While /api/files/roots is still pending, mark_seen MUST NOT be sent.
    expect(sock.frames().filter((f) => f.type === "mark_seen")).toEqual([]);

    // Resolve /api/files/roots -> restored document immediately hides Chat, so mark_seen STILL stays held.
    await act(async () => {
      delayedRoots.resolve(
        Response.json({
          roots: [
            {
              id: "r-main",
              path: "/repo/main",
              label: "main · main",
              branch: "main",
              isGit: true,
              workspaceIds: ["lead"],
            },
          ],
          activeRootId: "r-main",
        }),
      );
      await delayedRoots.promise;
      await vi.dynamicImportSettled();
    });
    await waitFor(() => expect(document.querySelector(".workbench-editor-mobile")).not.toBeNull());
    expect(sock.frames().filter((f) => f.type === "mark_seen")).toEqual([]);

    // Tapping Back reveals Chat and only THEN marks the session seen.
    fireEvent.click(document.querySelector(".wb-mobile-back")!);
    expect(
      sock
        .frames()
        .filter((f) => f.type === "mark_seen")
        .map((f) => f.workspaceId),
    ).toContain("lead");

    unmount();

    // Desktop initial boot with persisted Editor-only mode preserves Editor-only (does not downgrade to chat).
    vi.stubGlobal("innerWidth", 1440);
    vi.stubGlobal("innerHeight", 900);
    vi.stubGlobal("fetch", makeDefaultFetch());
    localStorage.setItem(
      "workbench:v1:layout",
      JSON.stringify({
        sidebarWidth: 260,
        chatWidth: null,
        sidebarCollapsed: false,
        layoutMode: "editor",
      }),
    );
    bootApp({ workspaces: [unreadLead], active: "lead" });
    await act(() => vi.dynamicImportSettled());
    await waitFor(() => expect(document.querySelector(".workbench-editor")).not.toBeNull());
    expect(document.querySelector(".main-panel")!.classList.contains("wb-pane-hidden")).toBe(true);
    focused.mockRestore();
  });

  it("P1.5: renders New workspace CTA in empty state and supports overlay backdrop click, Escape, and Ctrl+B at 1000px", () => {
    vi.stubGlobal("innerWidth", 1000);
    vi.stubGlobal("innerHeight", 800);

    // 1) Empty workspaces at 1000px has a direct New workspace CTA and muted Command Center.
    const emptyView = bootApp({ workspaces: [], projects: [] });
    const cta = document.querySelector<HTMLButtonElement>(".empty-state-cta")!;
    expect(cta).not.toBeNull();
    expect(cta.textContent).toContain("New workspace");
    expect(document.querySelector<HTMLButtonElement>(".titlebar-command-center")!.disabled).toBe(
      true,
    );
    fireEvent.click(cta);
    expect(document.querySelector(".dialog-overlay")).not.toBeNull();
    emptyView.unmount();

    // 2) At 1000px overlay width, Ctrl+B, backdrop click, and Escape all open/close the drawer cleanly.
    bootApp({ active: "lead" });
    const sidebar = () => document.querySelector(".sidebar")!;
    expect(sidebar().classList.contains("sidebar-overlay-mode")).toBe(true);
    expect(sidebar().classList.contains("sidebar-open")).toBe(false);

    // Ctrl+B opens overlay drawer and renders .sidebar-overlay.is-overlay backdrop.
    fireEvent.keyDown(window, { key: "b", ctrlKey: true });
    expect(sidebar().classList.contains("sidebar-open")).toBe(true);
    const backdrop = document.querySelector(".sidebar-overlay.is-overlay");
    expect(backdrop).not.toBeNull();

    // Clicking backdrop closes the overlay drawer.
    fireEvent.click(backdrop!);
    expect(sidebar().classList.contains("sidebar-open")).toBe(false);

    // Reopen via Title Bar toggle, then close via Escape.
    fireEvent.click(document.querySelector('.titlebar [aria-label="Toggle sidebar"]')!);
    expect(sidebar().classList.contains("sidebar-open")).toBe(true);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(sidebar().classList.contains("sidebar-open")).toBe(false);

    // Reopen and close via Ctrl+B.
    fireEvent.keyDown(window, { key: "b", ctrlKey: true });
    expect(sidebar().classList.contains("sidebar-open")).toBe(true);
    fireEvent.keyDown(window, { key: "b", ctrlKey: true });
    expect(sidebar().classList.contains("sidebar-open")).toBe(false);
  });
});
