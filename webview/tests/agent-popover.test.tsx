import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, fireEvent, within, act } from "@testing-library/react";
import { AgentPopover, type AgentPopoverActions } from "../src/workspace/AgentPopover";
import {
  primaryObjectiveId,
  scopeSessions,
  sessionState,
  sessionWork,
  stateSummary,
} from "../src/panels/scope";
import { App } from "../src/App";
import type { AgentInfo, Objective, Project, Workspace } from "../src/state/useServer";
import { FakeSocket } from "./fakeSocket";

const NOW = Date.now();
const agent = (id: string, over: Partial<AgentInfo> = {}): AgentInfo => ({
  id,
  name: id,
  model: "claude-opus-5-5[1m]",
  avatar: "A",
  color: "#fff",
  isDefault: true,
  ...over,
});
const ws = (id: string, over: Partial<Workspace> = {}): Workspace => ({
  id,
  name: id,
  project: "repo",
  hostId: "local",
  cwd: `/home/me/work/${id}`,
  git: null,
  pr: null,
  agents: [agent(`${id}-a`)],
  messages: [],
  createdAt: NOW - 50_000,
  lastMessageAt: NOW - 50_000,
  ...over,
});
const objective = (over: Partial<Objective>): Objective => ({
  id: "core/modules",
  area: "core",
  title: "C++20 modules",
  goal: "g",
  status: "active",
  priority: "normal",
  dependsOn: [],
  tasks: [],
  decisions: [],
  sessions: [],
  updatedAt: NOW,
  ...over,
});
const project: Project = {
  id: "p1",
  name: "clice",
  root: "/repo",
  leadWorkspaceId: "lead",
  createdAt: 0,
  objectives: [
    objective({
      sessions: ["w1"],
      tasks: [{ id: "t1", text: "scan imports", state: "doing", session: "w1" }],
    }),
  ],
};
const lead = ws("lead", {
  name: "clice · lead",
  cwd: "/repo",
  git: { branch: "main", dirty: 1, ahead: 0, behind: 0 },
  agents: [agent("lead-a", { context: { tokens: 225_000, window: 1_000_000 } })],
  projectLink: { projectId: "p1", role: "lead" },
  lastMessageAt: NOW - 90_000,
});
const w1 = ws("w1", {
  name: "modules",
  projectLink: { projectId: "p1", role: "worker" },
  git: { branch: "feat/modules", dirty: 2, ahead: 0, behind: 0 },
  lastMessageAt: NOW - 1000,
  agents: [
    agent("kisara", {
      busy: true,
      state: "working",
      activity: "running tests",
      context: { tokens: 850_000, window: 1_000_000 },
      effort: "high",
    }),
  ],
});
const w2 = ws("w2", {
  name: "docs",
  projectLink: { projectId: "p1", role: "worker" },
  archivedAt: NOW - 10,
});
const other = ws("other");

describe("panel scope", () => {
  it("covers the project's sessions, lead first, or the open workspace alone", () => {
    const all = [other, w2, w1, lead];
    expect(scopeSessions(w1, all, project).map((w) => w.id)).toEqual(["lead", "w1", "w2"]);
    expect(scopeSessions(other, all, undefined).map((w) => w.id)).toEqual(["other"]);
    expect(scopeSessions(undefined, all, undefined)).toEqual([]);
  });

  it("names a session by its busiest agent and links it to its task", () => {
    expect(sessionState(w1)).toBe("working");
    expect(sessionState(w2)).toBe("archived");
    expect(sessionState(ws("s", { agents: [agent("x", { state: "sleeping" })] }))).toBe("sleeping");
    expect(stateSummary(["working", "idle", "working", "waiting"])).toBe("2 working · 1 waiting");
    expect(stateSummary(["idle"])).toBe("idle");
    const [work] = sessionWork("w1", project.objectives);
    expect([work.objective.id, work.task?.id]).toEqual(["core/modules", "t1"]);
    // A dropped task does not override current doing work, and archived links
    // are used only as a fallback when no live objective links the session.
    const dropped = objective({
      id: "core/old",
      title: "Old",
      sessions: ["w1"],
      tasks: [{ id: "t0", text: "abandoned", state: "dropped", session: "w1" }],
    });
    const current = objective({
      id: "core/now",
      title: "Now",
      tasks: [{ id: "t2", text: "active work", state: "doing", session: "w1" }],
    });
    const archived = objective({
      id: "core/arch",
      title: "Archived",
      status: "done",
      archived: true,
      sessions: ["w1"],
    });
    expect(sessionWork("w1", [dropped, current]).map((x) => [x.objective.id, x.task?.id])).toEqual([
      ["core/old", undefined],
      ["core/now", "t2"],
    ]);
    expect(primaryObjectiveId("w1", [dropped, current])).toBe("core/now");
    expect(primaryObjectiveId("w1", [archived, current])).toBe("core/now");
    expect(primaryObjectiveId("w1", [archived])).toBe("core/arch");
    expect(primaryObjectiveId("lead", [dropped, current, archived])).toBeNull();
  });
});

