import { describe, it, expect, vi, afterEach } from "vitest";
import { EventEmitter } from "events";
import { Workspace, WorkspaceCallbacks } from "../../src/workspace/workspace";
import { HostRegistry, Host, HostSessionHandle, HostInfo, LocalHost } from "../../src/session/host";
import {
  BackgroundTask,
  BackgroundTaskCheck,
  SessionConfig,
  SessionState,
  UsageStats,
} from "../../src/session/claude";

const emptyUsage: UsageStats = {
  input_tokens: 0,
  output_tokens: 0,
  cache_read_tokens: 0,
  cache_creation_tokens: 0,
  turns: 0,
  duration_ms: 0,
};

// Like ClaudeSession: abort() clears the running flag synchronously.
class FakeSession extends EventEmitter implements HostSessionHandle {
  sessionId: string | null = null;
  usage: UsageStats = { ...emptyUsage };
  isRunning = false;
  sent: string[] = [];
  constructor(private config: SessionConfig) {
    super();
  }
  send(prompt: string): Promise<void> {
    this.sent.push(prompt);
    this.isRunning = true;
    return Promise.resolve();
  }
  abort(): void {
    this.isRunning = false;
  }
  // As ClaudeSession's: never while a turn runs.
  due = false;
  get wakeDue(): boolean {
    return this.due && !this.isRunning;
  }
  wake: { at: number; reason: string } | null = null;
  backgroundTaskList: BackgroundTask[] = [];
  taskChecks = new Map<string, BackgroundTaskCheck>();
  backgroundTaskCheck(taskId: string, includeOutput = false): BackgroundTaskCheck | null {
    const info = this.taskChecks.get(taskId);
    if (!info) return null;
    return includeOutput
      ? info
      : { checkable: info.checkable, command: info.command, log: info.log };
  }
  pendingWake: { prompt: string; reason: string; banner?: string } | null = null;
  takeWake(): { prompt: string; reason: string; banner?: string } | null {
    const w = this.pendingWake;
    this.pendingWake = null;
    this.due = false;
    return w;
  }
  getState(): SessionState {
    return { sessionId: this.sessionId, config: this.config, usage: this.usage };
  }
}

class FakeHost implements Host {
  readonly id = "local";
  readonly label = "Local";
  readonly type = "local" as const;
  readonly connected = true;
  sessions = new Map<string, FakeSession>();
  getInfo(): HostInfo {
    return { id: this.id, label: this.label, type: this.type, connected: this.connected };
  }
  createSession(agentId: string, config: SessionConfig): HostSessionHandle {
    const s = new FakeSession(config);
    this.sessions.set(agentId, s);
    return s;
  }
  destroySession(agentId: string): void {
    this.sessions.get(agentId)?.abort();
    this.sessions.delete(agentId);
  }
  restoreSession(agentId: string, state: SessionState): HostSessionHandle {
    return this.createSession(agentId, state.config);
  }
}

const tick = () => new Promise((r) => setTimeout(r, 5));

function makeWorkspace(cb: Partial<WorkspaceCallbacks> = {}) {
  const host = new FakeHost();
  const registry = new HostRegistry();
  registry.register(host);
  const ws = new Workspace("ws-1", "t", "p", "local", "/tmp", registry, {
    onNewMessage: () => {},
    onStreamEvent: () => {},
    onMessageDone: () => {},
    ...cb,
  });
  const agent = ws.addAgent("A", "claude-fable-5", "a", "#888", {
    backend: "claude",
    providerEnv: { CLAUDE_CODE_OAUTH_TOKEN: "sk-secret" },
  });
  const session = host.sessions.get(agent.id)!;
  return { ws, host, agent, session };
}

