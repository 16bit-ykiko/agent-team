import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, act, fireEvent } from "@testing-library/react";
import { App } from "../src/App";
import type { Message, Project, Workspace } from "../src/state/useServer";
import { FakeSocket } from "./fakeSocket";

const NOW = Date.now();

const ws = (id: string, over: Partial<Workspace> = {}): Workspace => ({
  id,
  name: id,
  project: "repo",
  hostId: "local",
  cwd: `/repo/${id}`,
  git: null,
  pr: null,
  agents: [],
  messages: [],
  createdAt: NOW - 5000,
  lastMessageAt: NOW - 5000,
  ...over,
});

const project = (over: Partial<Project> = {}): Project => ({
  id: "p1",
  name: "clice",
  root: "/repo/clice",
  leadWorkspaceId: "lead",
  createdAt: NOW - 10_000,
  objectives: [],
  ...over,
});

const lead = ws("lead", {
  name: "clice · lead",
  cwd: "/repo/clice",
  projectLink: { projectId: "p1", role: "lead" },
  lastMessageAt: NOW - 4000,
});
const worker = ws("w1", {
  name: "modules",
  cwd: "/wt/clice-modules",
  projectLink: { projectId: "p1", role: "worker" },
  lastMessageAt: NOW - 3000,
});

const fromMsg = (from: Message["from"]): Message => ({
  id: "m1",
  kind: "user",
  agentId: null,
  content: "do it",
  timestamp: NOW - 1000,
  status: "done",
  from,
});

function boot(workspaces: Workspace[], projects: Project[], active: string) {
  localStorage.setItem("activeWsId", active);
  render(<App />);
  const sock = FakeSocket.instances.at(-1)!;
  const recv = (f: unknown) => act(() => sock.receive(f));
  act(() => sock.open());
  recv({
    type: "init",
    workspaces,
    config: { presets: [], models: [], commands: [], hosts: {} },
    hosts: [],
    projects,
  });
  return { sock, recv };
}

const frame = () =>
  act(() => {
    vi.advanceTimersByTime(20);
  });
const title = () => document.querySelector(".panel-title")!.textContent;

beforeEach(() => {
  vi.useFakeTimers();
  const store = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, String(v)),
    removeItem: (k: string) => void store.delete(k),
    clear: () => store.clear(),
  });
  FakeSocket.instances = [];
  vi.stubGlobal("WebSocket", FakeSocket);
  Element.prototype.scrollIntoView = vi.fn();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("opening a project session from a link", () => {
  it("re-expands its collapsed folder group", () => {
    const other = ws("other", { lastMessageAt: NOW });
    const plain = ws("plain", { cwd: "/repo/plain" });
    localStorage.setItem("wsGroupOverrides", JSON.stringify({ "/repo/plain": false }));
    const { recv } = boot([other, plain], [], "other");
    recv({
      type: "workspace_messages",
      workspaceId: "other",
      messages: [fromMsg({ workspaceId: "plain", name: "plain", role: "worker" })],
    });
    frame();
    fireEvent.click(document.querySelector(".from-author")!);
    frame();
    expect(title()).toMatch(/^plain/);
    expect(document.querySelector(".task-item.active")).not.toBeNull();
  });

  it("re-expands its collapsed project group", () => {
    const other = ws("other", { lastMessageAt: NOW });
    localStorage.setItem("wsGroupOverrides", JSON.stringify({ "project:p1": false }));
    const { recv } = boot([other, lead, worker], [project()], "other");
    recv({
      type: "workspace_messages",
      workspaceId: "other",
      messages: [fromMsg({ workspaceId: "w1", name: "modules", role: "worker" })],
    });
    frame();
    fireEvent.click(document.querySelector(".from-author")!);
    frame();
    expect(title()).toMatch(/^modules/);
    expect(document.querySelector(".task-item.active")).not.toBeNull();
    expect(JSON.parse(localStorage.getItem("wsGroupOverrides")!)).toEqual({ "project:p1": true });
  });
});

