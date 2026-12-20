// Left Editor Workbench (Topology A) in the app: activity bar, resizable
// sidebar & split, Explorer, Quick Open, tab lifecycle, unread markSeen when
// chat is hidden, chat header title, and phone composer behavior.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, fireEvent, act, waitFor } from "@testing-library/react";
import { App } from "../src/App";
import type { Project, Workspace } from "../src/state/useServer";
import { FakeSocket } from "./fakeSocket";

const NOW = Date.now();
const ws = (id: string, over: Partial<Workspace> = {}): Workspace => ({
  id,
  name: id,
  project: "clice",
  hostId: "local",
  cwd: `/repo/${id}`,
  git: null,
  pr: null,
  agents: [{ id: `${id}-a`, name: "A", model: "m", avatar: "A", color: "#fff", isDefault: true }],
  messages: [],
  createdAt: NOW - 5000,
  lastMessageAt: NOW - 5000,
  ...over,
});
const project: Project = {
  id: "p1",
  name: "clice",
  root: "/repo/clice",
  leadWorkspaceId: "lead",
  createdAt: 0,
  objectives: [],
};
const lead = ws("lead", {
  name: "clice · lead",
  cwd: "/repo/clice",
  projectLink: { projectId: "p1", role: "lead" },
});
const worker = ws("w1", { name: "modules", projectLink: { projectId: "p1", role: "worker" } });

beforeEach(() => {
  const store = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, String(v)),
    removeItem: (k: string) => void store.delete(k),
    clear: () => store.clear(),
  });
  vi.stubGlobal("innerWidth", 1723);
  vi.stubGlobal("innerHeight", 960);
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) => {
      if (url.startsWith("api/files/roots?")) {
        return Promise.resolve(
          Response.json({
            roots: [
              {
                id: "r-clice",
                path: "/repo/clice",
                label: "clice · main",
                branch: "main",
                isGit: true,
                workspaceIds: ["lead"],
              },
              {
                id: "r-w1",
                path: "/repo/w1",
                label: "w1 · feat",
                branch: "feat",
                isGit: true,
                workspaceIds: ["w1"],
              },
            ],
            activeRootId: url.includes("ws=w1") ? "r-w1" : "r-clice",
          }),
        );
      }
      if (url.startsWith("api/files/list?")) {
        return Promise.resolve(
          Response.json({
            rootId: "r-clice",
            files: ["src/App.tsx", "src/main.tsx", "README.md"],
            truncated: false,
            generation: 1,
          }),
        );
      }
      if (url.startsWith("api/diff?")) {
        return Promise.resolve(
          Response.json({
            top: "/repo/clice",
            branch: "main",
            mode: "local",
            staged: [],
            unstaged: [{ path: "src/App.tsx", status: "modified", added: 3, removed: 1 }],
            untracked: [],
            truncated: false,
          }),
        );
      }
      if (url.startsWith("api/file?")) {
        const q = new URLSearchParams(url.split("?")[1]);
        const p = q.get("path") ?? ".";
        if (p === "." || p === "/repo/clice") {
          return Promise.resolve(
            Response.json({
              kind: "dir",
              path: "/repo/clice",
              truncated: false,
              entries: [
                { name: "src", dir: true, size: 0 },
                { name: "README.md", dir: false, size: 12 },
              ],
            }),
          );
        }
        if (p === "src" || p === "/repo/clice/src") {
          return Promise.resolve(
            Response.json({
              kind: "dir",
              path: "/repo/clice/src",
              truncated: false,
              entries: [
                { name: "App.tsx", dir: false, size: 40 },
                { name: "main.tsx", dir: false, size: 20 },
              ],
            }),
          );
        }
        return Promise.resolve(
          Response.json({
            kind: "text",
            path: `/repo/clice/${p}`,
            size: 30,
            content: "line1\nline2\nline3\n",
            truncated: false,
          }),
        );
      }
      throw new Error("Unexpected request " + url);
    }),
  );
  FakeSocket.instances = [];
  vi.stubGlobal("WebSocket", FakeSocket);
  Element.prototype.scrollIntoView = vi.fn();
});
afterEach(() => vi.unstubAllGlobals());

function boot(active: string, workspaces = [lead, worker]) {
  localStorage.setItem("activeWsId", active);
  const utils = render(<App />);
  const sock = FakeSocket.instances.at(-1)!;
  act(() => sock.open());
  act(() =>
    sock.receive({
      type: "init",
      workspaces,
      config: { presets: [], models: [], commands: [], hosts: {} },
      hosts: [],
      projects: [project],
    }),
  );
  return { ...utils, sock };
}

const toggleInline = async (label: string) => {
  fireEvent.click(document.querySelector(`.ws-inline-panel [aria-label="${label}"]`)!);
  await act(() => vi.dynamicImportSettled());
};