describe("Workspace teardown", () => {
  it("dispose does not start a queued prompt and releases the sessions", async () => {
    const { ws, host, session } = makeWorkspace();
    await ws.sendMessage("running");
    await ws.sendMessage("queued");
    ws.dispose();
    await tick();
    expect(session.sent).toEqual(["running"]);
    expect(host.sessions.size).toBe(0);
    expect(session.listenerCount("event")).toBe(0);
  });

  it("a real LocalHost forgets the sessions of a disposed workspace", () => {
    const host = new LocalHost("local", "Local");
    const registry = new HostRegistry();
    registry.register(host);
    const ws = new Workspace("ws-d", "d", "p", "local", "/tmp", registry);
    ws.addAgent("A", "claude-fable-5", "a", "#888", { backend: "claude" });
    ws.dispose();
    expect((host as unknown as { sessions: Map<string, unknown> }).sessions.size).toBe(0);
  });

  it("removing an agent mid-turn finishes its reply and drops its queue", async () => {
    const done: string[] = [];
    const { ws, agent } = makeWorkspace({
      onMessageDone: (_ws, id, status) => done.push(`${id}:${status}`),
    });
    await ws.sendMessage("go");
    await ws.sendMessage("later");
    const reply = ws.messages.find((m) => m.kind === "agent")!;
    const queued = ws.messages.find((m) => m.status === "queued")!;

    expect(ws.removeAgent(agent.id)).toEqual([queued.id]);
    expect(reply.status).toBe("done");
    expect(done).toContain(`${reply.id}:done`);
    expect(ws.messages.some((m) => m.id === queued.id)).toBe(false);
    expect(ws.isIdle).toBe(true);
    expect(ws.removeAgent(agent.id)).toBeNull();
  });
});

describe("Workspace persistence", () => {
  it("never writes account tokens into the state", () => {
    const { ws } = makeWorkspace();
    expect(JSON.stringify(ws.getState())).not.toContain("sk-secret");
  });

  it("background-task churn is reported as transient", () => {
    const updates: Array<boolean | undefined> = [];
    const { session } = makeWorkspace({
      onAgentUpdated: (_ws, _agent, transient) => updates.push(transient),
    });
    session.emit("backgroundTasks", []);
    expect(updates).toEqual([true]);
  });

  it("a reply cut off by a restart is marked interrupted, and orphaned queue entries go", () => {
    const registry = new HostRegistry();
    registry.register(new FakeHost());
    const agent = {
      id: "agent-1",
      name: "A",
      model: "claude-fable-5",
      avatar: "a",
      color: "#888",
      isDefault: true,
      session: {
        sessionId: null,
        config: { cwd: "/tmp", backend: "claude" as const },
        usage: emptyUsage,
      },
    };
    const ws = Workspace.fromState(
      {
        id: "ws-r",
        name: "r",
        project: "p",
        hostId: "local",
        cwd: "/tmp",
        createdAt: 1,
        agents: [agent],
        messages: [
          { id: "u", kind: "user", agentId: null, content: "go", timestamp: 2, status: "done" },
          {
            id: "r",
            kind: "agent",
            agentId: "agent-1",
            content: "half",
            timestamp: 3,
            status: "streaming",
          },
          {
            id: "q1",
            kind: "user",
            agentId: null,
            content: "next",
            timestamp: 4,
            status: "queued",
            queuedFor: "agent-1",
          },
          {
            id: "q2",
            kind: "user",
            agentId: null,
            content: "lost",
            timestamp: 5,
            status: "queued",
            queuedFor: "agent-gone",
          },
        ],
      },
      registry,
    );
    const reply = ws.messages.find((m) => m.id === "r")!;
    expect(reply.status).toBe("done");
    expect(reply.content).toBe("half\n\n*\\[interrupted\\]*");
    expect(ws.messages.map((m) => m.id)).toEqual(["u", "r", "q1"]);
  });
});