describe("a sender that no longer exists", () => {
  it("stays put and says so instead of jumping to an unrelated workspace", () => {
    const other = ws("other", { name: "unrelated", lastMessageAt: NOW });
    const { recv } = boot([other, worker], [project({ leadWorkspaceId: null })], "w1");
    recv({
      type: "workspace_messages",
      workspaceId: "w1",
      messages: [fromMsg({ workspaceId: "gone-lead", name: "clice", role: "lead" })],
    });
    frame();
    expect(title()).toMatch(/^modules/);
    const sender = document.querySelector(".from-author") as HTMLButtonElement;
    expect(sender.tagName).toBe("BUTTON");
    fireEvent.click(sender);
    frame();
    expect(title()).toMatch(/^modules/);
    expect(document.querySelector(".info-toast")!.textContent).toBe(
      "That session no longer exists.",
    );
  });
});

describe("purging archived workspaces", () => {
  it("counts what a Clear deletes: a project's archived sessions but never its lead, or those in no project", () => {
    const archivedLead = { ...lead, archivedAt: NOW - 100 };
    const archivedWorker = { ...worker, archivedAt: NOW - 100 };
    const archivedPlain = ws("old", { archivedAt: NOW - 100 });
    const live = ws("live", { lastMessageAt: NOW });
    boot([live, archivedLead, archivedWorker, archivedPlain], [project()], "live");
    const body = () => document.querySelector(".dialog-body")!.textContent;
    // Each Clear comes with the archived list it clears.
    fireEvent.click(document.querySelector(".ws-archive-toggle")!);
    fireEvent.click(document.querySelector(".ws-archived-header")!);
    fireEvent.click(document.querySelector('[title="Delete the archived sessions of clice"]')!);
    expect(body()).toBe(
      "Permanently delete the 1 archived session(s) of clice, with their message history and logs.",
    );
    fireEvent.click(document.querySelector(".dialog .btn-secondary")!);
    fireEvent.click(
      document.querySelector('[title="Delete the archived workspaces that belong to no project"]')!,
    );
    expect(body()).toBe(
      "Permanently delete the 1 archived session(s) that belong to no project, with their message history and logs.",
    );
  });
});

describe("deleting a project", () => {
  it("mentions the sessions it keeps only when there are some", () => {
    boot([lead], [project()], "lead");
    fireEvent.click(document.querySelector('[aria-label="Actions for clice"]')!);
    fireEvent.click(document.querySelector('[title="Delete project"]')!);
    expect(document.querySelector(".dialog-body")!.textContent).toBe(
      "Deletes its lead session, objectives and notes.",
    );
  });

  it("names a lead shown outside its project's group", () => {
    boot([lead], [], "lead");
    expect(document.querySelector(".task-item .task-name-text")!.textContent).toBe(
      "leadclice · lead",
    );
  });
});

describe("archiving from the chat header", () => {
  it("is offered for a session, not for a lead, which goes with its project", () => {
    const { sock } = boot([lead, worker], [project()], "lead");
    expect(document.querySelector(".ws-archive-btn")).toBeNull();
    fireEvent.click(
      [...document.querySelectorAll(".task-item .task-name-text")].find(
        (e) => e.textContent === "modules",
      )!,
    );
    fireEvent.click(document.querySelector(".ws-archive-btn")!);
    expect(sock.sent.map((m) => JSON.parse(m) as { type: string }).at(-1)).toMatchObject({
      type: "archive_workspace",
      workspaceId: "w1",
    });
  });
});

