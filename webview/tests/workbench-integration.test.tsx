// Comprehensive Phase 1 Left Editor Workbench integration tests:
// - Explorer lazy expand, reveal-active-file, filter, truncation & keyboard nav
// - ChangesSidebar Local (Staged/Unstaged/Untracked) & Branch toggle + legacy fallback
// - Quick Open (Cmd/Ctrl+P, Shift+Enter pin, file:line, legacy 404 fallback)
// - EditorTabBar context menu (Pin, Close Others, Copy Path, Reveal) & Alt+W
// - DocumentHost pluggable DocumentViewerProps seam, sandboxed HTML preview, diff line jump
// - Mobile 390px full-screen document flow & unread markSeen pause
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, fireEvent, act, waitFor } from "@testing-library/react";
import { App } from "../src/App";
import { DocumentHost, type DocumentViewerProps } from "../src/workbench/DocumentHost";
import { ExplorerView } from "../src/workbench/ExplorerView";
import { parseDiff } from "../src/panels/ChangesView";
import type { Project, Workspace } from "../src/state/useServer";
import { FakeSocket } from "./fakeSocket";

const NOW = Date.now();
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

describe("Phase 1 workbench integration", () => {
  let failListEndpoint = false;
  let truncatedDir = false;

  beforeEach(() => {
    failListEndpoint = false;
    truncatedDir = false;
    stubStorage();
    vi.stubGlobal("innerWidth", 1723);
    vi.stubGlobal("innerHeight", 960);
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) => {
        if (url === "api/html-previews") {
          return Promise.resolve(Response.json({ error: "not found" }, { status: 404 }));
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
          if (failListEndpoint) {
            return Promise.resolve(Response.json({ error: "Not found" }, { status: 404 }));
          }
          return Promise.resolve(
            Response.json({
              rootId: "r-main",
              files: ["src/nested/deep.ts", "src/index.ts", "docs/page.html", "README.md"],
              truncated: true,
              generation: 1,
            }),
          );
        }
        if (url.startsWith("api/diff/file?")) {
          return Promise.resolve(
            Response.json({
              path: "src/index.ts",
              binary: false,
              truncated: false,
              diff: "@@ -1,2 +1,3 @@\n const a = 1;\n+const b = 2;\n export { a };\n",
            }),
          );
        }
        if (url.startsWith("api/diff?")) {
          if (url.includes("mode=branch")) {
            return Promise.resolve(
              Response.json({
                top: "/repo/main",
                branch: "main",
                base: "origin/main",
                against: "a".repeat(40),
                files: [{ path: "src/index.ts", status: "modified", added: 1, removed: 0 }],
                truncated: false,
              }),
            );
          }
          return Promise.resolve(
            Response.json({
              top: "/repo/main",
              branch: "main",
              mode: "local",
              staged: [{ path: "src/index.ts", status: "modified", added: 1, removed: 0 }],
              unstaged: [{ path: "src/index.ts", status: "modified", added: 2, removed: 1 }],
              untracked: [{ path: "todo.md", status: "untracked", added: 4, removed: 0 }],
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
                truncated: truncatedDir,
                entries: [
                  { name: ".git", dir: false, size: 42 },
                  { name: "node_modules", dir: true, size: 0 },
                  { name: "src", dir: true, size: 0 },
                  { name: "README.md", dir: false, size: 10 },
                ],
              }),
            );
          }
          if (p === "src" || p === "/repo/main/src") {
            return Promise.resolve(
              Response.json({
                kind: "dir",
                path: "/repo/main/src",
                truncated: false,
                entries: [
                  { name: "nested", dir: true, size: 0 },
                  { name: "index.ts", dir: false, size: 30 },
                ],
              }),
            );
          }
          if (p === "src/nested" || p === "/repo/main/src/nested") {
            return Promise.resolve(
              Response.json({
                kind: "dir",
                path: "/repo/main/src/nested",
                truncated: false,
                entries: [{ name: "deep.ts", dir: false, size: 20 }],
              }),
            );
          }
          if (p.endsWith("page.html")) {
            return Promise.resolve(
              Response.json({
                kind: "text",
                path: "/repo/main/docs/page.html",
                size: 20,
                content: "<h1>Hello</h1>",
                truncated: false,
              }),
            );
          }
          return Promise.resolve(
            Response.json({
              kind: "text",
              path: p.startsWith("/") ? p : `/repo/main/${p}`,
              size: 40,
              content: "const a = 1;\nconst b = 2;\nexport { a };\n",
              truncated: false,
            }),
          );
        }
        throw new Error(`Unexpected fetch: ${url}`);
      }),
    );
    FakeSocket.instances = [];
    vi.stubGlobal("WebSocket", FakeSocket);
    Element.prototype.scrollIntoView = vi.fn();
  });

  afterEach(() => vi.unstubAllGlobals());

  function boot(active = "lead") {
    localStorage.setItem("activeWsId", active);
    const utils = render(<App />);
    const sock = FakeSocket.instances.at(-1)!;
    act(() => sock.open());
    act(() =>
      sock.receive({
        type: "init",
        workspaces: [lead, worker],
        config: { presets: [], models: [], commands: [], hosts: {} },
        hosts: [],
        projects: [project],
      }),
    );
    return { ...utils, sock };
  }

  it("supports Quick Open Shift+Enter pin, tab context menu Reveal in Explorer, and Alt+W close", async () => {
    boot("lead");
    // Open Quick Open with Ctrl+K, open src/nested/deep.ts pinned via Shift+Enter.
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    await act(() => vi.dynamicImportSettled());
    await waitFor(() => expect(document.querySelector(".quick-open-item")).not.toBeNull());
    expect(document.querySelector(".quick-open-warn")?.textContent).toContain("Index truncated");

    const qInput = document.querySelector<HTMLInputElement>(".quick-open-input")!;
    fireEvent.change(qInput, { target: { value: "deep.ts" } });
    fireEvent.keyDown(qInput, { key: "Enter", shiftKey: true });
    await act(() => vi.dynamicImportSettled());
    await waitFor(() => expect(document.querySelector(".wb-tab")).not.toBeNull());
    expect(document.querySelector(".wb-tab")!.className).not.toContain("wb-tab-preview");

    // Right-click tab -> Reveal in Explorer expands ancestor chain src -> nested -> deep.ts.
    fireEvent.contextMenu(document.querySelector(".wb-tab")!, { clientX: 100, clientY: 50 });
    fireEvent.click(
      [...document.querySelectorAll('.wb-context-menu [role="menuitem"]')].find(
        (b) => b.textContent === "Reveal in Explorer",
      )!,
    );
    await act(() => vi.dynamicImportSettled());
    await waitFor(() =>
      expect(
        [...document.querySelectorAll(".explorer-file-row")].some((el) =>
          el.textContent?.includes("deep.ts"),
        ),
      ).toBe(true),
    );

    // Alt+W closes the active tab and returns to Chat-only.
    fireEvent.keyDown(window, { key: "w", altKey: true });
    expect(document.querySelector(".workbench-editor")).toBeNull();
  });

  it("falls back cleanly in Quick Open when /api/files/list returns 404, and shows Explorer truncation", async () => {
    failListEndpoint = true;
    truncatedDir = true;
    boot("lead");
    fireEvent.click(document.querySelector(".sidebar-files-pane .sidebar-pane-toggle")!);
    await act(() => vi.dynamicImportSettled());
    await waitFor(() => expect(document.querySelector(".explorer-note")).not.toBeNull());
    expect(document.querySelector(".explorer-note")?.textContent).toContain(
      "Only the first entries are listed",
    );

    fireEvent.click(document.querySelector('.sidebar-files-pane [aria-label="Quick Open"]')!);
    await act(() => vi.dynamicImportSettled());
    await waitFor(() => expect(document.querySelector(".quick-open-item")).not.toBeNull());
    expect(document.querySelector(".quick-open-item")?.textContent).toContain("README.md");
    expect(document.querySelector(".quick-open-warn")?.textContent).toContain(
      "Loaded folders only",
    );
  });

  it("unifies Changes as a filter/highlight toggle on Files with MM partial staging, Local/Staged/Branch scope dropdown, and diff-to-source jump", async () => {
    boot("lead");
    // One-click from collapsed Files: clicking the Changes toggle expands Files directly in Changes mode.
    fireEvent.click(document.querySelector(".sidebar-files-pane .files-changes-toggle")!);
    await act(() => vi.dynamicImportSettled());
    await waitFor(() => expect(document.querySelector(".explorer-file-row")).not.toBeNull());

    // Partially staged src/index.ts appears ONCE with MM status letter; todo.md appears with ?.
    const rows = [...document.querySelectorAll(".explorer-file-row")];
    const indexRows = rows.filter(
      (el) => el.querySelector(".explorer-name")?.textContent === "index.ts",
    );
    expect(indexRows).toHaveLength(1);
    expect(indexRows[0].querySelector(".explorer-git-status")?.textContent).toBe("MM");
    expect(rows.some((el) => el.querySelector(".explorer-name")?.textContent === "todo.md")).toBe(
      true,
    );

    // Clicking partially staged index.ts opens Unstaged diff first; EditorStage comparison pill switches to Staged.
    fireEvent.click(indexRows[0]);
    await act(() => vi.dynamicImportSettled());
    await waitFor(() => expect(document.querySelector(".diff-view")).not.toBeNull());
    expect(document.querySelector(".wb-pill-diff")?.textContent).toBe("Index → Working tree");
    fireEvent.click(document.querySelector(".wb-pill-diff")!);
    fireEvent.click(
      [...document.querySelectorAll('[role="menuitemradio"]')].find((b) =>
        b.textContent?.includes("Staged"),
      )!,
    );
    await waitFor(() =>
      expect(document.querySelector(".wb-pill-diff")?.textContent).toBe("HEAD → Index"),
    );

    // Click new-side line number 2 in diff to jump to source file at line 2.
    const jumpBtn = [...document.querySelectorAll(".diff-num-jump")].find(
      (b) => b.textContent === "2",
    )!;
    fireEvent.click(jumpBtn);
    await waitFor(() => expect(document.querySelector(".code-mark")).not.toBeNull());
    expect((document.querySelector(".code-mark") as HTMLElement).style.top).toBe("18px");

    // Switch Files scope dropdown to Branch and verify header updates.
    fireEvent.click(document.querySelector(".files-scope-trigger")!);
    fireEvent.click(
      [...document.querySelectorAll('[role="menuitemradio"]')].find((b) =>
        b.textContent?.includes("Branch"),
      )!,
    );
    await waitFor(() =>
      expect(document.querySelector(".files-scope-trigger")?.textContent).toContain("vs main"),
    );

    // Turning off Changes filter returns to normal Explorer file tree.
    fireEvent.click(document.querySelector(".sidebar-files-pane .files-changes-toggle")!);
    await waitFor(() =>
      expect(
        [...document.querySelectorAll(".explorer-name")].some(
          (el) => el.textContent === "README.md",
        ),
      ).toBe(true),
    );
  });

  it("renders mobile 390px full-screen document view, pauses markSeen, and returns to Chat on Back", async () => {
    const focused = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    vi.stubGlobal("innerWidth", 390);
    vi.stubGlobal("innerHeight", 844);
    const { sock } = boot("lead");

    // Open mobile drawer via hamburger, expand Files pane, open README.md.
    fireEvent.click(document.querySelector(".mobile-menu-btn")!);
    expect(document.querySelector(".sidebar")!.className).toContain("sidebar-open");
    fireEvent.click(document.querySelector(".sidebar-files-pane .sidebar-pane-toggle")!);
    await act(() => vi.dynamicImportSettled());
    await waitFor(() => expect(document.querySelector(".explorer-file-row")).not.toBeNull());
    fireEvent.click(document.querySelector(".explorer-file-row")!);
    await act(() => vi.dynamicImportSettled());
    await waitFor(() => expect(document.querySelector(".workbench-editor-mobile")).not.toBeNull());

    // Mobile full-screen document hides chat and pauses mark_seen.
    expect(document.querySelector(".main-panel")!.classList.contains("wb-pane-hidden")).toBe(true);
    sock.sent = [];
    act(() => {
      sock.receive({
        type: "new_message",
        workspaceId: "lead",
        message: {
          id: "m-mob",
          kind: "agent",
          agentId: "lead-a",
          content: "reply",
          timestamp: NOW,
          status: "done",
        },
      });
    });
    expect(sock.frames().filter((f) => f.type === "mark_seen")).toEqual([]);

    // Tap Back -> returns to Chat and marks seen.
    fireEvent.click(document.querySelector(".wb-mobile-back")!);
    expect(document.querySelector(".main-panel")!.classList.contains("wb-pane-hidden")).toBe(false);
    expect(
      sock
        .frames()
        .filter((f) => f.type === "mark_seen")
        .map((f) => f.workspaceId),
    ).toContain("lead");
    focused.mockRestore();
  });

  it("supports pluggable DocumentViewerProps seam and sandboxed HTML preview", async () => {
    const CustomMd = ({ content, mode, onModeChange }: DocumentViewerProps) => (
      <div data-testid="custom-md" data-mode={mode}>
        <span>{content}</span>
        <button type="button" onClick={() => onModeChange("source")}>
          to-source
        </button>
      </div>
    );

    const onModeChange = vi.fn();
    const mdView = render(
      <DocumentHost
        wsId="lead"
        tab={{
          id: "r-main:README.md",
          document: { rootId: "r-main", path: "README.md", sourceWsId: "lead" },
          kind: "markdown",
          mode: "preview",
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
        viewers={{ markdown: CustomMd }}
        onModeChange={onModeChange}
        onOpenRef={() => {}}
        onOpenLineFromDiff={() => {}}
        onAsk={() => {}}
      />,
    );
    await waitFor(() => expect(mdView.queryByTestId("custom-md")).not.toBeNull());
    fireEvent.click(mdView.getByText("to-source"));
    expect(onModeChange).toHaveBeenCalledWith("source");
    mdView.unmount();

    const htmlView = render(
      <DocumentHost
        wsId="lead"
        tab={{
          id: "r-main:docs/page.html",
          document: { rootId: "r-main", path: "docs/page.html", sourceWsId: "lead" },
          kind: "html",
          mode: "preview",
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
      expect(htmlView.container.querySelector("iframe.html-preview-frame")).not.toBeNull(),
    );
    expect(htmlView.container.querySelector("iframe")!.getAttribute("sandbox")).toBe("");
    htmlView.unmount();
  });

  it("falls back gracefully in ExplorerView Changes mode when server returns legacy branch diff for mode=local", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(
          Response.json({
            top: "/repo/main",
            branch: "main",
            base: "origin/main",
            against: "a".repeat(40),
            files: [{ path: "legacy.ts", status: "modified", added: 1, removed: 0 }],
            truncated: false,
          }),
        ),
      ),
    );
    const { container } = render(
      <ExplorerView
        wsId="lead"
        root={{
          id: "r-main",
          path: "/repo/main",
          label: "main · main",
          branch: "main",
          isGit: true,
          workspaceIds: ["lead"],
        }}
        rootsApiSupported={false}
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
        onOpenDiff={() => {}}
        rememberKnownFiles={() => {}}
      />,
    );
    await waitFor(() => expect(container.querySelector(".explorer-file-row")).not.toBeNull());
    expect(container.querySelector(".explorer-file-row")?.textContent).toContain("legacy.ts");
  });

  it("preserves persisted pinned tabs across reload, refreshes active diff via overflow menu, and opens overlay sidebar on Reveal", async () => {
    // Seed 2 persisted pinned tabs in server scope `r-main` before boot.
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
          {
            id: "r-main:src/index.ts",
            document: {
              rootId: "r-main",
              path: "src/index.ts",
              sourceWsId: "lead",
              absPath: "/repo/main/src/index.ts",
            },
            kind: "file",
            mode: "source",
            pinned: true,
          },
        ],
        activeTabId: "r-main:src/index.ts",
        expandedDirectories: [],
      }),
    );
    localStorage.setItem(
      "workbench:v1:layout",
      JSON.stringify({
        sidebarWidth: 260,
        chatWidth: null,
        sidebarCollapsed: false,
        layoutMode: "split",
      }),
    );

    boot("lead");
    await act(() => vi.dynamicImportSettled());
    await waitFor(() => expect(document.querySelectorAll(".wb-tab")).toHaveLength(2));

    // Files pane defaults collapsed and expands/collapses cleanly on click.
    const filesToggle = document.querySelector(".sidebar-files-pane .sidebar-pane-toggle")!;
    expect(filesToggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(filesToggle);
    await act(() => vi.dynamicImportSettled());
    await waitFor(() => expect(document.querySelector(".explorer-file-row")).not.toBeNull());
    fireEvent.click(filesToggle);
    expect(filesToggle.getAttribute("aria-expanded")).toBe("false");

    // At overlay width (1000px), Reveal in Explorer opens the overlay sidebar and expands Files.
    act(() => {
      vi.stubGlobal("innerWidth", 1000);
      window.dispatchEvent(new Event("resize"));
    });
    fireEvent.contextMenu(document.querySelector(".wb-tab.active")!, { clientX: 80, clientY: 40 });
    fireEvent.click(
      [...document.querySelectorAll('.wb-context-menu [role="menuitem"]')].find(
        (b) => b.textContent === "Reveal in Explorer",
      )!,
    );
    expect(document.querySelector(".sidebar")!.className).toContain("sidebar-open");
    expect(
      document
        .querySelector(".sidebar-files-pane .sidebar-pane-toggle")
        ?.getAttribute("aria-expanded"),
    ).toBe("true");

    // Refreshing Explorer via ··· menu re-fetches an already-open diff tab.
    const fetchSpy = vi.mocked(fetch);
    fireEvent.click(document.querySelector(".sidebar-files-pane .files-changes-toggle")!);
    await act(() => vi.dynamicImportSettled());
    await waitFor(() => expect(document.querySelector(".explorer-file-row")).not.toBeNull());
    fireEvent.click(document.querySelector(".explorer-file-row")!);
    await act(() => vi.dynamicImportSettled());
    await waitFor(() => expect(document.querySelector(".diff-view")).not.toBeNull());
    const diffCallsBefore = fetchSpy.mock.calls.filter(
      ([u]) => typeof u === "string" && u.startsWith("api/diff/file?"),
    ).length;
    fireEvent.click(document.querySelector('[aria-label="More Explorer actions"]')!);
    fireEvent.click(
      [...document.querySelectorAll('.sidebar-popover-menu [role="menuitem"]')].find(
        (b) => b.textContent === "Refresh",
      )!,
    );
    await waitFor(() => {
      const diffCallsAfter = fetchSpy.mock.calls.filter(
        ([u]) => typeof u === "string" && u.startsWith("api/diff/file?"),
      ).length;
      expect(diffCallsAfter).toBeGreaterThan(diffCallsBefore);
    });
  });

  it("renders flat two-pane VS Code sidebar with zero active-session card, hides .git, dims vendor dirs, and keeps Files open across sessions", async () => {
    boot();
    expect(document.querySelector(".ws-active-card")).toBeNull();
    expect(document.querySelector(".ws-inline-panel")).toBeNull();
    expect(document.querySelector(".sidebar-workspaces-pane")).not.toBeNull();
    expect(document.querySelector(".sidebar-files-pane")).not.toBeNull();
    // On-demand message search is hidden at rest.
    expect(document.querySelector(".search-bar")).toBeNull();

    // Expand Files: horizontal sash appears, .git is hidden, node_modules is dimmed, src is normal.
    fireEvent.click(document.querySelector(".sidebar-files-pane .sidebar-pane-toggle")!);
    await act(() => vi.dynamicImportSettled());
    await waitFor(() => expect(document.querySelector(".explorer-dir-row")).not.toBeNull());
    expect(document.querySelector(".sidebar-pane-sash")).not.toBeNull();
    const rowNames = [...document.querySelectorAll(".explorer-row .explorer-name")].map(
      (el) => el.textContent,
    );
    expect(rowNames).not.toContain(".git");
    expect(rowNames).toContain("node_modules");
    expect(rowNames).toContain("src");
    const nmRow = [...document.querySelectorAll(".explorer-dir-row")].find(
      (el) => el.querySelector(".explorer-name")?.textContent === "node_modules",
    );
    expect(nmRow?.classList.contains("explorer-dim")).toBe(true);

    // Selecting the worker session keeps Files globally expanded and updates its branch label.
    const workerRow = [...document.querySelectorAll(".task-item")].find((el) =>
      el.textContent?.includes("worker-wt"),
    )!;
    fireEvent.click(workerRow);
    await act(async () => {});
    expect(
      document
        .querySelector(".sidebar-files-pane .sidebar-pane-toggle")
        ?.getAttribute("aria-expanded"),
    ).toBe("true");
    expect(document.querySelector(".sidebar-files-pane .sidebar-pane-meta")?.textContent).toBe(
      "feat/x",
    );
  });

  it("keeps an open diff tab stable without refetching or flickering during streaming workspace updates", async () => {
    const baseFetch = vi.mocked(fetch).getMockImplementation()!;
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) => {
        if (url.startsWith("api/files/roots?")) {
          return Promise.resolve(Response.json({ error: "not found" }, { status: 404 }));
        }
        return baseFetch(url);
      }),
    );

    const { sock } = boot("lead");
    fireEvent.click(document.querySelector(".sidebar-files-pane .files-changes-toggle")!);
    await act(() => vi.dynamicImportSettled());
    await waitFor(() => expect(document.querySelector(".explorer-file-row")).not.toBeNull());
    fireEvent.click(document.querySelector(".explorer-file-row")!);
    await act(() => vi.dynamicImportSettled());
    await waitFor(() => expect(document.querySelector(".diff-view")).not.toBeNull());

    const fetchSpy = vi.mocked(fetch);
    const diffCallsBefore = fetchSpy.mock.calls.filter(
      ([u]) => typeof u === "string" && u.startsWith("api/diff/file?"),
    ).length;

    // Stream several workspace_updated and new_message frames: diff must NOT refetch or unmount.
    for (let i = 0; i < 3; i++) {
      act(() => {
        sock.receive({
          type: "workspace_updated",
          workspace: { ...lead, lastMessageAt: NOW + i + 1 },
        });
        sock.receive({
          type: "new_message",
          workspaceId: "lead",
          message: {
            id: `stream-${i}`,
            kind: "agent",
            agentId: "lead-a",
            content: `chunk ${i}`,
            timestamp: NOW + i + 1,
            status: "done",
          },
        });
      });
    }
    await act(async () => {});
    const diffCallsAfter = fetchSpy.mock.calls.filter(
      ([u]) => typeof u === "string" && u.startsWith("api/diff/file?"),
    ).length;
    expect(diffCallsAfter).toBe(diffCallsBefore);
    expect(document.querySelector(".diff-view")).not.toBeNull();
  });

  it("collapses Workspaces and Files independently so both can stay collapsed without reopening each other", async () => {
    boot("lead");
    const wsToggle = () => document.querySelector(".sidebar-workspaces-pane .sidebar-pane-toggle")!;
    const filesToggle = () => document.querySelector(".sidebar-files-pane .sidebar-pane-toggle")!;

    expect(wsToggle().getAttribute("aria-expanded")).toBe("true");
    expect(filesToggle().getAttribute("aria-expanded")).toBe("false");

    // Collapsing Workspaces does NOT forcibly expand Files — both can be collapsed cleanly.
    fireEvent.click(wsToggle());
    expect(wsToggle().getAttribute("aria-expanded")).toBe("false");
    expect(filesToggle().getAttribute("aria-expanded")).toBe("false");
    expect(document.querySelector(".sidebar-workspaces-pane .sidebar-pane-body")).toBeNull();
    expect(document.querySelector(".sidebar-pane-sash")).toBeNull();

    // Expanding Files while Workspaces stays collapsed fills the sidebar cleanly.
    fireEvent.click(filesToggle());
    await act(() => vi.dynamicImportSettled());
    await waitFor(() => expect(document.querySelector(".explorer-dir-row")).not.toBeNull());
    expect(wsToggle().getAttribute("aria-expanded")).toBe("false");
    expect(filesToggle().getAttribute("aria-expanded")).toBe("true");
    expect((document.querySelector(".sidebar-files-pane") as HTMLElement).style.flex).toBe(
      "1 1 0px",
    );

    // Collapsing Files again leaves Workspaces collapsed (never unexpectedly reopens Workspaces).
    fireEvent.click(filesToggle());
    expect(wsToggle().getAttribute("aria-expanded")).toBe("false");
    expect(filesToggle().getAttribute("aria-expanded")).toBe("false");

    // Re-expanding both restores the horizontal sash cleanly.
    fireEvent.click(wsToggle());
    fireEvent.click(filesToggle());
    expect(wsToggle().getAttribute("aria-expanded")).toBe("true");
    expect(filesToggle().getAttribute("aria-expanded")).toBe("true");
    expect(document.querySelector(".sidebar-workspaces-pane .sidebar-pane-body")).not.toBeNull();
    expect(document.querySelector(".sidebar-pane-sash")).not.toBeNull();
    await waitFor(() => expect(document.querySelector(".explorer-dir-row")).not.toBeNull());
  });

  it("keeps the dragged sash position when collapsing Files instead of snapping Files to the bottom", async () => {
    boot("lead");
    const wsPane = () => document.querySelector(".sidebar-workspaces-pane") as HTMLElement;
    const filesToggle = () => document.querySelector(".sidebar-files-pane .sidebar-pane-toggle")!;
    const sash = () => document.querySelector(".sidebar-pane-sash");

    // Fresh default: Files is collapsed and docked at bottom (Workspaces fills 100%).
    expect(wsPane().style.flex).toBe("1 1 0px");
    expect(sash()).not.toBeNull();

    // Expand Files, move the sash up via keyboard (filesRatio 0.45 -> 0.55).
    fireEvent.click(filesToggle());
    await act(() => vi.dynamicImportSettled());
    fireEvent.keyDown(sash()!, { key: "ArrowUp" });
    fireEvent.keyDown(sash()!, { key: "ArrowUp" });
    expect(sash()!.getAttribute("aria-valuenow")).toBe("55");

    // Collapse Files: Workspaces keeps the 45% split height and sash stays right there.
    fireEvent.click(filesToggle());
    expect(filesToggle().getAttribute("aria-expanded")).toBe("false");
    expect(sash()).not.toBeNull();
    expect(sash()!.getAttribute("aria-valuenow")).toBe("55");
    expect(wsPane().style.flex).toMatch(/^0 0 calc\(.*0\.45/);

    // Re-expanding Files keeps the exact same 55% ratio without jumping.
    fireEvent.click(filesToggle());
    expect(filesToggle().getAttribute("aria-expanded")).toBe("true");
    expect(sash()!.getAttribute("aria-valuenow")).toBe("55");
    expect((document.querySelector(".sidebar-files-pane") as HTMLElement).style.flex).toBe(
      "550 1 0px",
    );

    // Double-clicking the sash while Files is collapsed docks Files cleanly to the bottom,
    // while preserving the saved split ratio for the next expand.
    fireEvent.click(filesToggle());
    fireEvent.doubleClick(sash()!);
    expect(wsPane().style.flex).toBe("1 1 0px");
    fireEvent.click(filesToggle());
    expect(sash()!.getAttribute("aria-valuenow")).toBe("55");
    await waitFor(() => expect(document.querySelector(".explorer-dir-row")).not.toBeNull());
  });

  it("mobile: preserves sash position on Files collapse, enters/resets Diff-Focus from header shortcut, and keeps drawer open on Back", async () => {
    vi.stubGlobal("innerWidth", 402);
    vi.stubGlobal("innerHeight", 874);
    boot("lead");

    const wsPane = () => document.querySelector(".sidebar-workspaces-pane") as HTMLElement;
    const wsToggle = () => document.querySelector(".sidebar-workspaces-pane .sidebar-pane-toggle")!;
    const filesToggle = () => document.querySelector(".sidebar-files-pane .sidebar-pane-toggle")!;
    const sash = () => document.querySelector(".sidebar-pane-sash");
    const filesRailBtn = () =>
      document.querySelector(".header-rail .rail-btn:not(.rail-page)") as HTMLButtonElement;

    // 1) Mobile sash is present and collapsing Files keeps the split position instead of snapping to bottom.
    fireEvent.click(document.querySelector(".mobile-menu-btn")!);
    fireEvent.click(filesToggle());
    await act(() => vi.dynamicImportSettled());
    expect(sash()).not.toBeNull();
    fireEvent.keyDown(sash()!, { key: "ArrowUp" }); // 0.45 -> 0.50
    fireEvent.click(filesToggle());
    expect(filesToggle().getAttribute("aria-expanded")).toBe("false");
    expect(wsPane().style.flex).toMatch(/^0 0 calc\(.*0\.5/);
    // Close drawer before testing header Diff-Focus shortcut.
    fireEvent.click(document.querySelector(".sidebar-overlay")!);
    expect(document.querySelector(".sidebar")!.classList.contains("sidebar-open")).toBe(false);

    // 2) Tapping header Files shortcut folds Workspaces, opens Files in Changes mode, and opens drawer.
    fireEvent.click(filesRailBtn());
    await act(() => vi.dynamicImportSettled());
    expect(document.querySelector(".sidebar")!.classList.contains("sidebar-open")).toBe(true);
    expect(wsToggle().getAttribute("aria-expanded")).toBe("false");
    expect(filesToggle().getAttribute("aria-expanded")).toBe("true");
    expect(document.querySelector(".files-changes-toggle")!.classList.contains("is-active")).toBe(
      true,
    );
    await waitFor(() => expect(document.querySelector(".explorer-file-row")).not.toBeNull());

    // 3) Opening a diff and tapping Back re-opens the Files/Changes drawer for continuous diff review.
    fireEvent.click(document.querySelector(".explorer-file-row")!);
    await act(() => vi.dynamicImportSettled());
    await waitFor(() => expect(document.querySelector(".workbench-editor-mobile")).not.toBeNull());
    expect(document.querySelector(".sidebar")!.classList.contains("sidebar-open")).toBe(false);

    fireEvent.click(document.querySelector(".wb-mobile-back")!);
    expect(document.querySelector(".sidebar")!.classList.contains("sidebar-open")).toBe(true);
    expect(wsToggle().getAttribute("aria-expanded")).toBe("false");
    expect(filesToggle().getAttribute("aria-expanded")).toBe("true");

    // 4) Closing drawer and tapping header Files shortcut again resets back to pre-click state.
    fireEvent.click(document.querySelector(".sidebar-overlay")!);
    expect(filesRailBtn().getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(filesRailBtn());
    expect(document.querySelector(".sidebar")!.classList.contains("sidebar-open")).toBe(false);
    expect(wsToggle().getAttribute("aria-expanded")).toBe("true");
    expect(filesToggle().getAttribute("aria-expanded")).toBe("false");
    expect(wsPane().style.flex).toMatch(/^0 0 calc\(.*0\.5/);
    expect(filesRailBtn().getAttribute("aria-pressed")).toBe("false");
  });

  it("parses combined @@@ conflict diffs into visible hunk/add/del rows", () => {
    const rows = parseDiff(
      "@@@ -1,1 -1,1 +1,5 @@@\n++<<<<<<< HEAD\n +main\n++=======\n+ side\n++>>>>>>> side\n",
    );
    expect(rows[0]).toMatchObject({ kind: "hunk" });
    expect(rows.filter((r) => r.kind === "add")).toHaveLength(5);
  });
});