const resize = (width: number, height = 960) =>
  act(() => {
    vi.stubGlobal("innerWidth", width);
    vi.stubGlobal("innerHeight", height);
    window.dispatchEvent(new Event("resize"));
  });

describe("the chat header's title", () => {
  it("names the folder unless the session's name already starts with it as a word", () => {
    const first = boot("lead");
    expect(document.querySelector(".panel-title")!.textContent).toBe("clice · lead");
    first.unmount();
    const second = boot("w1");
    expect(document.querySelector(".panel-title")!.textContent).toBe("modules — clice");
    second.unmount();
    boot("x", [ws("x", { name: "clicer perf" })]);
    expect(document.querySelector(".panel-title")!.textContent).toBe("clicer perf — clice");
  });
});

describe("Topology A workbench layout, Explorer, Quick Open, and tabs", () => {
  it("keeps Chat-only by default, lazily expands inline Explorer under active session, and enforces preview vs pinned tab semantics", async () => {
    boot("lead");
    expect(document.querySelector(".workbench-editor")).toBeNull();
    expect(document.querySelector(".side-rail")).toBeNull();
    expect(document.querySelector(".activity-bar")).toBeNull();

    await toggleInline("Files");
    await waitFor(() => expect(document.querySelector(".explorer-dir-row")).not.toBeNull());

    // Expand `src/` lazily and single-click App.tsx -> italic preview tab in Split mode.
    fireEvent.click(document.querySelector(".explorer-dir-row")!);
    await waitFor(() =>
      expect(
        [...document.querySelectorAll(".explorer-file-row")].some((el) =>
          el.textContent?.includes("App.tsx"),
        ),
      ).toBe(true),
    );
    const fileRow = (name: string) =>
      [...document.querySelectorAll(".explorer-file-row")].find((el) =>
        el.textContent?.includes(name),
      )!;

    fireEvent.click(fileRow("App.tsx"));
    await act(() => vi.dynamicImportSettled());
    await waitFor(() => expect(document.querySelector(".wb-tab")).not.toBeNull());
    expect(document.querySelectorAll(".wb-tab")).toHaveLength(1);
    expect(document.querySelector(".wb-tab")!.className).toContain("wb-tab-preview");

    // At 1723px, Split gives Chat 560px.
    expect((document.querySelector(".main-panel") as HTMLElement).style.width).toBe("560px");

    // Single-clicking main.tsx replaces the clean preview tab.
    fireEvent.click(fileRow("main.tsx"));
    await waitFor(() =>
      expect(document.querySelector(".wb-tab-label")!.textContent).toBe("main.tsx"),
    );
    expect(document.querySelectorAll(".wb-tab")).toHaveLength(1);

    // Double-clicking pins it, then single-clicking README.md opens a second tab.
    fireEvent.doubleClick(document.querySelector(".wb-tab")!);
    expect(document.querySelector(".wb-tab")!.className).not.toContain("wb-tab-preview");
    fireEvent.click(fileRow("README.md"));
    await waitFor(() => expect(document.querySelectorAll(".wb-tab")).toHaveLength(2));

    // Middle-click closes README.md, and closing final tab returns to Chat-only.
    fireEvent.mouseDown(document.querySelectorAll(".wb-tab")[1], { button: 1 });
    fireEvent(
      document.querySelectorAll(".wb-tab")[1],
      new MouseEvent("auxclick", { bubbles: true, button: 1 }),
    );
    expect(document.querySelectorAll(".wb-tab")).toHaveLength(1);
    fireEvent.click(document.querySelector(".wb-tab-close")!);
    expect(document.querySelector(".workbench-editor")).toBeNull();
  });

  it("opens Quick Open via Cmd/Ctrl+P and supports file:line jumps", async () => {
    boot("lead");
    fireEvent.keyDown(window, { key: "p", metaKey: true });
    await act(() => vi.dynamicImportSettled());
    await waitFor(() => expect(document.querySelector(".quick-open-input")).not.toBeNull());
    const input = document.querySelector<HTMLInputElement>(".quick-open-input")!;
    await waitFor(() =>
      expect(document.querySelectorAll(".quick-open-item").length).toBeGreaterThan(0),
    );
    fireEvent.change(input, { target: { value: "App.tsx:2" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await act(() => vi.dynamicImportSettled());
    await waitFor(() => expect(document.querySelector(".code-mark")).not.toBeNull());
    expect((document.querySelector(".code-mark") as HTMLElement).style.top).toBe("18px");
  });

  it("resizes sidebar and split divider, and pauses markSeen while Chat is hidden in Editor-only", async () => {
    const focused = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const { sock } = boot("lead");
    await toggleInline("Files");
    await waitFor(() => expect(document.querySelector(".explorer-file-row")).not.toBeNull());
    fireEvent.click(document.querySelector(".explorer-file-row")!);
    await act(() => vi.dynamicImportSettled());
    await waitFor(() => expect(document.querySelector(".workbench-editor")).not.toBeNull());

    // Resize split handle and double-click to reset.
    const splitHandle = document.querySelector(".wb-split-handle")!;
    fireEvent.pointerDown(splitHandle, { clientX: 1163 });
    fireEvent.pointerMove(window, { clientX: 1123 });
    fireEvent.pointerUp(window);
    expect((document.querySelector(".main-panel") as HTMLElement).style.width).toBe("600px");
    fireEvent.doubleClick(splitHandle);
    expect((document.querySelector(".main-panel") as HTMLElement).style.width).toBe("560px");

    // Enter Editor-only mode: incoming message stays unread (no mark_seen sent).
    fireEvent.click(document.querySelector('[aria-label="Focus editor"]')!);
    sock.sent = [];
    act(() => {
      sock.receive({
        type: "new_message",
        workspaceId: "lead",
        message: {
          id: "m-unread",
          kind: "agent",
          agentId: "lead-a",
          content: "done",
          timestamp: NOW,
          status: "done",
        },
      });
    });
    expect(sock.frames().filter((f) => f.type === "mark_seen")).toEqual([]);
    expect(document.querySelector(".wb-chat-unread")?.textContent).toBe("1");

    // Returning to Split reveals Chat and marks it seen.
    fireEvent.click(document.querySelector(".wb-chat-return")!);
    expect(
      sock
        .frames()
        .filter((f) => f.type === "mark_seen")
        .map((f) => f.workspaceId),
    ).toContain("lead");

    // Narrow viewport (1000px) moves sidebar to overlay mode while keeping Split.
    resize(1000);
    expect(document.querySelector(".sidebar")!.className).toContain("sidebar-overlay-mode");
    expect(document.querySelector(".workbench-editor")).not.toBeNull();
    focused.mockRestore();
  });

  it("opens Board from header and keeps the shared footer visible in the unified sidebar", async () => {
    boot("lead");
    expect(document.querySelector(".ws-board-btn")!.getAttribute("aria-label")).toBe(
      "Objectives of clice",
    );
    expect(document.querySelector(".ws-info-path")!.textContent).toBe("/repo/clice");
    fireEvent.click(document.querySelector('.ws-board-btn[aria-label="Objectives of clice"]')!);
    await act(() => vi.dynamicImportSettled());
    expect(document.querySelector(".bp-head .bp-close svg")).not.toBeNull();
  });
});

describe("the composer on a phone", () => {
  it("has a placeholder that fits, and keeps a reader at the end as it grows", () => {
    vi.stubGlobal("matchMedia", (media: string) => ({
      matches: true,
      media,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
    }));
    const observers = new Map<Element, () => void>();
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(private cb: () => void) {}
        observe(el: Element) {
          observers.set(el, this.cb);
        }
        disconnect() {}
      },
    );
    boot("lead");
    expect(document.querySelector("textarea")!.placeholder).toBe("Message, or / for commands");

    const el = document.querySelector(".messages") as HTMLElement;
    const resized = () => observers.get(el)!();
    let height = 600;
    let top = 1400;
    Object.defineProperty(el, "clientHeight", { get: () => height, configurable: true });
    Object.defineProperty(el, "scrollHeight", { get: () => 2000, configurable: true });
    Object.defineProperty(el, "scrollTop", {
      get: () => top,
      set: (v: number) => (top = v),
      configurable: true,
    });
    resized();
    // A long draft takes 100px from below: the end stays in view.
    height = 500;
    resized();
    expect(top).toBe(2000);
    // A pixel short is the keyboard's settle nudge: left alone.
    top = 1499;
    height = 501;
    resized();
    height = 500;
    resized();
    expect(top).toBe(1499);
    // Read back up, the reader stays where they are.
    top = 200;
    fireEvent.scroll(el);
    height = 400;
    resized();
    expect(top).toBe(200);
  });

  it("leaves the reader where they are when a box they opened at the end grew first", () => {
    const observers = new Map<Element, () => void>();
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(private cb: () => void) {}
        observe(el: Element) {
          observers.set(el, this.cb);
        }
        disconnect() {}
      },
    );
    boot("lead");
    const el = document.querySelector(".messages") as HTMLElement;
    let height = 600;
    let scrollHeight = 2000;
    let top = 1400;
    Object.defineProperty(el, "clientHeight", { get: () => height, configurable: true });
    Object.defineProperty(el, "scrollHeight", { get: () => scrollHeight, configurable: true });
    Object.defineProperty(el, "scrollTop", {
      get: () => top,
      set: (v: number) => (top = v),
      configurable: true,
    });
    observers.get(el)!();
    // The last box opens: the transcript grows below, no scroll happens.
    scrollHeight = 2600;
    // A long draft then takes room: the reader stays on the box.
    height = 480;
    observers.get(el)!();
    expect(top).toBe(1400);
  });
});