describe("reporting to the lead from the chat header", () => {
  const open = (name: string) =>
    fireEvent.click(
      [...document.querySelectorAll(".task-item .task-name-text")].find(
        (e) => e.textContent === name,
      )!,
    );
  const last = (sock: FakeSocket) => JSON.parse(sock.sent.at(-1)!) as Record<string, unknown>;

  it("shows a session's state and switches it; a lead has none", () => {
    const own = ws("w2", {
      name: "mine",
      projectLink: { projectId: "p1", role: "worker", unreported: true },
    });
    const { sock } = boot([lead, worker, own], [project()], "lead");
    expect(document.querySelector(".ws-report-btn")).toBeNull();

    open("modules");
    const on = document.querySelector<HTMLButtonElement>(".ws-report-btn")!;
    expect(on.textContent).toBe("Reports to lead");
    expect(on.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(on);
    expect(last(sock)).toEqual({ type: "set_reporting", workspaceId: "w1", reports: false });

    open("mine");
    const off = document.querySelector<HTMLButtonElement>(".ws-report-btn")!;
    expect(off.textContent).toBe("Not reporting");
    expect(off.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(off);
    expect(last(sock)).toEqual({ type: "set_reporting", workspaceId: "w2", reports: true });
  });
});

describe("the board page", () => {
  const withBoard = project({
    objectives: [
      {
        id: "core/modules",
        area: "core",
        title: "C++20 modules",
        goal: "Serve modules",
        status: "active",
        priority: "high",
        dependsOn: [],
        tasks: [{ id: "t1", text: "scan", state: "doing", session: "w1" }],
        decisions: [],
        sessions: ["w1"],
        updatedAt: NOW,
      },
    ],
  });

  it("opens over any workspace from the header or the sidebar, and closes", async () => {
    boot([lead, worker], [withBoard], "w1");
    fireEvent.click(document.querySelector('.ws-board-btn[aria-label="Objectives of clice"]')!);
    await act(() => vi.dynamicImportSettled());
    expect(document.querySelector("[role='dialog'][aria-label='clice objectives']")).not.toBeNull();
    fireEvent.click(document.querySelector(".bp-close")!);
    expect(document.querySelector(".board-page")).toBeNull();
    // Not from the sidebar: every session of the project has it in its header.
    expect(document.querySelector('.sidebar [aria-label^="Objectives"]')).toBeNull();
    expect(document.querySelector('.sidebar [title^="Objectives"]')).toBeNull();
  });

  it("opens a working session from an objective and closes itself", async () => {
    boot([lead, worker], [withBoard], "lead");
    fireEvent.click(document.querySelector('.ws-board-btn[aria-label="Objectives of clice"]')!);
    await act(() => vi.dynamicImportSettled());
    fireEvent.click(document.querySelector(".bp-card")!);
    fireEvent.click(document.querySelector(".bp-session")!);
    expect(document.querySelector(".board-page")).toBeNull();
    expect(title()).toMatch(/^modules/);
  });

  it("hands the question to the lead with the objective named in the composer", async () => {
    boot([lead, worker], [withBoard], "w1");
    fireEvent.click(document.querySelector('.ws-board-btn[aria-label="Objectives of clice"]')!);
    await act(() => vi.dynamicImportSettled());
    fireEvent.click(document.querySelector(".bp-card")!);
    fireEvent.click(document.querySelector(".bp-ask")!);
    frame();
    expect(title()).toMatch(/^clice · lead/);
    expect((document.querySelector("textarea") as HTMLTextAreaElement).value).toBe(
      "About core/modules: ",
    );
  });
});

describe("the open workspace archived while in view", () => {
  it("reloads its history instead of spinning, then shows the delivered turn", () => {
    const plain = ws("plain", { lastMessageAt: NOW });
    const { sock, recv } = boot([plain], [], "plain");
    recv({ type: "workspace_messages", workspaceId: "plain", messages: [] });
    frame();
    const loads = () => sock.frames().filter((f) => f.type === "load_messages").length;
    const before = loads();
    recv({ type: "workspace_archived", workspaceId: "plain", archivedAt: NOW });
    frame();
    expect(loads()).toBe(before + 1);
    recv({ type: "workspace_messages", workspaceId: "plain", messages: [] });
    recv({ type: "workspace_unarchived", workspaceId: "plain" });
    recv({
      type: "new_message",
      workspaceId: "plain",
      message: { ...fromMsg({ workspaceId: "lead", name: "lead", role: "lead" }), id: "m2" },
    });
    frame();
    expect(document.querySelector(".history-loading")).toBeNull();
    expect(document.querySelector(".from-author")!.textContent).toBe("Lead");
  });
});

describe("quoting a delivered message", () => {
  it("names its sender, not the user", () => {
    const plain = ws("plain", { lastMessageAt: NOW });
    const { recv } = boot([plain], [], "plain");
    recv({
      type: "workspace_messages",
      workspaceId: "plain",
      messages: [
        fromMsg({ workspaceId: "w1", name: "modules", role: "worker" }),
        { id: "a1", kind: "agent", agentId: "x", content: "ok", timestamp: NOW, status: "done" },
      ],
    });
    frame();
    expect(document.querySelector(".from-author")!.textContent).toBe("modules");
  });
});

describe("a lead whose project the server could not read", () => {
  const orphan = ws("lead", {
    name: "clice · lead",
    projectLink: { projectId: "p-unreadable", role: "lead" },
  });

  it("is deleted like any workspace", () => {
    const { sock } = boot([orphan], [], "lead");
    fireEvent.click(document.querySelector('.task-item [title="Delete"]')!);
    expect(sock.frames().filter((f) => f.type === "delete_workspace")).toEqual([
      { type: "delete_workspace", workspaceId: "lead" },
    ]);
  });

  it("is purged with the other archived workspaces", () => {
    boot([{ ...orphan, archivedAt: NOW - 100 }], [], "lead");
    // Archived starts expanded because the open session lives inside it.
    fireEvent.click(document.querySelector(".ws-archived-purge")!);
    expect(document.querySelector(".dialog-body")!.textContent).toBe(
      "Permanently delete the 1 archived session(s) that belong to no project, with their message history and logs.",
    );
  });
});

describe("the workbench editor in a project", () => {
  const fetchMock = vi.fn((url: string) => {
    if (url.startsWith("api/files/roots?")) {
      return Promise.resolve(Response.json({ error: "not found" }, { status: 404 }));
    }
    if (url.startsWith("api/diff?")) {
      return Promise.resolve(
        Response.json({
          top: "/repo/clice",
          branch: "main",
          base: null,
          against: "HEAD",
          files: [],
          truncated: false,
        }),
      );
    }
    const path = new URLSearchParams(url.split("?")[1]).get("path")!;
    const abs = path.startsWith("/") ? path : `/repo/clice/${path}`;
    const body =
      abs === "/repo/clice" || abs === "/repo/clice-modules"
        ? { kind: "dir", path: abs, entries: [], truncated: false }
        : { kind: "text", path: abs, size: 3, content: "x\n", truncated: false };
    return Promise.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve(body),
    });
  });
  beforeEach(() => vi.stubGlobal("fetch", fetchMock));

  it("isolates tabs per worktree and lists every checkout root in the Explorer", async () => {
    const reply: Message = {
      id: "r1",
      kind: "agent",
      agentId: "a1",
      content: "See `src/x.cpp:5`.",
      timestamp: NOW - 500,
      status: "done",
    };
    const { recv } = boot([lead, worker], [project()], "lead");
    recv({ type: "workspace_messages", workspaceId: "lead", messages: [reply], hasMore: false });
    frame();
    fireEvent.click(document.querySelector(".message-content .file-ref")!);
    await act(() => vi.dynamicImportSettled());
    const editor = () => document.querySelector(".workbench-editor");
    expect(editor()!.querySelector(".wb-crumb-path")!.textContent).toBe("src/x.cpp");
    expect(editor()!.querySelector(".wb-breadcrumb")!.getAttribute("title")).toBe(
      "/repo/clice/src/x.cpp",
    );

    // Expanding the global Files pane keeps all sessions visible.
    fireEvent.click(document.querySelector(".sidebar-files-pane .sidebar-pane-toggle")!);
    await act(() => vi.dynamicImportSettled());
    expect(
      document
        .querySelector(".sidebar-files-pane .sidebar-pane-toggle")
        ?.getAttribute("aria-expanded"),
    ).toBe("true");

    // Switching directly to the worker in another worktree: tabs are isolated, while
    // global Files stays expanded and automatically switches to the worker's checkout.
    const select = (name: string) =>
      fireEvent.click(
        [...document.querySelectorAll(".task-item")].find(
          (el) => el.querySelector(".task-name-text")!.textContent === name,
        )!,
      );
    select("modules");
    await act(async () => {});
    expect(title()).toContain("modules");
    expect(editor()).toBeNull();
    expect(
      document
        .querySelector(".sidebar-files-pane .sidebar-pane-toggle")
        ?.getAttribute("aria-expanded"),
    ).toBe("true");

    // Returning to lead restores its open tab and keeps Files expanded.
    fireEvent.click(document.querySelector(".ws-group-project")!);
    await act(async () => {});
    expect(editor()!.querySelector(".wb-breadcrumb")!.getAttribute("title")).toBe(
      "/repo/clice/src/x.cpp",
    );
    expect(
      document
        .querySelector(".sidebar-files-pane .sidebar-pane-toggle")
        ?.getAttribute("aria-expanded"),
    ).toBe("true");
  });
});