describe("Workspace wake-ups", () => {
  it("sends a wake-up the backend let pass once the agent is free, after its queue", async () => {
    const { ws, session } = makeWorkspace();
    const finish = async () => {
      session.isRunning = false;
      session.emit("event", { kind: "result", content: "" });
      await tick();
    };
    await ws.sendMessage("first");
    await ws.sendMessage("queued");
    session.pendingWake = { prompt: "Check the runs.", reason: "runs" };
    session.due = true;
    session.emit("wakeDue");
    await tick();
    expect(session.sent).toEqual(["first"]);
    await finish();
    expect(session.sent).toEqual(["first", "queued"]);
    await finish();
    expect(session.sent).toEqual(["first", "queued", "Check the runs."]);
    const reply = ws.messages.at(-1)!;
    expect(reply.kind).toBe("agent");
    expect(reply.events?.[0]).toMatchObject({ kind: "notice", level: "wakeup" });
    expect(ws.messages.filter((m) => m.kind === "user").map((m) => m.content)).toEqual([
      "first",
      "queued",
    ]);
  });

  it("opens the reply under the banner the session names for its wake-up (an agy task's end)", async () => {
    const { ws, session } = makeWorkspace();
    session.pendingWake = {
      prompt: "[agent-team panel] Background task t1 (`make`) exited with code 0 after 9 s.",
      reason: "`make` finished",
      banner: "`make` finished",
    };
    session.due = true;
    session.emit("wakeDue");
    await tick();
    expect(session.sent).toEqual([
      "[agent-team panel] Background task t1 (`make`) exited with code 0 after 9 s.",
    ]);
    expect(ws.messages.filter((m) => m.kind === "user")).toEqual([]);
    expect(ws.messages.at(-1)!.events?.[0]).toMatchObject({
      kind: "notice",
      level: "wakeup",
      content: "`make` finished",
    });
  });

  it("holds a due wake-up while the queue is paused, and sends it once the pause ends", async () => {
    const { ws, agent, session } = makeWorkspace();
    ws.pauseAgent(agent.id, Date.now() + 60_000);
    session.pendingWake = { prompt: "Check the runs.", reason: "runs" };
    session.due = true;
    session.emit("wakeDue");
    await tick();
    expect(session.sent).toEqual([]);
    ws.endPause(agent.id);
    await tick();
    expect(session.sent).toEqual(["Check the runs."]);
  });

  it("a pending rate-limit retry goes before a due wake-up", async () => {
    const { ws, agent, session } = makeWorkspace();
    await ws.sendMessage("first");
    session.isRunning = false;
    session.emit("event", { kind: "error", content: "Usage limit reached (session)." });
    await tick();
    ws.pauseAgent(agent.id, Date.now() - 1, true);
    session.pendingWake = { prompt: "Check the runs.", reason: "runs" };
    session.due = true;
    session.emit("wakeDue");
    await tick();
    expect(session.sent).toEqual(["first"]);
    expect(ws.retryLast(agent.id)).toBe(true);
    expect(session.sent).toEqual(["first", "first"]);
    session.isRunning = false;
    session.emit("event", { kind: "result", content: "" });
    await tick();
    expect(session.sent).toEqual(["first", "first", "Check the runs."]);
  });
});