describe("AgentPopover", () => {
  const actions = (): AgentPopoverActions => ({
    onStop: vi.fn(),
    onAddAgent: vi.fn(),
    onClearContext: vi.fn(),
    onRemoveAgent: vi.fn(),
    onSetModel: vi.fn(),
    onSetEffort: vi.fn(),
    onStopTask: vi.fn(),
    onCancelWake: vi.fn(),
    onStopAll: vi.fn(),
  });

  it("shows each agent with status chips and invokes clear, remove, add and stop", () => {
    const a = actions();
    const { container } = render(
      <AgentPopover
        session={w1}
        connected
        models={[]}
        actions={a}
        anchor={null}
        align="right"
        onClose={vi.fn()}
      />,
    );
    const pop = within(container.querySelector(".agent-popover") as HTMLElement);
    expect(pop.getByText("running tests")).toBeTruthy();
    expect(pop.getByText("opus 5.5 [1m]")).toBeTruthy();
    expect(pop.getByText("effort high")).toBeTruthy();
    expect(pop.getByText("ctx 850k / 1M · 85%")).toBeTruthy();
    expect(container.querySelector(".ctx-chip")!.className).toContain("ctx-warn");
    fireEvent.click(pop.getByText("Stop"));
    fireEvent.click(pop.getByText("+ Agent"));
    fireEvent.click(pop.getByLabelText("Clear kisara's context"));
    fireEvent.click(pop.getByLabelText("Remove kisara"));
    expect(a.onStop).toHaveBeenCalledWith("w1");
    expect(a.onAddAgent).toHaveBeenCalledWith("w1");
    expect(a.onClearContext).toHaveBeenCalledWith("w1", "kisara");
    expect(a.onRemoveAgent).toHaveBeenCalledWith("w1", "kisara");
  });

  it("filters to a focused agent in a multi-agent session and lets the user switch tabs", () => {
    const multi = ws("m", {
      agents: [
        agent("alice", { name: "Alice", model: "claude-opus-5-5" }),
        agent("isla", { name: "Isla", model: "agy/gemini-4-neon" }),
      ],
    });
    const { container } = render(
      <AgentPopover
        session={multi}
        connected
        models={[]}
        actions={actions()}
        anchor={null}
        align="left"
        initialAgentId="isla"
        onClose={vi.fn()}
      />,
    );
    const shown = () =>
      [...container.querySelectorAll(".ap-agent-name")].map((el) => el.textContent);
    expect(shown()).toEqual(["Isla"]);
    fireEvent.click(within(container).getByRole("tab", { name: "All · 2" }));
    expect(shown()).toEqual(["Alice", "Isla"]);
    fireEvent.click(within(container).getByRole("tab", { name: /Alice/ }));
    expect(shown()).toEqual(["Alice"]);
  });

  it("shows a quiet empty state and + Agent when the session has no agents", () => {
    const empty = ws("empty", { agents: [] });
    const a = actions();
    const { container } = render(
      <AgentPopover
        session={empty}
        connected
        models={[]}
        actions={a}
        anchor={null}
        align="right"
        onClose={vi.fn()}
      />,
    );
    expect(container.querySelector(".ap-none")!.textContent).toContain("No agents");
    fireEvent.click(within(container).getByText("+ Agent"));
    expect(a.onAddAgent).toHaveBeenCalledWith("empty");
  });

  it("leaves out the state line for an idle agent, kept for anything worth knowing", () => {
    const task = { id: "t1", type: "local_bash", description: "build", since: 1 };
    const lines = (session: Workspace, connected = true) => {
      const { container, unmount } = render(
        <AgentPopover
          session={session}
          connected={connected}
          models={[]}
          actions={actions()}
          anchor={null}
          align="right"
          onClose={vi.fn()}
        />,
      );
      const out = Object.fromEntries(
        [...container.querySelectorAll(".ap-agent")].map((row) => [
          row.querySelector(".ap-agent-name")!.textContent,
          row.querySelector(".ap-agent-state")?.textContent ?? null,
        ]),
      );
      unmount();
      return out;
    };
    expect(
      lines(
        ws("s", {
          agents: [
            agent("idle"),
            agent("busy", { state: "working", activity: "running tests" }),
            agent("bg", { state: "waiting", backgroundTasks: [task] }),
            agent("nap", { state: "sleeping", backgroundTasks: [task] }),
          ],
        }),
      ),
    ).toEqual({
      idle: null,
      busy: "running tests",
      bg: "waiting on background work",
      nap: "sleeping",
    });
    expect(lines(ws("s", { agents: [agent("idle")] }), false)).toEqual({ idle: "offline" });
    expect(lines(ws("s", { agents: [agent("idle")], archivedAt: 1 }))).toEqual({
      idle: "archived",
    });
  });

  it("offers Stop only while a turn runs, and hides mutating controls when archived", () => {
    const footButtons = (session: Workspace) => {
      const { container, unmount } = render(
        <AgentPopover
          session={session}
          connected
          models={[]}
          actions={actions()}
          anchor={null}
          align="right"
          onClose={vi.fn()}
        />,
      );
      const names = [...container.querySelectorAll(".ap-popover-foot .panel-btn")].map(
        (b) => b.textContent,
      );
      unmount();
      return names;
    };
    expect(footButtons(ws("s", { agents: [agent("a", { state: "working" })] }))).toEqual([
      "+ Agent",
      "Stop",
    ]);
    expect(footButtons(ws("s", { agents: [agent("a", { state: "idle" })] }))).toEqual(["+ Agent"]);
    expect(footButtons(w2)).toEqual([]);
  });
});

