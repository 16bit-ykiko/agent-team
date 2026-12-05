import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, fireEvent, within, act } from "@testing-library/react";
import { AgentsPanel, type AgentsPanelActions } from "../src/panels/AgentsPanel";
import {
  scopeSessions,
  scopeSummary,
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
  });
});

describe("AgentsPanel", () => {
  const actions = (): AgentsPanelActions => ({
    onOpen: vi.fn(),
    onStop: vi.fn(),
    onArchive: vi.fn(),
    onRestore: vi.fn(),
    onSetReporting: vi.fn(),
    onAddAgent: vi.fn(),
    onClearContext: vi.fn(),
    onRemoveAgent: vi.fn(),
    onSetModel: vi.fn(),
    onSetEffort: vi.fn(),
    onStopTask: vi.fn(),
    onCancelWake: vi.fn(),
    onStopAll: vi.fn(),
  });
  const panel = (a = actions()) => {
    const utils = render(
      <AgentsPanel
        sessions={[lead, w1, w2]}
        project={project}
        activeWsId="w1"
        connected
        models={[]}
        actions={a}
      />,
    );
    return { ...utils, a };
  };

  it("shows each session with where it works, what it works on and its agents", () => {
    const { container } = panel();
    expect(scopeSummary([lead, w1, w2], project)).toBe("clice · 2 sessions · 1 working");
    const card = within(container.querySelector('[aria-label="modules"]') as HTMLElement);
    expect(card.getByText("feat/modules")).toBeTruthy();
    expect(card.getByText("2 changed")).toBeTruthy();
    const work = container.querySelector('[aria-label="modules"] .ap-work')!;
    expect(work.querySelector(".ap-work-title")!.textContent).toBe("C++20 modules");
    expect(work.querySelector(".ap-task")!.textContent).toBe("scan imports");
    expect(card.getByText("running tests")).toBeTruthy();
    expect(card.getByText("opus 5.5 [1m] · high")).toBeTruthy();
    expect(card.getByText("850k / 1M")).toBeTruthy();
    expect(container.querySelector('[aria-label="modules"] .ap-context-bar span')!.className).toBe(
      "high",
    );
    expect(container.querySelector('[aria-label="modules"]')!.className).toContain("active");
  });

  it("folds every card of a project's overview to two lines, unfolded on demand", () => {
    const a = actions();
    const { container } = render(
      <AgentsPanel
        sessions={[lead, w1, w2]}
        project={project}
        activeWsId="lead"
        connected
        models={[]}
        actions={a}
        overview
      />,
    );
    expect(container.querySelector(".ap-agent")).toBeNull();
    const brief = (id: string) => container.querySelector(`[aria-label="${id}"] .ap-brief`)!;
    // An idle agent shows its model and how full its context is; a working one what it does.
    // (Each line starts with the agent's avatar, "A" here.)
    expect(brief("clice · lead").textContent).toBe("Alead-aopus 5.5 [1m]225k");
    expect(brief("modules").textContent).toBe("Akisaraopus 5.5 [1m]running testsStop");
    // A running turn stops without unfolding.
    fireEvent.click(within(brief("modules") as HTMLElement).getByText("Stop"));
    expect(a.onStop).toHaveBeenCalledWith("w1");
    const toggle = container.querySelector('[aria-label="modules"] .ap-toggle')!;
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(toggle);
    const card = container.querySelector('[aria-label="modules"]')!;
    expect(card.querySelector(".ap-brief")).toBeNull();
    expect(card.querySelector(".ap-agent")).not.toBeNull();
    expect(card.querySelector(".ap-task")!.textContent).toBe("scan imports");
  });

  it("writes a task's markdown out: its code and bold, its lines run together", () => {
    const md: Project = {
      ...project,
      objectives: [
        objective({
          title: "`modules` support",
          sessions: ["w1"],
          tasks: [
            {
              id: "t1",
              text: "评估：`CMake` / **Bazel**\n先跑 `check.py`",
              state: "doing",
              session: "w1",
            },
          ],
        }),
      ],
    };
    const { container } = render(
      <AgentsPanel
        sessions={[w1]}
        project={md}
        activeWsId="w1"
        connected
        models={[]}
        actions={actions()}
      />,
    );
    const task = container.querySelector(".ap-task")!;
    expect(task.textContent).toBe("评估：CMake / Bazel 先跑 check.py");
    expect([...task.querySelectorAll("code")].map((c) => c.textContent)).toEqual([
      "CMake",
      "check.py",
    ]);
    expect(task.querySelector("strong")!.textContent).toBe("Bazel");
    expect(container.querySelector(".ap-work-title code")!.textContent).toBe("modules");
  });

  it("says where a session works only when it is not the project's checkout on main", () => {
    const { container } = panel();
    const where = (id: string) => container.querySelector(`[aria-label="${id}"] .ap-where`);
    expect(where("clice · lead")).toBeNull();
    expect(where("modules")!.textContent).toBe("feat/modules2 changed…/work/w1");
  });

  it("acts on the session and agent it was asked from", () => {
    const { container, a } = panel();
    const card = within(container.querySelector('[aria-label="modules"]') as HTMLElement);
    fireEvent.click(card.getByTitle("Open this session"));
    fireEvent.click(card.getByText("Stop"));
    fireEvent.click(card.getByText("+ Agent"));
    fireEvent.click(card.getByLabelText("Clear kisara's context"));
    fireEvent.click(card.getByLabelText("Remove kisara"));
    expect(a.onOpen).toHaveBeenCalledWith("w1");
    expect(a.onStop).toHaveBeenCalledWith("w1");
    expect(a.onAddAgent).toHaveBeenCalledWith("w1");
    expect(a.onClearContext).toHaveBeenCalledWith("w1", "kisara");
    expect(a.onRemoveAgent).toHaveBeenCalledWith("w1", "kisara");
    const leadCard = within(container.querySelector('[aria-label="clice · lead"]') as HTMLElement);
    expect(leadCard.queryByText("Stop")).toBeNull();
    // A lead goes with its project.
    expect(leadCard.queryByText("Archive")).toBeNull();
  });

  it("marks an idle worker waiting for the user's reply beside its name, whole in the title", () => {
    const long = "fix the wake-up time the CLI rounds up to the minute so the panel shows it early";
    const quiet = ws("w3", {
      name: long,
      projectLink: { projectId: "p1", role: "worker" },
      awaitsUser: true,
    });
    const { container } = render(
      <AgentsPanel
        sessions={[lead, { ...w1, awaitsUser: true }, quiet]}
        project={project}
        activeWsId="w1"
        connected
        models={[]}
        actions={actions()}
      />,
    );
    const name = container.querySelector(`[aria-label="${long}"] .ap-session-name`)!;
    expect(name.querySelector(".clip")!.getAttribute("title")).toBe(long);
    expect(name.querySelector(".awaits-tag")!.textContent).toBe("your turn");
    // A working session is not waiting, whatever the last word was.
    expect(container.querySelector('[aria-label="modules"] .awaits-tag')).toBeNull();
  });

  it("ends every card's head with its time, so times line up with or without a button", () => {
    const { container } = panel();
    const heads = [...container.querySelectorAll(".ap-session-head")];
    expect(heads.length).toBeGreaterThan(2);
    for (const h of heads) expect(h.lastElementChild!.className).toBe("ap-when");
  });

  it("switches whether a session reports to the lead, the lead having no switch", () => {
    const { container, a } = panel();
    const card = (name: string) => container.querySelector(`[aria-label="${name}"]`)!;
    expect(card("clice · lead").querySelector(".report-switch")).toBeNull();
    const own = card("modules").querySelector<HTMLButtonElement>(
      ".ap-session-foot .report-switch",
    )!;
    expect(own.textContent).toBe("Reports to lead");
    fireEvent.click(own);
    expect(a.onSetReporting).toHaveBeenCalledWith("w1", false);
  });

  it("leaves out the brief row when a folded session has no agents, and tags models by backend", () => {
    const empty = ws("empty", {
      name: "test-gemini",
      projectLink: { projectId: "p1", role: "worker" },
      agents: [],
    });
    const agy = ws("agy", {
      name: "neon-run",
      projectLink: { projectId: "p1", role: "worker" },
      agents: [agent("alice", { model: "agy/gemini-4-neon" })],
    });
    const { container } = render(
      <AgentsPanel
        sessions={[lead, agy, empty]}
        project={project}
        activeWsId="lead"
        connected
        models={[]}
        actions={actions()}
        overview
      />,
    );
    expect(container.querySelector('[aria-label="test-gemini"] .ap-brief')).toBeNull();
    const model = container.querySelector('[aria-label="neon-run"] .ap-brief-model')!;
    expect(model.textContent).toBe("gemini 4 neon");
    expect(model.className).toContain("mb-agy");
  });

  it("keeps archived sessions folded away, restorable", () => {
    const { container, a } = panel();
    const archived = container.querySelector(".ap-archived")!;
    expect(archived.querySelector("summary")!.textContent).toBe("Archived · 1");
    fireEvent.click(within(archived as HTMLElement).getByText("Restore"));
    expect(a.onRestore).toHaveBeenCalledWith("w2");
  });
});