describe("Workspace background-task health checks", () => {
  afterEach(() => vi.useRealTimers());

  it("wakes an idle agent with exponential backoff, includes log context, and stops at the cap", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const t0 = Date.now();
    const { ws, session } = makeWorkspace({ taskCheckIntervalsMs: [180_000, 360_000, 900_000] });
    const finish = async () => {
      session.isRunning = false;
      session.emit("event", { kind: "result", content: "" });
      await vi.advanceTimersByTimeAsync(0);
    };

    session.backgroundTaskList = [
      { id: "t1", type: "local_bash", description: "wait for deploy", since: t0 },
    ];
    session.taskChecks.set("t1", {
      checkable: true,
      command: "while ! grep -q READY /tmp/deploy.log; do sleep 5; done",
      log: "/tmp/t1.log",
      lastOutputAt: t0 + 10_000,
      outputTail: "still waiting...\nstill waiting...",
    });
    session.emit("backgroundTasks", session.backgroundTaskList);

    // Before first interval: silent.
    await vi.advanceTimersByTimeAsync(179_000);
    expect(session.sent).toHaveLength(0);

    // Check 1/3 at 3m.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(session.sent).toHaveLength(1);
    expect(session.sent[0]).toContain("Task `t1`");
    expect(session.sent[0]).toContain("check 1/3");
    expect(session.sent[0]).toContain("still waiting...");
    expect(session.sent[0]).toContain("no new output for");
    expect(session.sent[0]).not.toContain("final automatic health check");
    expect(ws.messages.filter((m) => m.kind === "user")).toHaveLength(0);
    expect(ws.messages.at(-1)!.events?.[0]).toMatchObject({
      kind: "notice",
      level: "wakeup",
    });
    expect(ws.messages.at(-1)!.events?.[0]?.content).toContain(
      "Health check: `wait for deploy` still running",
    );

    // Agent spends 20s checking, then finishes turn while task keeps running.
    await vi.advanceTimersByTimeAsync(20_000);
    await finish();

    // Check 2/3 fires 6m AFTER check 1 ended (not 6m after check 1 started).
    await vi.advanceTimersByTimeAsync(359_000);
    expect(session.sent).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(session.sent).toHaveLength(2);
    expect(session.sent[1]).toContain("check 2/3");
    await finish();

    // Check 3/3 fires 15m later and marks itself final.
    await vi.advanceTimersByTimeAsync(900_000);
    expect(session.sent).toHaveLength(3);
    expect(session.sent[2]).toContain("check 3/3");
    expect(session.sent[2]).toContain("final automatic health check");
    await finish();

    // Past the cap: no further automatic checks.
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(session.sent).toHaveLength(3);
    ws.dispose();
  });

  it("skips local_agent, non-checkable daemons, disabled intervals, and finished tasks", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const t0 = Date.now();
    const { ws, session } = makeWorkspace({ taskCheckIntervalsMs: [60_000, 120_000] });
    session.backgroundTaskList = [
      { id: "sa1", type: "local_agent", description: "subagent", since: t0 },
      { id: "d1", type: "local_bash", description: "vite dev", since: t0 },
      { id: "b1", type: "local_bash", description: "quick test", since: t0 },
    ];
    session.taskChecks.set("d1", { checkable: false });
    session.taskChecks.set("b1", { checkable: true });
    session.emit("backgroundTasks", session.backgroundTaskList);

    // Finish b1 before check fires: only sa1 + daemon d1 remain.
    await vi.advanceTimersByTimeAsync(30_000);
    session.backgroundTaskList = session.backgroundTaskList.filter((t) => t.id !== "b1");
    session.emit("backgroundTasks", session.backgroundTaskList);

    await vi.advanceTimersByTimeAsync(600_000);
    expect(session.sent).toHaveLength(0);
    ws.dispose();

    // Disabled config ([]): never fires even for checkable local_bash.
    const disabled = makeWorkspace({ taskCheckIntervalsMs: [] });
    disabled.session.backgroundTaskList = [
      { id: "b2", type: "local_bash", description: "wait", since: Date.now() },
    ];
    disabled.session.emit("backgroundTasks", disabled.session.backgroundTaskList);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(disabled.session.sent).toHaveLength(0);
    disabled.ws.dispose();
  });

  it("waits while busy or paused, defers to a close scheduled wake-up, and batches due tasks", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const t0 = Date.now();
    const { ws, agent, session } = makeWorkspace({ taskCheckIntervalsMs: [180_000, 360_000] });
    const finish = async () => {
      session.isRunning = false;
      session.emit("event", { kind: "result", content: "" });
      await vi.advanceTimersByTimeAsync(0);
    };

    // Start two tasks while paused (rate-limit backoff).
    ws.pauseAgent(agent.id, t0 + 300_000);
    session.backgroundTaskList = [
      { id: "b1", type: "local_bash", description: "job A", since: t0 },
      { id: "b2", type: "local_monitor", description: "watch B", since: t0 },
    ];
    session.emit("backgroundTasks", session.backgroundTaskList);

    // Does not fire while paused, even past the 3m interval.
    await vi.advanceTimersByTimeAsync(240_000);
    expect(session.sent).toHaveLength(0);

    // Pause lifts: fires after 30s grace window, batching both due tasks into one prompt.
    ws.endPause(agent.id);
    await vi.advanceTimersByTimeAsync(29_000);
    expect(session.sent).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(session.sent).toHaveLength(1);
    expect(session.sent[0]).toContain("Task `b1`");
    expect(session.sent[0]).toContain("Task `b2`");
    expect(ws.messages.at(-1)!.events?.[0]).toMatchObject({
      kind: "notice",
      level: "wakeup",
      content: "Health check: 2 background tasks still running",
    });
    await finish();

    // Agent replaces broken tasks with a brand-new task b3 and schedules its own wake-up 10s after b3's due time.
    const t1 = Date.now();
    session.backgroundTaskList = [
      { id: "b3", type: "local_bash", description: "fixed wait", since: t1 },
    ];
    session.wake = { at: t1 + 190_000, reason: "check b3" };
    session.emit("backgroundTasks", session.backgroundTaskList);

    // At 180s, deferred so the agent's own wake-up at 190s gets first dibs.
    await vi.advanceTimersByTimeAsync(180_000);
    expect(session.sent).toHaveLength(1);
    // If the wake-up never arrived by 190s + 60s, the watchdog still fires.
    await vi.advanceTimersByTimeAsync(70_000);
    expect(session.sent).toHaveLength(2);
    expect(session.sent[1]).toContain("Task `b3`");
    expect(session.sent[1]).toContain("check 1/2");
    ws.dispose();
  });

  it("cancels pending timers on dispose", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const { ws, session } = makeWorkspace({ taskCheckIntervalsMs: [60_000] });
    session.backgroundTaskList = [
      { id: "b1", type: "local_bash", description: "stuck", since: Date.now() },
    ];
    session.emit("backgroundTasks", session.backgroundTaskList);
    ws.dispose();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(session.sent).toHaveLength(0);
  });

  it("drops stale health-check retries when tasks end or user writes, and refreshes when still live", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const t0 = Date.now();
    const { ws, agent, session } = makeWorkspace({ taskCheckIntervalsMs: [60_000, 120_000] });
    session.backgroundTaskList = [{ id: "t1", type: "local_bash", description: "wait", since: t0 }];
    session.taskChecks.set("t1", {
      checkable: true,
      log: "/tmp/t1.log",
      lastOutputAt: t0,
      outputTail: "old output",
    });
    session.emit("backgroundTasks", session.backgroundTaskList);

    // Check 1/2 fires and hits a usage limit.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(session.sent).toHaveLength(1);
    expect(session.sent[0]).toContain("old output");
    session.isRunning = false;
    session.emit("event", { kind: "error", content: "Usage limit reached (session)." });
    ws.pauseAgent(agent.id, Date.now() + 60_000, true);
    await vi.advanceTimersByTimeAsync(0);

    // A rate-limited health check is not persisted as a restart retry.
    expect(ws.getState().agents[0].lastPrompt).toBeUndefined();

    // Case 1: task stays live with newer output -> retry regenerates fresh output and stays on check 1/2.
    session.taskChecks.set("t1", {
      checkable: true,
      log: "/tmp/t1.log",
      lastOutputAt: Date.now(),
      outputTail: "fresh output",
    });
    expect(ws.retryLast(agent.id)).toBe(true);
    expect(session.sent).toHaveLength(2);
    expect(session.sent[1]).toContain("fresh output");
    expect(session.sent[1]).toContain("check 1/2");
    expect(session.sent[1]).not.toContain("old output");

    // Rate-limited again, and this time the task finishes during backoff.
    session.isRunning = false;
    session.emit("event", { kind: "error", content: "Usage limit reached (session)." });
    ws.pauseAgent(agent.id, Date.now() + 60_000, true);
    await vi.advanceTimersByTimeAsync(0);
    session.backgroundTaskList = [];
    session.emit("backgroundTasks", []);
    expect(ws.retryLast(agent.id)).toBe(false);
    expect(session.sent).toHaveLength(2);

    // Case 2: user writing during a rate-limited health check supersedes it immediately.
    session.backgroundTaskList = [
      { id: "t2", type: "local_bash", description: "wait 2", since: Date.now() },
    ];
    session.emit("backgroundTasks", session.backgroundTaskList);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(session.sent).toHaveLength(3);
    session.isRunning = false;
    session.emit("event", { kind: "error", content: "Usage limit reached (session)." });
    ws.pauseAgent(agent.id, Date.now() + 60_000, true);
    await vi.advanceTimersByTimeAsync(0);
    await ws.sendMessage("check something else");
    expect(session.sent).toHaveLength(4);
    expect(session.sent[3]).toBe("check something else");
    ws.dispose();
  });

  it("applies reloaded taskCheckIntervalsMs on existing workspaces via refreshTaskWatchdogs", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    let intervals = [180_000, 360_000];
    const { ws, session } = makeWorkspace({ taskCheckIntervalsMs: () => intervals });
    session.backgroundTaskList = [
      { id: "t1", type: "local_bash", description: "wait", since: Date.now() },
    ];
    session.emit("backgroundTasks", session.backgroundTaskList);

    // Hot-reload to 0 (disabled) cancels the armed timer on existing workspaces.
    intervals = [];
    ws.refreshTaskWatchdogs();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(session.sent).toHaveLength(0);

    // Hot-reload back to 60s rearms cleanly (overdue task fires after 30s grace).
    intervals = [60_000];
    ws.refreshTaskWatchdogs();
    await vi.advanceTimersByTimeAsync(29_000);
    expect(session.sent).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(session.sent).toHaveLength(1);
    ws.dispose();
  });

  it("clamps delays above 32-bit setTimeout max without spinning while preserving the deadline", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const huge = 40_000 * 60_000; // 2,400,000,000 ms > 2,147,483,647 ms
    const { ws, session } = makeWorkspace({ taskCheckIntervalsMs: [huge] });
    session.backgroundTaskList = [
      { id: "t1", type: "local_bash", description: "very long", since: Date.now() },
    ];
    session.emit("backgroundTasks", session.backgroundTaskList);

    // Would spin in a 1ms loop if unclamped; here nothing fires even after 1 hour or 24 days.
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(session.sent).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(2_147_483_647 - 3_600_000);
    expect(session.sent).toHaveLength(0);
    // Fires once the full 40,000-minute deadline is reached.
    await vi.advanceTimersByTimeAsync(huge - 2_147_483_647);
    expect(session.sent).toHaveLength(1);
    expect(session.sent[0]).toContain("Task `t1`");
    ws.dispose();
  });

  it("drops rate-limited health-check retries on restart teardown and scopes retries to checked tasks", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const t0 = Date.now();
    const { ws, agent, session } = makeWorkspace({ taskCheckIntervalsMs: [60_000] });
    const finish = async () => {
      session.isRunning = false;
      session.emit("event", { kind: "result", content: "" });
      await vi.advanceTimersByTimeAsync(0);
    };

    // Task A exhausts its single check (1/1).
    session.backgroundTaskList = [
      { id: "tA", type: "local_bash", description: "task A", since: t0 },
    ];
    session.emit("backgroundTasks", session.backgroundTaskList);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(session.sent).toHaveLength(1);
    await finish();

    // Task B starts, hits check 1/1, and gets rate-limited; meanwhile brand-new Task C appears.
    session.backgroundTaskList = [
      { id: "tA", type: "local_bash", description: "task A", since: t0 },
      { id: "tB", type: "local_bash", description: "task B", since: Date.now() },
    ];
    session.emit("backgroundTasks", session.backgroundTaskList);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(session.sent).toHaveLength(2);
    session.isRunning = false;
    session.emit("event", { kind: "error", content: "Usage limit reached (session)." });
    ws.pauseAgent(agent.id, Date.now() + 60_000, true);
    await vi.advanceTimersByTimeAsync(0);

    session.backgroundTaskList = [
      ...session.backgroundTaskList,
      { id: "tC", type: "local_bash", description: "task C", since: Date.now() },
    ];
    session.emit("backgroundTasks", session.backgroundTaskList);

    // Retry rechecks ONLY tB — never exhausted tA or newly started tC.
    expect(ws.retryLast(agent.id)).toBe(true);
    expect(session.sent).toHaveLength(3);
    expect(session.sent[2]).toContain("Task `tB`");
    expect(session.sent[2]).not.toContain("Task `tA`");
    expect(session.sent[2]).not.toContain("Task `tC`");

    // Rate-limited again, then server shuts down with abortAll("restart"): getState() must not persist the retry.
    session.isRunning = false;
    session.emit("event", { kind: "error", content: "Usage limit reached (session)." });
    ws.pauseAgent(agent.id, Date.now() + 60_000, true);
    await vi.advanceTimersByTimeAsync(0);
    ws.abortAll("restart");
    expect(ws.getState().agents[0].pausedUntil).toBeUndefined();
    expect(ws.getState().agents[0].lastPrompt).toBeUndefined();
    ws.dispose();
  });
});