describe("switching an agent's model and effort", () => {
  const five = ["low", "medium", "high", "xhigh", "max"];
  const models = [
    { id: "claude-opus-5-5", label: "Opus 5.5", backend: "claude" as const, effortLevels: five },
    { id: "claude-fable-5-1", label: "Fable 5.1", backend: "claude" as const, effortLevels: five },
    {
      id: "gpt-6-astra",
      label: "GPT-6 Astra",
      backend: "codex" as const,
      effortLevels: ["low", "high"],
      defaultEffort: "high",
    },
    { id: "gpt-5.6-sol", label: "GPT-5.6 Sol", backend: "codex" as const, effortLevels: ["low"] },
    { id: "cursor/composer-2.5", label: "Composer", backend: "cursor" as const, effortLevels: [] },
    {
      id: "agy/gemini-4-carbon",
      label: "Gemini 4 Carbon",
      backend: "agy" as const,
      effortLevels: ["low", "medium", "high"],
    },
    {
      id: "agy/gemini-3.8-flash",
      label: "Gemini 3.8 Flash",
      backend: "agy" as const,
      effortLevels: ["low", "medium", "high"],
    },
  ];
  const render1 = (a: AgentInfo, connected = true) => {
    const onSetModel = vi.fn();
    const onSetEffort = vi.fn();
    const utils = render(
      <AgentPopover
        session={ws("s", { agents: [a] })}
        connected={connected}
        models={models}
        anchor={null}
        align="right"
        onClose={vi.fn()}
        actions={{
          onStop: vi.fn(),
          onAddAgent: vi.fn(),
          onClearContext: vi.fn(),
          onRemoveAgent: vi.fn(),
          onSetModel,
          onSetEffort,
          onStopTask: vi.fn(),
          onCancelWake: vi.fn(),
          onStopAll: vi.fn(),
        }}
      />,
    );
    return { ...utils, onSetModel, onSetEffort };
  };
  const options = (el: Element | null) =>
    [...(el as HTMLSelectElement).options].map((o) => o.textContent);

  it("offers models of the same backend, the current one first when dropped from the list", () => {
    const { container, onSetModel } = render1(agent("a", { model: "claude-opus-4-6" }));
    const select = container.querySelector(".ap-model") as HTMLSelectElement;
    expect([...select.options].map((o) => o.value)).toEqual([
      "claude-opus-4-6",
      "claude-opus-5-5",
      "claude-fable-5-1",
    ]);
    fireEvent.change(select, { target: { value: "claude-fable-5-1" } });
    expect(onSetModel).toHaveBeenCalledWith("s", "a", "claude-fable-5-1");
  });

  it("moves agy and Codex conversations among their own models, and offers nothing while offline", () => {
    const agy = render1(agent("g", { model: "agy/gemini-4-argon" }));
    const agySelect = agy.container.querySelector(".ap-model") as HTMLSelectElement;
    expect([...agySelect.options].map((o) => o.value)).toEqual([
      "agy/gemini-4-argon",
      "agy/gemini-4-carbon",
      "agy/gemini-3.8-flash",
    ]);
    fireEvent.change(agySelect, { target: { value: "agy/gemini-3.8-flash" } });
    expect(agy.onSetModel).toHaveBeenCalledWith("s", "g", "agy/gemini-3.8-flash");
    agy.unmount();

    const codex = render1(agent("c", { model: "gpt-6-astra" }));
    const codexSelect = codex.container.querySelector(".ap-model")!;
    expect(options(codexSelect)).toEqual(["gpt 6 astra", "gpt 5.6 sol"]);
    fireEvent.change(codexSelect, { target: { value: "gpt-5.6-sol" } });
    expect(codex.onSetModel).toHaveBeenCalledWith("s", "c", "gpt-5.6-sol");
    codex.unmount();

    expect(
      render1(agent("a", { model: "claude-opus-5-5" }), false).container.querySelector(".ap-model"),
    ).toBeNull();
  });

  it("offers effort levels inside the status chip row, with backend-colored model and ctx tone", () => {
    const fresh = render1(agent("c", { model: "gpt-6-astra", effortLevels: ["low", "high"] }));
    const select = fresh.container.querySelector(".ap-effort")!;
    expect(options(select)).toEqual(["default (high)", "low", "high"]);
    fireEvent.change(select, { target: { value: "low" } });
    expect(fresh.onSetEffort).toHaveBeenCalledWith("s", "c", "low");
    fresh.unmount();

    const full = render1(
      agent("a", {
        model: "claude-opus-5-5",
        effort: "xhigh",
        effortLevels: five,
        context: { tokens: 920_000, window: 1_000_000 },
      }),
    );
    expect(full.container.querySelector(".ap-model")!.className).toContain("mb-claude");
    expect(full.container.querySelector(".ap-agent-status .ap-effort-chip")).not.toBeNull();
    const ctxChip = full.container.querySelector(".ap-agent-status .ctx-chip")!;
    expect(ctxChip.className).toContain("ctx-high");
    expect(ctxChip.textContent).toBe("ctx 920k / 1M · 92%");
    full.unmount();

    const offline = render1(
      agent("a", { model: "claude-opus-5-5", effort: "max", effortLevels: five }),
      false,
    );
    expect(offline.container.querySelector(".ap-effort")).toBeNull();
    expect(offline.container.querySelector(".ap-agent-status")!.textContent).toContain(
      "effort max",
    );
  });
});