describe("a session's actions by its state", () => {
  const buttons = (state: AgentInfo["state"]) => {
    const { container, unmount } = render(
      <AgentsPanel
        sessions={[ws("s", { agents: [agent("a", { state })] })]}
        project={undefined}
        activeWsId="s"
        connected
        models={[]}
        actions={{
          onOpen: vi.fn(),
          onStop: vi.fn(),
          onArchive: vi.fn(),
          onRestore: vi.fn(),
          onSetReporting: vi.fn(),
          onAddAgent: vi.fn(),
          onClearContext: vi.fn(),
          onRemoveAgent: vi.fn(),
          onSetModel: vi.fn(),
          onSetEffort: vi.fn(),
          onStopTask: vi.fn(),
          onCancelWake: vi.fn(),
          onStopAll: vi.fn(),
        }}
      />,
    );
    // Under the agents: adding one first, the session's own action at the edge.
    expect(container.querySelector(".ap-session-head .panel-btn")).toBeNull();
    const names = [...container.querySelectorAll(".ap-session-foot .panel-btn")].map(
      (b) => b.textContent,
    );
    unmount();
    return names;
  };

  it("stops only a running turn, and archives a sleeping session like an idle one", () => {
    expect(buttons("working")).toEqual(["+ Agent", "Stop"]);
    expect(buttons("waiting")).toEqual(["+ Agent"]);
    expect(buttons("sleeping")).toEqual(["+ Agent", "Archive"]);
    expect(buttons("idle")).toEqual(["+ Agent", "Archive"]);
  });
});