describe("files named in a delivered message", () => {
  const fetchMock = vi.fn((url: string) => {
    if (url.startsWith("api/files/roots?")) {
      return Promise.resolve(Response.json({ error: "not found" }, { status: 404 }));
    }
    const q = new URLSearchParams(url.split("?")[1]);
    const reqPath = q.get("path") ?? "";
    const resolved = reqPath.startsWith("/") ? reqPath : `/${q.get("ws")}/${reqPath}`;
    return Promise.resolve({
      ok: true,
      status: 200,
      json: () =>
        Promise.resolve({
          kind: "text",
          path: resolved,
          size: 2,
          content: "x\n",
          truncated: false,
        }),
    });
  });
  beforeEach(() => {
    fetchMock.mockClear();
    vi.stubGlobal("fetch", fetchMock);
  });

  const delivered = (from: Message["from"]): Message => ({
    ...fromMsg(from),
    content: "Fixed in `src/a.ts:12`.",
  });

  it("open in the sender's checkout and label cross-worktree files clearly", async () => {
    const { recv } = boot([lead, worker], [project()], "lead");
    recv({
      type: "workspace_messages",
      workspaceId: "lead",
      messages: [delivered({ workspaceId: "w1", name: "modules", role: "worker" })],
      hasMore: false,
    });
    frame();
    fireEvent.click(document.querySelector(".file-ref")!);
    await act(() => vi.dynamicImportSettled());
    const fileCalls = fetchMock.mock.calls
      .map((c) => c[0])
      .filter((u) => u.startsWith("api/file?"));
    expect(fileCalls.at(-1)).toBe("api/file?ws=w1&path=%2Fwt%2Fclice-modules%2Fsrc%2Fa.ts");
    expect(document.querySelector(".wb-pill-worktree")?.textContent).toContain("clice-modules");
  });

  it("stay open as External · Read-only when the sender is another project's lead", async () => {
    const other = ws("olead", {
      name: "other · lead",
      cwd: "/repo/other",
      projectLink: { projectId: "p2", role: "lead" },
    });
    const { recv } = boot(
      [lead, worker, other],
      [project(), project({ id: "p2", name: "other", leadWorkspaceId: "olead" })],
      "lead",
    );
    recv({
      type: "workspace_messages",
      workspaceId: "lead",
      messages: [delivered({ workspaceId: "olead", name: "other · lead", role: "peer" })],
      hasMore: false,
    });
    frame();
    fireEvent.click(document.querySelector(".file-ref")!);
    await act(() => vi.dynamicImportSettled());
    const fileCalls = fetchMock.mock.calls
      .map((c) => c[0])
      .filter((u) => u.startsWith("api/file?"));
    expect(fileCalls.at(-1)).toBe("api/file?ws=olead&path=%2Frepo%2Fother%2Fsrc%2Fa.ts");
    expect(document.querySelector(".wb-pill-external")?.textContent).toBe("External · Read-only");
  });
});