describe("the agent popover and board auto-selection in the app", () => {
  beforeEach(() => {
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
  afterEach(() => vi.unstubAllGlobals());

  const opus = { id: "claude-opus-5-5", label: "Opus", backend: "claude" };
  const boot = (
    active = "lead",
    workspaces = [lead, w1, w2],
    models: object[] = [opus],
    projects: Project[] = [project],
  ) => {
    localStorage.setItem("activeWsId", active);
    render(<App />);
    const sock = FakeSocket.instances.at(-1)!;
    act(() => sock.open());
    act(() =>
      sock.receive({
        type: "init",
        workspaces,
        config: {
          presets: [{ name: "Isla", avatar: "I", color: "#ccc" }],
          models,
          commands: [],
          hosts: {},
        },
        hosts: [],
        projects,
      }),
    );
    return sock;
  };

  it("opens and closes from the header chip, and keeps Escape in a dialog to the dialog", () => {
    boot("w1");
    const chip = document.querySelector(".agents-chip")!;
    expect(chip.textContent).toBe("Arunning tests");
    fireEvent.click(chip);
    const pop = document.querySelector(".agent-popover")!;
    expect(pop).not.toBeNull();
    fireEvent.click(within(pop as HTMLElement).getByText("+ Agent"));
    expect(document.querySelector(".dialog")).not.toBeNull();
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(document.querySelector(".dialog")).toBeNull();
    expect(document.querySelector(".agent-popover")).not.toBeNull();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(document.querySelector(".agent-popover")).toBeNull();
  });

  it("opens focused on the agent whose chat avatar was clicked", () => {
    const multi = ws("m", {
      name: "team",
      projectLink: { projectId: "p1", role: "worker" },
      agents: [
        agent("alice", { name: "Alice", model: "claude-opus-5-5" }),
        agent("isla", { name: "Isla", model: "agy/gemini-4-neon" }),
      ],
      messagesLoaded: true,
      messages: [
        {
          id: "m1",
          kind: "agent",
          agentId: "isla",
          content: "hello from isla",
          timestamp: NOW - 1000,
          status: "done",
        },
      ],
    });
    boot("m", [lead, multi]);
    const avatarBtn = document.querySelector('.message-avatar-btn[aria-label="Inspect Isla"]')!;
    fireEvent.click(avatarBtn);
    const names = [...document.querySelectorAll(".agent-popover .ap-agent-name")].map(
      (n) => n.textContent,
    );
    expect(names).toEqual(["Isla"]);
  });

  it("exposes unified Workspaces + Files panes and board entry without an activity bar", () => {
    boot("lead");
    expect(document.querySelector(".activity-bar")).toBeNull();
    expect(document.querySelector(".ws-active-card")).toBeNull();
    expect(document.querySelector(".sidebar-workspaces-pane")).not.toBeNull();
    const filesPane = document.querySelector(".sidebar-files-pane")!;
    expect(filesPane).not.toBeNull();
    expect(filesPane.querySelector(".sidebar-pane-toggle")?.getAttribute("aria-expanded")).toBe(
      "false",
    );
    expect(filesPane.querySelector(".files-changes-toggle")).not.toBeNull();
    expect(document.querySelector(".ws-board-btn")?.getAttribute("aria-label")).toBe(
      "Objectives of clice",
    );
    const headerRail = document.querySelector(".header-rail")!;
    expect(headerRail.parentElement!.className).toBe("workspace-info-bar");
    expect(headerRail.querySelectorAll(".rail-btn")).toHaveLength(2);
  });

  it("opens the board pre-selected to the open worker session's linked objective", async () => {
    boot("w1");
    fireEvent.click(document.querySelector('.ws-board-btn[aria-label="Objectives of clice"]')!);
    await act(() => vi.dynamicImportSettled());
    expect(document.querySelector(".bp-detail-title")!.textContent).toBe("C++20 modules");
    fireEvent.click(document.querySelector(".bp-close")!);

    // From lead (not linked to a single worker objective), the board opens without a selection.
    fireEvent.click(document.querySelector(".ws-group-header")!);
    fireEvent.click(document.querySelector('.ws-board-btn[aria-label="Objectives of clice"]')!);
    await act(() => vi.dynamicImportSettled());
    expect(document.querySelector(".bp-detail-title")).toBeNull();
  });

  it("prefers doing work over a dropped assignment, and falls back to archived links in the board", async () => {
    const droppedFirst: Project = {
      ...project,
      objectives: [
        objective({
          id: "core/dropped",
          title: "Dropped track",
          tasks: [{ id: "t1", text: "old", state: "dropped", session: "w1" }],
        }),
        objective({
          id: "core/active",
          title: "Current work",
          tasks: [{ id: "t2", text: "now", state: "doing", session: "w1" }],
        }),
      ],
    };
    boot("w1", [lead, w1], [opus], [droppedFirst]);
    fireEvent.click(document.querySelector('.ws-board-btn[aria-label="Objectives of clice"]')!);
    await act(() => vi.dynamicImportSettled());
    expect(document.querySelector(".bp-detail-title")!.textContent).toBe("Current work");
    fireEvent.click(document.querySelector(".bp-close")!);
  });

  it("opens the archive view and details when a session's only linked objective is archived", async () => {
    const archivedOnly: Project = {
      ...project,
      objectives: [
        objective({
          id: "core/archived",
          title: "Shipped feature",
          status: "done",
          archived: true,
          sessions: ["w1"],
        }),
      ],
    };
    boot("w1", [lead, w1], [opus], [archivedOnly]);
    fireEvent.click(document.querySelector('.ws-board-btn[aria-label="Objectives of clice"]')!);
    await act(() => vi.dynamicImportSettled());
    expect(document.querySelector(".bp-detail-title")!.textContent).toBe("Shipped feature");
    expect(document.querySelector(".bp-archive-toggle")?.getAttribute("aria-pressed")).toBe("true");
    expect(document.querySelector(".bp-card.selected")?.textContent).toContain("Shipped feature");
  });

  it("repositions on ancestor scroll and closes when the anchor scrolls out of view", () => {
    const scroller = document.createElement("div");
    const anchor = document.createElement("button");
    scroller.appendChild(anchor);
    document.body.appendChild(scroller);
    let top = 100;
    anchor.getBoundingClientRect = () => ({
      top,
      bottom: top + 32,
      left: 24,
      right: 56,
      width: 32,
      height: 32,
      x: 24,
      y: top,
      toJSON: () => ({}),
    });
    scroller.getBoundingClientRect = () => ({
      top: 60,
      bottom: 600,
      left: 0,
      right: 800,
      width: 800,
      height: 540,
      x: 0,
      y: 60,
      toJSON: () => ({}),
    });

    const onClose = vi.fn();
    const { container, unmount } = render(
      <AgentPopover
        session={w1}
        connected
        models={[]}
        actions={{
          onStop: vi.fn(),
          onAddAgent: vi.fn(),
          onClearContext: vi.fn(),
          onRemoveAgent: vi.fn(),
          onSetModel: vi.fn(),
          onSetEffort: vi.fn(),
          onStopTask: vi.fn(),
          onCancelWake: vi.fn(),
          onStopAll: vi.fn(),
        }}
        anchor={anchor}
        align="left"
        onClose={onClose}
      />,
    );
    const pop = container.querySelector(".agent-popover") as HTMLElement;
    expect(pop.style.top).toBe("138px");

    // Scrolling inside the popover itself neither moves nor closes it.
    fireEvent.scroll(container.querySelector(".ap-body")!);
    expect(onClose).not.toHaveBeenCalled();

    // Scrolling the anchor's container moves the popover with the anchor.
    top = 300;
    fireEvent.scroll(scroller);
    expect(onClose).not.toHaveBeenCalled();
    expect(pop.style.top).toBe("338px");

    // Scrolling the anchor above the container's top edge dismisses the popover.
    top = 10;
    fireEvent.scroll(scroller);
    expect(onClose).toHaveBeenCalledTimes(1);

    unmount();
    scroller.remove();
  });

  it("switches model and effort through the chat, and adds agents via ModelPicker", () => {
    const levels = {
      ...w1,
      agents: w1.agents.map((a) => ({ ...a, effortLevels: ["low", "high"] })),
    };
    const cursor = [
      { id: "cursor/composer-2.5", label: "Composer 2.5", backend: "cursor" },
      { id: "cursor/grok-4.7", label: "Grok 4.7", backend: "cursor" },
    ];
    const sock = boot("w1", [lead, levels, w2], [opus, ...cursor]);
    act(() => sock.receive({ type: "config_update", accounts: ["work"], defaultAccount: null }));
    fireEvent.click(document.querySelector(".agents-chip")!);
    const pop = document.querySelector(".agent-popover")!;
    fireEvent.change(pop.querySelector(".ap-model")!, { target: { value: "claude-opus-5-5" } });
    fireEvent.change(pop.querySelector(".ap-effort")!, { target: { value: "high" } });
    expect(sock.frames().filter((f) => f.type === "send_message")).toMatchObject([
      { workspaceId: "w1", content: "/model claude-opus-5-5", target: "kisara" },
      { workspaceId: "w1", content: "/effort high", target: "kisara" },
    ]);

    fireEvent.click(within(pop as HTMLElement).getByText("+ Agent"));
    const accountSelect = document.querySelector<HTMLSelectElement>(".dialog select")!;
    fireEvent.change(accountSelect, { target: { value: "work" } });
    fireEvent.click(document.querySelector(".model-picker-trigger")!);
    fireEvent.click(
      document.querySelector(
        '.model-picker-group[data-backend="cursor"] .model-picker-group-head',
      )!,
    );
    fireEvent.click(
      document.querySelector('.model-picker-option[data-model="cursor/composer-2.5"]')!,
    );
    expect(
      [...document.querySelectorAll(".dialog-field > span")].map((e) => e.textContent),
    ).not.toContain("Account");
    fireEvent.click(document.querySelector(".dialog .btn-primary")!);
    const added = sock.frames().find((f) => f.type === "add_agent")!;
    expect(added).toMatchObject({ workspaceId: "w1", model: "cursor/composer-2.5" });
    expect(added.account).toBeUndefined();
  });
});