describe("the agents panel in the app", () => {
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
  const boot = (active = "lead", workspaces = [lead, w1, w2], models: object[] = [opus]) => {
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
        projects: [project],
      }),
    );
    return sock;
  };

  it("opens from the header chip, which sums up the open session's agents", () => {
    boot("w1");
    const chip = document.querySelector(".agents-chip")!;
    expect(chip.textContent).toBe("Arunning tests");
    fireEvent.click(chip);
    expect(document.querySelector(".side-panel")!.getAttribute("aria-label")).toBe("Agents");
    fireEvent.click(chip);
    expect(document.querySelector(".side-panel")).toBeNull();
  });

  it("tags the lead and an isolated worker, in the sidebar and on the cards", () => {
    const isolated = {
      ...w1,
      projectLink: { projectId: "p1", role: "worker" as const, isolated: true },
    };
    boot("lead", [lead, isolated, w2]);
    fireEvent.click(document.querySelector(".agents-chip")!);
    const tags = (selector: string) =>
      [...document.querySelectorAll(selector)].map((e) => [
        e.querySelector(".clip")!.textContent,
        e.querySelector(".task-role-tag")?.textContent ?? null,
      ]);
    // The lead heads its group; an archived worker is out of the list.
    expect(tags(".task-item")).toEqual([["modules", "isolated"]]);
    // The lead's card is named "lead" already.
    expect(tags(".ap-session-name")).toEqual([
      ["lead", null],
      ["modules", "isolated"],
      ["docs", null],
    ]);
  });

  it("is the project's overview from its lead, folded; a worker's own session alone, unfolded", () => {
    boot("lead");
    fireEvent.click(document.querySelector(".agents-chip")!);
    expect(document.querySelector(".side-panel-sub")!.textContent).toBe(
      "clice · 2 sessions · 1 working",
    );
    expect(
      document.querySelector('.side-rail [aria-label="Agents and sessions"]')!.textContent,
    ).toBe("1");
    const cards = () =>
      [...document.querySelectorAll(".ap-session")].map((c) => [
        c.getAttribute("aria-label"),
        c.querySelector(".ap-toggle")!.getAttribute("aria-expanded"),
      ]);
    expect(cards()).toEqual([
      ["clice · lead", "false"],
      ["modules", "false"],
      ["docs", "false"],
    ]);
    fireEvent.click(document.querySelector('[aria-label="modules"] .ap-session-name')!);
    expect(cards()).toEqual([["modules", "true"]]);
    expect(document.querySelector(".side-panel-sub")!.textContent).toBe(
      "modules · 1 agent · 1 working",
    );
    // Background work is in the session's own card: no panel of its own.
    expect(document.querySelector('.side-rail [aria-label="Background tasks"]')).toBeNull();
  });

  it("pins beside the chat and remembers it", () => {
    boot();
    fireEvent.click(document.querySelector('.side-rail [aria-label="Agents and sessions"]')!);
    expect(document.querySelector(".side-panel")!.className).toContain("docked");
    fireEvent.click(document.querySelector(".side-panel-pin")!);
    expect(document.querySelector(".side-panel")!.className).toContain("floating");
    expect(localStorage.getItem("panelDock")).toBe("0");
    fireEvent.click(document.querySelector(".side-panel-pin")!);
    expect(document.querySelector(".side-panel")!.className).toContain("docked");
    expect(localStorage.getItem("panelDock")).toBe("1");
    fireEvent.keyDown(document.querySelector(".side-panel-body")!, { key: "Escape" });
    expect(document.querySelector(".side-panel")).toBeNull();
  });

  it("opens beside the chat, where floating would cut its lines", () => {
    boot();
    fireEvent.click(document.querySelector(".agents-chip")!);
    expect(document.querySelector(".side-panel")!.className).toContain("docked");
    expect(localStorage.getItem("panelDock")).toBeNull();
  });

  it("names project sessions without the project's name, the lead once", () => {
    boot();
    fireEvent.click(document.querySelector(".agents-chip")!);
    const names = [...document.querySelectorAll(".ap-session-name")].map((n) => n.textContent);
    expect(names).toContain("lead");
    expect(names.some((n) => n?.includes("clice"))).toBe(false);
  });

  it("takes focus when opened, and leaves Escape in a dialog to the dialog", () => {
    boot();
    fireEvent.click(document.querySelector(".agents-chip")!);
    const panel = document.querySelector(".side-panel")!;
    expect(document.activeElement).toBe(panel);
    fireEvent.click(document.querySelector('[aria-label="clice · lead"] .ap-toggle')!);
    const leadCard = within(document.querySelector('[aria-label="clice · lead"]') as HTMLElement);
    fireEvent.click(leadCard.getByText("+ Agent"));
    expect(document.querySelector(".dialog")!.contains(document.activeElement)).toBe(true);
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(document.querySelector(".dialog")).toBeNull();
    expect(document.querySelector(".side-panel")).not.toBeNull();
  });

  it("fits a width saved on a wider screen, leaving the chat its room", () => {
    localStorage.setItem("listPanelWidth", "5000");
    vi.stubGlobal("innerWidth", 1000);
    boot();
    fireEvent.click(document.querySelector(".agents-chip")!);
    // 1000 - 260 (sidebar) - 44 (rail) - 360 (the chat's least).
    expect((document.querySelector(".side-panel") as HTMLElement).style.width).toBe("336px");
  });

  it("grows with the window until dragged, and goes back to that on a double-click", () => {
    vi.stubGlobal("innerWidth", 2560);
    boot();
    fireEvent.click(document.querySelector(".agents-chip")!);
    const panel = () => document.querySelector(".side-panel") as HTMLElement;
    expect(panel().style.width).toBe("560px");
    expect(localStorage.getItem("listPanelWidth")).toBeNull();
    const edge = document.querySelector(".side-panel-resize")!;
    fireEvent.pointerDown(edge, { clientX: 2000, pointerId: 1 });
    fireEvent.pointerMove(edge, { clientX: 1800, pointerId: 1 });
    fireEvent.pointerUp(edge, { pointerId: 1 });
    expect(panel().style.width).toBe("760px");
    expect(localStorage.getItem("listPanelWidth")).toBe("760");
    fireEvent.doubleClick(edge);
    expect(panel().style.width).toBe("560px");
    expect(localStorage.getItem("listPanelWidth")).toBeNull();
  });

  it("puts the phone's rail on the branch line, not a line of its own", () => {
    boot();
    const rail = document.querySelector(".header-rail")!;
    expect(rail.parentElement!.className).toBe("workspace-info-bar");
    // Objectives, agents (background work included), files, changes.
    expect(rail.querySelectorAll(".rail-btn")).toHaveLength(4);
  });

  it("leaves the lead to the sidebar: a worker's branch line has no button for it", () => {
    boot("w1");
    const bar = document.querySelector(".workspace-info-bar")!;
    expect(bar.querySelector('[title^="Open the lead"]')).toBeNull();
    expect([...bar.querySelectorAll("button:not(.rail-btn)")].map((b) => b.textContent)).toEqual([
      "Reports to lead",
      "Archive",
    ]);
  });

  it("maximises over the chat until closed", () => {
    boot();
    fireEvent.click(document.querySelector(".agents-chip")!);
    fireEvent.click(document.querySelector(".side-panel-max")!);
    const panel = () => document.querySelector(".side-panel") as HTMLElement;
    expect(panel().className).toContain("maximized");
    expect(panel().style.left).toBe("260px");
    expect(panel().style.width).toBe("");
    expect(document.querySelector(".side-panel-pin")).toBeNull();
    expect(document.querySelector(".side-panel-resize")).toBeNull();
    fireEvent.click(document.querySelector(".side-panel-max")!);
    expect(panel().className).not.toContain("maximized");
    fireEvent.click(document.querySelector(".side-panel-max")!);
    fireEvent.click(document.querySelector(".side-panel-close")!);
    fireEvent.click(document.querySelector(".agents-chip")!);
    expect(panel().className).not.toContain("maximized");
  });

  it("steps aside for a session opened on a phone held sideways", () => {
    vi.stubGlobal(
      "matchMedia",
      (q: string) => ({ matches: q.includes("(max-height: 500px)") }) as MediaQueryList,
    );
    boot();
    fireEvent.click(document.querySelector(".agents-chip")!);
    fireEvent.click(document.querySelector('[aria-label="clice · lead"] .ap-session-name')!);
    expect(document.querySelector(".side-panel")).toBeNull();
  });

  it("switches an agent's model through the chat, so the switch shows where it happened", () => {
    const sock = boot("w1");
    fireEvent.click(document.querySelector(".agents-chip")!);
    const card = document.querySelector('[aria-label="modules"]')!;
    fireEvent.change(card.querySelector(".ap-model")!, { target: { value: "claude-opus-5-5" } });
    expect(sock.frames().find((f) => f.type === "send_message")).toMatchObject({
      workspaceId: "w1",
      content: "/model claude-opus-5-5",
      target: "kisara",
    });
  });

  it("sets an agent's effort through the chat as well", () => {
    const levels = {
      ...w1,
      agents: w1.agents.map((a) => ({ ...a, effortLevels: ["low", "high"] })),
    };
    const sock = boot("w1", [lead, levels, w2]);
    fireEvent.click(document.querySelector(".agents-chip")!);
    const card = document.querySelector('[aria-label="modules"]')!;
    fireEvent.change(card.querySelector(".ap-effort")!, { target: { value: "high" } });
    expect(sock.frames().find((f) => f.type === "send_message")).toMatchObject({
      workspaceId: "w1",
      content: "/effort high",
      target: "kisara",
    });
  });

  it("offers Cursor's models in their own group, and moves a Cursor agent only among them", () => {
    const cursor = [
      { id: "cursor/composer-2.5", label: "Composer 2.5", backend: "cursor" },
      { id: "cursor/grok-4.7", label: "Grok 4.7", backend: "cursor" },
    ];
    const w3 = ws("w3", {
      name: "parser",
      projectLink: { projectId: "p1", role: "worker" },
      agents: [agent("isla", { model: "cursor/composer-2.5" })],
    });
    boot("w3", [lead, w1, w3], [opus, ...cursor]);
    fireEvent.click(document.querySelector(".agents-chip")!);
    const card = document.querySelector('[aria-label="parser"]')!;
    const options = [...card.querySelectorAll(".ap-model option")].map((o) => o.textContent);
    expect(options).toEqual(["composer 2.5", "grok 4.7"]);
    fireEvent.click(within(card as HTMLElement).getByText("+ Agent"));
    fireEvent.click(document.querySelector(".model-picker-trigger")!);
    const heads = [...document.querySelectorAll(".model-picker-group")].map((g) => [
      g.querySelector(".model-picker-group-label")!.textContent,
      g.querySelector(".model-picker-group-head")!.getAttribute("aria-expanded"),
    ]);
    expect(heads).toEqual([
      ["Claude", "false"],
      ["Cursor", "false"],
    ]);
    fireEvent.click(
      document.querySelector(
        '.model-picker-group[data-backend="cursor"] .model-picker-group-head',
      )!,
    );
    expect(
      [
        ...document.querySelectorAll(
          '.model-picker-group[data-backend="cursor"] .model-picker-option',
        ),
      ].map((o) => o.textContent),
    ).toEqual(["Composer 2.5", "Grok 4.7"]);
  });

  it("offers the Claude accounts only for a Claude model", () => {
    const sock = boot(
      "lead",
      [lead, w1, w2],
      [opus, { id: "cursor/composer-2.5", label: "Composer 2.5", backend: "cursor" }],
    );
    act(() => sock.receive({ type: "config_update", accounts: ["work"], defaultAccount: null }));
    fireEvent.click(document.querySelector(".agents-chip")!);
    fireEvent.click(document.querySelector('[aria-label="clice · lead"] .ap-toggle')!);
    const leadCard = within(document.querySelector('[aria-label="clice · lead"]') as HTMLElement);
    fireEvent.click(leadCard.getByText("+ Agent"));
    const fields = () =>
      [...document.querySelectorAll(".dialog-field > span")].map((e) => e.textContent);
    expect(fields()).toContain("Account");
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
    expect(fields()).not.toContain("Account");
    fireEvent.click(document.querySelector(".dialog .btn-primary")!);
    const added = sock.frames().find((f) => f.type === "add_agent")!;
    expect(added).toMatchObject({ model: "cursor/composer-2.5" });
    expect(added.account).toBeUndefined();
  });

  it("adds a Claude agent on the account picked for it", () => {
    const sock = boot("lead", [lead, w1, w2], [opus]);
    act(() => sock.receive({ type: "config_update", accounts: ["work"], defaultAccount: null }));
    fireEvent.click(document.querySelector(".agents-chip")!);
    fireEvent.click(document.querySelector('[aria-label="clice · lead"] .ap-toggle')!);
    const leadCard = within(document.querySelector('[aria-label="clice · lead"]') as HTMLElement);
    fireEvent.click(leadCard.getByText("+ Agent"));
    const accountSelect = document.querySelector<HTMLSelectElement>(".dialog select")!;
    fireEvent.change(accountSelect, { target: { value: "work" } });
    fireEvent.click(document.querySelector(".dialog .btn-primary")!);
    expect(sock.frames().find((f) => f.type === "add_agent")).toMatchObject({
      model: "claude-opus-5-5",
      account: "work",
    });
  });

  it("adds an agent to the session it was asked from", () => {
    const sock = boot();
    fireEvent.click(document.querySelector(".agents-chip")!);
    fireEvent.click(document.querySelector('[aria-label="clice · lead"] .ap-toggle')!);
    const leadCard = within(document.querySelector('[aria-label="clice · lead"]') as HTMLElement);
    fireEvent.click(leadCard.getByText("+ Agent"));
    fireEvent.click(document.querySelector(".dialog .btn-primary")!);
    expect(sock.frames().find((f) => f.type === "add_agent")).toMatchObject({
      workspaceId: "lead",
      model: "claude-opus-5-5",
    });
  });
});

describe("an agent's state line", () => {
  const task = { id: "t1", type: "local_bash", description: "build", since: 1 };
  const lines = (session: Workspace, connected = true) => {
    const { container, unmount } = render(
      <AgentsPanel
        sessions={[session]}
        project={undefined}
        activeWsId={session.id}
        connected={connected}
        models={[]}
        actions={{
          onOpen: vi.fn(),
          onStop: vi.fn(),
          onArchive: vi.fn(),
          onRestore: vi.fn(),
          onSetReporting: vi.fn(),
          onAddAgent: vi.fn(),
          onClearContext: vi.fn(),
          onRemoveAgent: vi.fn(),
          onSetModel: vi.fn(),
          onSetEffort: vi.fn(),
          onStopTask: vi.fn(),
          onCancelWake: vi.fn(),
          onStopAll: vi.fn(),
        }}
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

  it("is left out for an idle agent, kept for anything worth knowing", () => {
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
      nap: "sleeping · 1 in background",
    });
    expect(lines(ws("s", { agents: [agent("idle")] }), false)).toEqual({ idle: "offline" });
    expect(lines(ws("s", { agents: [agent("idle")], archivedAt: 1 }))).toEqual({
      idle: "archived",
    });
  });
});

describe("the summary of a workspace on its own", () => {
  it("counts its agents, not its one session", () => {
    const solo = ws("solo", {
      agents: [agent("a", { state: "working" }), agent("b", { state: "working" })],
    });
    expect(scopeSummary([solo], undefined)).toBe("solo · 2 agents · 2 working");
    expect(scopeSummary([{ ...solo, archivedAt: 1 }], undefined)).toBe("solo · archived");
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
      <AgentsPanel
        sessions={[ws("s", { agents: [a] })]}
        project={undefined}
        activeWsId="s"
        connected={connected}
        models={models}
        actions={{
          onOpen: vi.fn(),
          onStop: vi.fn(),
          onArchive: vi.fn(),
          onRestore: vi.fn(),
          onSetReporting: vi.fn(),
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

  it("offers the Claude models, the current one first when the list has dropped it", () => {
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

  it("moves an agy conversation between agy models, one the list lacks first", () => {
    const { container, onSetModel } = render1(agent("g", { model: "agy/gemini-4-argon" }));
    const select = container.querySelector(".ap-model:not(.ap-effort)") as HTMLSelectElement;
    expect([...select.options].map((o) => o.value)).toEqual([
      "agy/gemini-4-argon",
      "agy/gemini-4-carbon",
      "agy/gemini-3.8-flash",
    ]);
    fireEvent.change(select, { target: { value: "agy/gemini-3.8-flash" } });
    expect(onSetModel).toHaveBeenCalledWith("s", "g", "agy/gemini-3.8-flash");
  });

  it("moves a Codex thread between Codex models, and offers nothing while offline", () => {
    const { container, onSetModel } = render1(agent("c", { model: "gpt-6-astra" }));
    const select = container.querySelector(".ap-model:not(.ap-effort)")!;
    expect(options(select)).toEqual(["gpt 6 astra", "gpt 5.6 sol"]);
    fireEvent.change(select, { target: { value: "gpt-5.6-sol" } });
    expect(onSetModel).toHaveBeenCalledWith("s", "c", "gpt-5.6-sol");
    expect(
      render1(agent("a", { model: "claude-opus-5-5" }), false).container.querySelector(".ap-model"),
    ).toBeNull();
  });

  it("offers the model's effort levels, its default while none is set", () => {
    const fresh = render1(agent("c", { model: "gpt-6-astra", effortLevels: ["low", "high"] }));
    const select = fresh.container.querySelector(".ap-effort")!;
    expect(options(select)).toEqual(["default (high)", "low", "high"]);
    fireEvent.change(select, { target: { value: "low" } });
    expect(fresh.onSetEffort).toHaveBeenCalledWith("s", "c", "low");
    fresh.unmount();

    const set = render1(
      agent("a", { model: "claude-opus-5-5", effort: "max", effortLevels: five }),
    );
    expect(options(set.container.querySelector(".ap-effort"))).toEqual(five);
    expect((set.container.querySelector(".ap-effort") as HTMLSelectElement).value).toBe("max");
    set.unmount();

    // A level its model's list has since lost still shows as it is.
    const lost = render1(
      agent("c", { model: "gpt-6-astra", effort: "xhigh", effortLevels: ["low", "high"] }),
    );
    const kept = lost.container.querySelector(".ap-effort") as HTMLSelectElement;
    expect(options(kept)).toEqual(["xhigh", "low", "high"]);
    expect(kept.value).toBe("xhigh");
    lost.unmount();

    // A model with no levels, or no connection: the effort as text, if any.
    const none = render1(agent("k", { model: "cursor/composer-2.5", effortLevels: [] }));
    expect(none.container.querySelector(".ap-effort")).toBeNull();
    none.unmount();
    const offline = render1(
      agent("a", { model: "claude-opus-5-5", effort: "max", effortLevels: five }),
      false,
    );
    expect(offline.container.querySelector(".ap-effort")).toBeNull();
    expect(offline.container.querySelector(".ap-meta")!.textContent).toContain(" · max");
  });
});
