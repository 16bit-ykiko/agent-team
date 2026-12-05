import { describe, it, expect, vi } from "vitest";
import { Workspace, Message, WorkspaceCallbacks } from "../../src/workspace/workspace";
import { HostRegistry } from "../../src/session/host";
import { StreamEvent } from "../../src/session/claude";
import { FakeHost, FakeSession } from "./fakes";

function makeWorkspace(model = "claude-fable-5") {
  const host = new FakeHost();
  const registry = new HostRegistry();
  registry.register(host);
  const done: Array<{ msgId: string; status: string }> = [];
  // What clients are told, in order.
  const log: string[] = [];
  const cb: WorkspaceCallbacks = {
    onNewMessage: (_wsId, msg) => log.push(`new ${msg.id} ${msg.status}`),
    onStreamEvent: (_wsId, msg, event) => log.push(`event ${msg.id} ${event.kind}`),
    onMessageDone: (_wsId, msgId, status) => {
      done.push({ msgId, status });
      log.push(`done ${msgId} ${status}`);
    },
    onAgentBusy: () => log.push("busy"),
    onAgentIdle: () => log.push("idle"),
  };
  const ws = new Workspace("ws-1", "test", "proj", "local", "/tmp", registry, cb);
  const agentInfo = ws.addAgent("A", model, "🤖", "#888", {
    backend: model.startsWith("gpt-") ? "codex" : "claude",
  });
  const session = host.lastSession!;
  const emit = (e: Partial<StreamEvent>) => session.emit("event", e);
  const agentMsgs = () => ws.messages.filter((m): m is Message => m.kind === "agent");
  return { ws, emit, done, log, agentMsgs, agentInfo, session, host };
}

const subagentStart = (taskId: string): Partial<StreamEvent> => ({
  kind: "subagent_start",
  content: "desc",
  toolUseId: `tool-${taskId}`,
  subagent: { taskId, description: "desc", status: "running", events: [] },
});

describe("unread messages", () => {
  it("counts every new message until a client shows the session, across a restart", () => {
    const { ws, emit, host } = makeWorkspace();
    ws.unseen = 0;
    ws.postSystemMessage("note");
    emit({ kind: "text_delta", content: "reply" });
    emit({ kind: "text_delta", content: " grows" });
    expect(ws.getInfo(false).unread).toBe(2);
    const registry = new HostRegistry();
    registry.register(host);
    const back = Workspace.fromState(ws.getState(), registry);
    expect(back.getInfo(false).unread).toBe(2);
    ws.unseen = 0;
    expect(ws.getState()).not.toHaveProperty("unread");
  });
});

describe("Workspace event aggregation", () => {
  it("accumulates text deltas into message content", () => {
    const { emit, agentMsgs } = makeWorkspace();
    emit({ kind: "text_delta", content: "Hello " });
    emit({ kind: "text_delta", content: "world" });

    expect(agentMsgs()).toHaveLength(1);
    expect(agentMsgs()[0].content).toBe("Hello world");
  });

  it("puts a block's thinking tokens on the block instead of listing them", () => {
    const { emit, agentMsgs } = makeWorkspace();
    emit({ kind: "thinking", content: "Hm", durationMs: 1200 });
    emit({ kind: "tool_use", content: "Read /a", toolUseId: "t1" });
    emit({ kind: "thinking_tokens", content: "", tokens: 42 });
    expect(agentMsgs()[0].events!.map((e) => [e.kind, e.tokens])).toEqual([
      ["thinking", 42],
      ["tool_use", undefined],
    ]);
  });

  it("pairs a tool_result onto its tool_use event", () => {
    const { emit, agentMsgs } = makeWorkspace();
    emit({ kind: "tool_use", content: "Read /a", toolUseId: "t1" });
    emit({ kind: "tool_result", content: "file contents", toolUseId: "t1" });

    const events = agentMsgs()[0].events!;
    expect(events).toHaveLength(1);
    expect(events[0].kind).toBe("tool_use");
    expect(events[0].toolResult).toBe("file contents");
  });

  it("marks a tool_use whose result was a failure", () => {
    const { emit, agentMsgs } = makeWorkspace();
    emit({ kind: "tool_use", content: "**start_session** x", toolUseId: "t1" });
    emit({ kind: "tool_result", content: "Not a directory", toolUseId: "t1", isError: true });
    emit({ kind: "tool_use", content: "Read /a", toolUseId: "t2" });
    emit({ kind: "tool_result", content: "body", toolUseId: "t2" });
    expect(agentMsgs()[0].events!.map((e) => e.toolResultIsError)).toEqual([true, undefined]);
  });

  it("merges the subagent lifecycle onto the start event", () => {
    const { emit, agentMsgs } = makeWorkspace();
    emit(subagentStart("task-1"));
    emit({
      kind: "subagent_progress",
      content: "",
      subagent: {
        taskId: "task-1",
        description: "",
        _innerEvent: { kind: "tool_use", content: "Grep foo", toolUseId: "inner-1" },
      },
    });
    emit({
      kind: "subagent_progress",
      content: "",
      subagent: {
        taskId: "task-1",
        description: "",
        _innerEvent: {
          kind: "tool_result",
          content: "matches",
          toolUseId: "inner-1",
        },
      },
    });
    emit({
      kind: "subagent_done",
      content: "",
      subagent: { taskId: "task-1", description: "", status: "completed", summary: "found it" },
    });

    const events = agentMsgs()[0].events!;
    const start = events.find((e) => e.kind === "subagent_start")!;
    expect(start.subagent?.status).toBe("completed");
    expect(start.subagent?.summary).toBe("found it");
    // Inner tool_use/tool_result were paired inside the start event.
    expect(start.subagent?.events).toHaveLength(1);
    expect(start.subagent?.events?.[0].toolResult).toBe("matches");
    // No dangling standalone progress entry remains.
    expect(events.some((e) => e.kind === "subagent_progress")).toBe(false);
  });

  it("keeps a card's time when a later end carries none, as the client does", () => {
    const { emit, agentMsgs } = makeWorkspace();
    const start = subagentStart("task-1");
    const end = (durationMs?: number): Partial<StreamEvent> => ({
      kind: "subagent_done",
      content: "",
      subagent: {
        taskId: "task-1",
        description: "",
        status: "completed",
        ...(durationMs != null && { durationMs }),
      },
    });
    emit(start);
    emit(end(6000));
    emit(end());
    const card = agentMsgs()[0].events!.find((e) => e.kind === "subagent_start")!;
    expect(card.subagent?.durationMs).toBe(6000);
    // The client side: tests/snap/merge.test.ts.
  });

  it("routes late subagent events to the finalized owner message", () => {
    const { emit, done, agentMsgs } = makeWorkspace();
    emit(subagentStart("task-1"));
    emit({ kind: "result", content: "" });
    expect(done).toHaveLength(1);

    // Subagent finishes after the turn was finalized.
    emit({
      kind: "subagent_done",
      content: "",
      subagent: { taskId: "task-1", description: "", status: "completed", summary: "late" },
    });

    // No new agent message bubble was created for the late event.
    expect(agentMsgs()).toHaveLength(1);
    const start = agentMsgs()[0].events!.find((e) => e.kind === "subagent_start")!;
    expect(start.subagent?.status).toBe("completed");
    expect(start.subagent?.summary).toBe("late");
  });

  it("records the account an agent was created with", () => {
    const host = new FakeHost();
    const registry = new HostRegistry();
    registry.register(host);
    const ws = new Workspace("ws-acct", "t", "p", "local", "/tmp", registry, {
      onNewMessage: () => {},
      onStreamEvent: () => {},
      onMessageDone: () => {},
    });
    const info = ws.addAgent(
      "B",
      "claude-fable-5",
      "🤖",
      "#888",
      { providerEnv: { CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-x" } },
      "work",
    );
    expect(info.account).toBe("work");
    // Persisted state keeps the account so restore can re-resolve the token.
    expect(ws.getState().agents[0].account).toBe("work");
  });

  it("cancelSubagent delegates to the owning session's stopTask", () => {
    const { ws, agentInfo, session } = makeWorkspace();
    ws.cancelSubagent(agentInfo.id, "task-42");
    expect(session.stoppedTasks).toEqual(["task-42"]);
    expect(() => ws.cancelSubagent("nonexistent", "task-42")).toThrow(/Agent not found/);
  });

  it("finalizes the message on result and starts a fresh one on the next event", () => {
    const { emit, done, agentMsgs } = makeWorkspace();
    emit({ kind: "text_delta", content: "first turn" });
    emit({ kind: "result", content: "" });
    emit({ kind: "text_delta", content: "second turn" });

    expect(done).toHaveLength(1);
    expect(done[0].status).toBe("done");
    expect(agentMsgs()).toHaveLength(2);
    expect(agentMsgs()[1].content).toBe("second turn");
  });
});

describe("message queue", () => {
  const tick = () => new Promise((r) => setTimeout(r, 5));

  it("dispatches immediately when the agent is idle", async () => {
    const { ws, session, agentMsgs } = makeWorkspace();
    await ws.sendMessage("first task");
    expect(session.sent).toEqual(["first task"]);
    expect(ws.messages.find((m) => m.kind === "user")!.status).toBe("done");
    expect(agentMsgs()).toHaveLength(1);
  });

  it("queues messages for a busy agent and drains FIFO on idle", async () => {
    const { ws, emit, session, agentMsgs } = makeWorkspace();
    session.isRunning = true;
    await ws.sendMessage("second");
    await ws.sendMessage("third");
    expect(session.sent).toEqual([]);
    const queued = ws.messages.filter((m) => m.status === "queued");
    expect(queued).toHaveLength(2);
    expect(queued[0].queuedFor).toBeTruthy();
    expect(agentMsgs()).toHaveLength(0);

    // The running turn ends: only the first queued message dispatches,
    // because dispatch marks the session busy again.
    session.isRunning = false;
    emit({ kind: "result", content: "" });
    await tick();
    expect(session.sent).toEqual(["second"]);
    expect(ws.messages.filter((m) => m.status === "queued")).toHaveLength(1);
    expect(ws.messages.find((m) => m.content === "second")!.status).toBe("done");

    // Second turn ends: the next one drains.
    session.isRunning = false;
    emit({ kind: "result", content: "" });
    await tick();
    expect(session.sent).toEqual(["second", "third"]);
    expect(ws.messages.filter((m) => m.status === "queued")).toHaveLength(0);
  });

  it("drains the queue after an aborted turn too", async () => {
    const { ws, session } = makeWorkspace();
    session.isRunning = true;
    await ws.sendMessage("after abort");
    session.isRunning = false;
    ws.abortAll();
    await new Promise((r) => setTimeout(r, 5));
    expect(session.sent).toEqual(["after abort"]);
  });

  it("drains the queue when the session goes idle without a terminal event", async () => {
    // A stopped codex turn: busy until its process exits, then only idle.
    const { ws, session } = makeWorkspace();
    session.isRunning = true;
    await ws.sendMessage("after stop");
    ws.abortAll();
    await tick();
    expect(session.sent).toEqual([]);
    session.isRunning = false;
    session.emit("runState", "idle");
    await tick();
    expect(session.sent).toEqual(["after stop"]);
  });

  it("dispose releases every session from the host", () => {
    const { ws, host, agentInfo } = makeWorkspace();
    ws.dispose();
    expect(host.destroyed).toEqual([agentInfo.id]);
    expect(ws.agents.size).toBe(0);
  });

  it("cancelQueued removes a pending message so it never runs", async () => {
    const { ws, emit, session } = makeWorkspace();
    session.isRunning = true;
    await ws.sendMessage("doomed");
    const queued = ws.messages.find((m) => m.status === "queued")!;
    expect(ws.cancelQueued(queued.id)).toBe(true);
    expect(ws.cancelQueued(queued.id)).toBe(false);
    expect(ws.messages.find((m) => m.id === queued.id)).toBeUndefined();

    session.isRunning = false;
    emit({ kind: "result", content: "" });
    await new Promise((r) => setTimeout(r, 5));
    expect(session.sent).toEqual([]);
  });

  it("preserves the built prompt for queued messages with quotes", async () => {
    const { ws, emit, session } = makeWorkspace();
    session.isRunning = true;
    await ws.sendMessage("follow-up", undefined, undefined, {
      messageId: "m0",
      agentId: null,
      content: "original text",
    });
    session.isRunning = false;
    emit({ kind: "result", content: "" });
    await new Promise((r) => setTimeout(r, 5));
    expect(session.sent).toHaveLength(1);
    expect(session.sent[0]).toContain("original text");
    expect(session.sent[0]).toContain("follow-up");
  });
});

describe("rate-limit retry mechanics", () => {
  const tick = () => new Promise((r) => setTimeout(r, 5));

  it("records the last prompt and retryLast re-dispatches it", async () => {
    const { ws, session } = makeWorkspace();
    await ws.sendMessage("do the thing");
    expect(session.sent).toEqual(["do the thing"]);

    session.isRunning = false;
    const agentId = ws.getState().agents[0].id;
    // Only a rate limit's pause ends in a retry.
    expect(ws.retryLast(agentId)).toBe(false);
    ws.pauseAgent(agentId, Date.now(), true);
    expect(ws.retryLast(agentId)).toBe(true);
    await tick();
    expect(session.sent).toEqual(["do the thing", "do the thing"]);
  });

  it("abort before retryLast ensures fresh dispatch after credential switch", async () => {
    const { ws, emit, session } = makeWorkspace();
    const agentId = ws.getState().agents[0].id;
    await ws.sendMessage("rate limited prompt");
    expect(session.sent).toEqual(["rate limited prompt"]);

    // Simulate the turn ending after a rate limit (error → result).
    emit({ kind: "error", content: "Usage limit reached" });
    session.isRunning = false;

    // The server's handleRateLimit would mark the retry, abort, then retry.
    ws.pauseAgent(agentId, Date.now() + 1000, true);
    session.abort();
    expect(ws.retryLast(agentId)).toBe(true);
    await tick();
    expect(session.sent).toEqual(["rate limited prompt", "rate limited prompt"]);
  });

  it("pauseAgent holds the queue until the deadline, retryLast clears it", async () => {
    const { ws, emit, session } = makeWorkspace();
    const agentId = ws.getState().agents[0].id;
    session.isRunning = true;
    await ws.sendMessage("queued work");

    ws.pauseAgent(agentId, Date.now() + 60_000, true);
    session.isRunning = false;
    emit({ kind: "result", content: "" });
    await tick();
    // Paused: the queued message must NOT dispatch.
    expect(session.sent).toEqual([]);

    // Recovery path: retryLast clears the pause; with no prompt of ours to
    // send again and a message waiting, that message resumes the agent: it
    // returns false and the caller falls back to dequeueNext.
    expect(ws.retryLast(agentId)).toBe(false);
    ws.dequeueNext(agentId);
    await tick();
    expect(session.sent).toEqual(["queued work"]);
  });
});

describe("silent-turn diagnostics", () => {
  it("renders a diagnostic instead of an empty bubble when a turn produces nothing", async () => {
    const { ws, emit, agentMsgs } = makeWorkspace();
    await ws.sendMessage("hello");
    // The turn dies without any event (network drop / CLI crash), then ends.
    emit({ kind: "result", content: "" });

    const msg = agentMsgs()[0];
    expect(msg.status).toBe("done");
    expect(msg.content).toContain("no output");
  });

  it("leaves real replies untouched", async () => {
    const { ws, emit, agentMsgs } = makeWorkspace();
    await ws.sendMessage("hello");
    emit({ kind: "text_delta", content: "real answer" });
    emit({ kind: "result", content: "" });
    expect(agentMsgs()[0].content).toBe("real answer");
  });

  it("keeps tool-only turns silent-but-visible (events present, no diagnostic)", async () => {
    const { ws, emit, agentMsgs } = makeWorkspace();
    await ws.sendMessage("hello");
    emit({ kind: "tool_use", content: "Bash ls", toolUseId: "t1" });
    emit({ kind: "result", content: "" });
    expect(agentMsgs()[0].content).toBe("");
    expect(agentMsgs()[0].events).toHaveLength(1);
  });
});

describe("banners, retries and activity", () => {
  it("keeps a single retry event per turn, updated in place", () => {
    const { ws, emit } = makeWorkspace();
    emit({ kind: "text_delta", content: "hi" });
    emit({ kind: "retry", level: "warning", content: "API retry 1/10" });
    emit({ kind: "retry", level: "warning", content: "API retry 2/10" });
    emit({ kind: "notice", level: "notice", content: "fyi" });
    const events = ws.messages.filter((m) => m.kind === "agent")[0].events!;
    expect(events.map((e) => [e.kind, e.content])).toEqual([
      ["retry", "API retry 2/10"],
      ["notice", "fyi"],
    ]);
    expect(events[0].contentOffset).toBe(2);
  });

  it("forwards session activity to the callback and exposes it on getInfo", () => {
    const host = new FakeHost();
    const registry = new HostRegistry();
    registry.register(host);
    const seen: Array<[string, string | null]> = [];
    const cb: WorkspaceCallbacks = {
      onNewMessage: () => {},
      onStreamEvent: () => {},
      onMessageDone: () => {},
      onAgentActivity: (_ws, agentId, activity) => seen.push([agentId, activity]),
    };
    const ws = new Workspace("ws-1", "test", "proj", "local", "/tmp", registry, cb);
    const agent = ws.addAgent("A", "claude-fable-5", "🤖", "#888", {});
    host.lastSession!.emit("activity", "compacting context");
    expect(seen).toEqual([[agent.id, "compacting context"]]);
    expect(ws.getInfo(false).agents[0].activity).toBe("compacting context");
    host.lastSession!.emit("activity", null);
    expect(ws.getInfo(false).agents[0].activity).toBeNull();
  });

  it("forwards unhandled SDK messages for logging", () => {
    const host = new FakeHost();
    const registry = new HostRegistry();
    registry.register(host);
    const seen: unknown[] = [];
    const cb: WorkspaceCallbacks = {
      onNewMessage: () => {},
      onStreamEvent: () => {},
      onMessageDone: () => {},
      onUnhandled: (_ws, _agent, msg) => seen.push(msg),
    };
    const ws = new Workspace("ws-1", "test", "proj", "local", "/tmp", registry, cb);
    ws.addAgent("A", "claude-fable-5", "🤖", "#888", {});
    host.lastSession!.emit("unhandled", { type: "mystery" });
    expect(seen).toEqual([{ type: "mystery" }]);
  });

  it("restores the pinned account of a persisted agent", () => {
    const { ws } = makeWorkspace();
    const state = ws.getState();
    state.agents[0].account = "work";
    const registry = new HostRegistry();
    registry.register(new FakeHost());
    const restored = Workspace.fromState(state, registry);
    expect(restored.getInfo(false).agents[0].account).toBe("work");
  });
});

describe("archiving", () => {
  it("tracks lastActivityAt from pushed messages and survives unloading", async () => {
    const { ws, emit } = makeWorkspace();
    const before = ws.lastActivityAt;
    await ws.sendMessage("hello");
    emit({ kind: "text_delta", content: "hi" });
    emit({ kind: "result", content: "" });
    expect(ws.lastActivityAt).toBeGreaterThanOrEqual(before);
    const stamp = ws.lastActivityAt;

    ws.unloadMessages();
    expect(ws.messages).toEqual([]);
    expect(ws.messagesLoaded).toBe(false);
    expect(ws.lastActivityAt).toBe(stamp);
    expect(ws.getInfo(false).lastMessageAt).toBe(stamp);
    // Persisting an unloaded workspace must not claim an empty history.
    expect(ws.getState().messages).toBeUndefined();
  });

  it("is idle only when no agent runs and nothing is queued", async () => {
    const { ws, emit, session } = makeWorkspace();
    expect(ws.isIdle).toBe(true);
    await ws.sendMessage("go");
    expect(ws.isIdle).toBe(false);
    await ws.sendMessage("and this");
    session.isRunning = false;
    emit({ kind: "result", content: "" });
    // The queued message is still pending until the next tick dispatches it.
    expect(ws.isIdle).toBe(false);
    await new Promise((r) => setTimeout(r, 0));
    expect(session.isRunning).toBe(true);
    session.isRunning = false;
    emit({ kind: "result", content: "" });
    await new Promise((r) => setTimeout(r, 0));
    expect(ws.isIdle).toBe(true);
  });

  it("round-trips archivedAt and lastActivityAt through state", () => {
    const { ws } = makeWorkspace();
    ws.createdAt = 100;
    ws.archivedAt = 123;
    ws.lastActivityAt = 456;
    const state = ws.getState();
    expect(state).toMatchObject({ archivedAt: 123, lastActivityAt: 456 });
    const registry = new HostRegistry();
    registry.register(new FakeHost());
    const restored = Workspace.fromState({ ...state, messages: undefined }, registry);
    expect(restored.isArchived).toBe(true);
    expect(restored.lastActivityAt).toBe(456);
    expect(restored.getInfo(false).archivedAt).toBe(123);
  });

  it("derives lastActivityAt from messages for states written before the field existed", () => {
    const { ws, emit } = makeWorkspace();
    emit({ kind: "text_delta", content: "x" });
    const state = ws.getState();
    delete state.lastActivityAt;
    const registry = new HostRegistry();
    registry.register(new FakeHost());
    const restored = Workspace.fromState(state, registry);
    expect(restored.lastActivityAt).toBe(state.messages![state.messages!.length - 1].timestamp);
  });
});

describe("error events", () => {
  it("get a contentOffset so the interleaved view can place them", () => {
    const { ws, emit } = makeWorkspace();
    emit({ kind: "text_delta", content: "partial" });
    emit({ kind: "error", content: "boom" });
    const m = ws.messages.filter((x) => x.kind === "agent")[0];
    expect(m.events![0]).toMatchObject({ kind: "error", contentOffset: m.content.length });
  });
});

describe("effort on the wire", () => {
  it("exposes the session's effort level and announces /effort changes", async () => {
    const host = new FakeHost();
    const registry = new HostRegistry();
    registry.register(host);
    const updates: Array<{ id: string; effort: string | null }> = [];
    const cb: WorkspaceCallbacks = {
      onNewMessage: () => {},
      onStreamEvent: () => {},
      onMessageDone: () => {},
      onAgentUpdated: (_ws, a) => updates.push({ id: a.id, effort: a.effort }),
    };
    const ws = new Workspace("ws-1", "test", "proj", "local", "/tmp", registry, cb);
    const agent = ws.addAgent("A", "claude-fable-5-1", "🤖", "#888", { effort: "high" });
    expect(ws.getInfo(false).agents[0]).toMatchObject({
      effort: "high",
      // What /effort takes, for the panel to offer.
      effortLevels: ["low", "medium", "high", "xhigh", "max"],
    });

    const session = host.lastSession! as FakeSession & { setEffort?: (l: string) => void };
    session.setEffort = (l: string) => {
      (session.getState().config as { effort?: string }).effort = l;
    };
    await ws.sendMessage("/effort max");
    expect(updates).toEqual([{ id: agent.id, effort: "max" }]);
    expect(ws.getInfo(false).agents[0].effort).toBe("max");
  });
});

describe("per-message effort and context", () => {
  it("stamps the effort on new agent messages and the context on completion", async () => {
    const host = new FakeHost();
    const registry = new HostRegistry();
    registry.register(host);
    const patches: unknown[] = [];
    const cb: WorkspaceCallbacks = {
      onNewMessage: () => {},
      onStreamEvent: () => {},
      onMessageDone: (_ws, _id, _status, _content, _events, patch) => patches.push(patch),
    };
    const ws = new Workspace("ws-1", "test", "proj", "local", "/tmp", registry, cb);
    ws.addAgent("A", "claude-fable-5-1", "🤖", "#888", { effort: "xhigh" });
    await ws.sendMessage("hi");
    const session = host.lastSession!;
    session.emit("event", { kind: "text_delta", content: "yo" });
    session.emit("event", {
      kind: "result",
      content: "",
      context: { tokens: 42000, window: 200000 },
    });
    const m = ws.messages.filter((x) => x.kind === "agent")[0];
    expect(m.effort).toBe("xhigh");
    expect(m.context).toEqual({ tokens: 42000, window: 200000 });
    // The agent carries it too, for panels that do not load the history.
    const [agentId] = ws.agents.keys();
    expect(ws.agentInfo(ws.agents.get(agentId)!).context).toEqual({
      tokens: 42000,
      window: 200000,
    });
    const restored = Workspace.fromState(ws.getState(), registry);
    expect(restored.getInfo(false).agents[0].context).toEqual({ tokens: 42000, window: 200000 });
    expect(patches).toEqual([{ context: { tokens: 42000, window: 200000 } }]);
  });

  it("updates agent and streaming message context live at every step", async () => {
    const host = new FakeHost();
    const registry = new HostRegistry();
    registry.register(host);
    const liveUpdates: Array<{
      agentId: string;
      context: { tokens: number; window: number };
      messageId?: string;
    }> = [];
    const created: Array<{ id: string; context?: { tokens: number; window: number } }> = [];
    const cb: WorkspaceCallbacks = {
      onNewMessage: (_ws, msg) => {
        if (msg.kind === "agent") created.push({ id: msg.id, context: msg.context });
      },
      onStreamEvent: () => {},
      onMessageDone: () => {},
      onAgentContext: (_ws, agentId, context, messageId) =>
        liveUpdates.push({ agentId, context, messageId }),
    };
    const ws = new Workspace("ws-1", "test", "proj", "local", "/tmp", registry, cb);
    const agent = ws.addAgent("A", "claude-opus-5-5", "🤖", "#888", {});
    await ws.sendMessage("go");
    const session = host.lastSession!;
    const msgId = created[0].id;

    // Call 1 updates the streaming message and agent immediately; duplicates are ignored.
    session.emit("context", { tokens: 20_000, window: 1_000_000 });
    session.emit("context", { tokens: 20_000, window: 1_000_000 });
    session.emit("event", { kind: "text_delta", content: "step 1" });
    // Call 2 grows context mid-turn.
    session.emit("context", { tokens: 35_000, window: 1_000_000 });
    expect(liveUpdates).toEqual([
      { agentId: agent.id, context: { tokens: 20_000, window: 1_000_000 }, messageId: msgId },
      { agentId: agent.id, context: { tokens: 35_000, window: 1_000_000 }, messageId: msgId },
    ]);
    const streaming = ws.messages.find((m) => m.id === msgId)!;
    expect(streaming.context).toEqual({ tokens: 35_000, window: 1_000_000 });
    expect(ws.agentInfo(ws.agents.get(agent.id)!).context).toEqual({
      tokens: 35_000,
      window: 1_000_000,
    });

    // An interrupted turn keeps the last live context figure.
    session.emit("event", { kind: "result", content: "", interrupted: true });
    expect(streaming.context).toEqual({ tokens: 35_000, window: 1_000_000 });

    // A CLI-initiated turn whose first context arrives before any chunk stashes
    // it and stamps the new message once it opens.
    session.isRunning = true;
    session.emit("context", { tokens: 40_000, window: 1_000_000 });
    expect(liveUpdates.at(-1)).toEqual({
      agentId: agent.id,
      context: { tokens: 40_000, window: 1_000_000 },
      messageId: undefined,
    });
    session.emit("event", { kind: "text_delta", content: "wake reply" });
    expect(created).toHaveLength(2);
    expect(created[1].context).toEqual({ tokens: 40_000, window: 1_000_000 });
  });
});

describe("agent run state on the wire", () => {
  it("exposes the session state, falls back to busy, and blocks archiving while waiting", () => {
    const host = new FakeHost();
    const registry = new HostRegistry();
    registry.register(host);
    const seen: string[] = [];
    const cb: WorkspaceCallbacks = {
      onNewMessage: () => {},
      onStreamEvent: () => {},
      onMessageDone: () => {},
      onAgentState: (_ws, _id, state) => seen.push(state),
    };
    const ws = new Workspace("ws-1", "test", "proj", "local", "/tmp", registry, cb);
    ws.addAgent("A", "claude-fable-5-1", "🤖", "#888", {});
    expect(ws.getInfo(false).agents[0].state).toBe("idle");
    host.lastSession!.isRunning = true;
    expect(ws.getInfo(false).agents[0].state).toBe("working");
    host.lastSession!.isRunning = false;

    host.lastSession!.emit("runState", "waiting");
    expect(seen).toEqual(["waiting"]);
    expect(ws.getInfo(false).agents[0].state).toBe("waiting");
    expect(ws.isIdle).toBe(false);
    host.lastSession!.emit("runState", "idle");
    expect(ws.isIdle).toBe(true);
  });
});

describe("fast mode and goal commands", () => {
  const lastReply = (ws: Workspace) => ws.messages.filter((m) => m.kind === "agent").at(-1)!;

  it("/fast toggles the session and marks the following turns", async () => {
    const { ws, session, emit, agentMsgs } = makeWorkspace("gpt-6-astra[1m]");
    await ws.sendMessage("/fast");
    expect(lastReply(ws).content).toContain("turned **on**");
    expect(session.getState().config.fast).toBe(true);
    expect(ws.agentInfo(ws.resolveAgent("A")!).fast).toBe(true);

    await ws.sendMessage("hello");
    emit({ kind: "text_delta", content: "hi" });
    expect(agentMsgs().at(-1)!.fast).toBe(true);

    await ws.sendMessage("/fast off");
    expect(lastReply(ws).content).toContain("turned **off**");
    expect(session.getState().config.fast).toBeUndefined();
    await ws.sendMessage("/fast off");
    expect(lastReply(ws).content).toContain("already **off**");
  });

  it("/fast is refused for models without fast mode", async () => {
    const { ws, session } = makeWorkspace("deepseek-v4-pro");
    await ws.sendMessage("/fast on");
    expect(lastReply(ws).content).toContain("does not support fast mode");
    expect(session.sent).toEqual([]);
  });

  it("/goal records the objective and asks the codex agent to create it", async () => {
    const { ws, session } = makeWorkspace("gpt-6-astra");
    await ws.sendMessage("/goal");
    expect(lastReply(ws).content).toContain("no active goal");

    await ws.sendMessage("/goal make the tests green");
    expect(session.sent).toHaveLength(1);
    expect(session.sent[0]).toContain("create_goal");
    expect(session.sent[0]).toContain("make the tests green");
    expect(session.getState().config.goal).toBe("make the tests green");
    expect(ws.agentInfo(ws.resolveAgent("A")!).goal).toBe("make the tests green");
    // The visible user message keeps what was typed, not the rewritten prompt.
    expect(ws.messages.filter((m) => m.kind === "user").at(-1)!.content).toBe(
      "/goal make the tests green",
    );

    session.isRunning = false;
    await ws.sendMessage("/goal show");
    expect(lastReply(ws).content).toContain("make the tests green");

    await ws.sendMessage("/goal clear");
    expect(session.sent).toHaveLength(2);
    expect(session.sent[1]).toContain("update_goal");
    expect(session.getState().config.goal).toBeUndefined();
  });

  it("/goal is a codex feature", async () => {
    const { ws, session } = makeWorkspace();
    await ws.sendMessage("/goal anything");
    expect(lastReply(ws).content).toContain("Codex feature");
    expect(session.sent).toEqual([]);
  });

  it("/goal goes to an agy agent as typed: agy keeps goals itself", async () => {
    const { ws, session } = makeWorkspace("agy/gemini-4-carbon");
    await ws.sendMessage("/goal make the tests green");
    expect(session.sent).toEqual(["/goal make the tests green"]);
  });
});

describe("events between turns and late results", () => {
  it("turns a banner that arrives while idle into a system line, not a streaming bubble", () => {
    const { ws, emit, session } = makeWorkspace();
    session.isRunning = false;
    emit({ kind: "notice", level: "notice", content: "Session compacted" });
    const last = ws.messages[ws.messages.length - 1];
    expect(last.kind).toBe("system");
    expect(last.status).toBe("done");
    expect(last.content).toContain("Session compacted");
    expect(ws.messages.some((m) => m.status === "streaming")).toBe(false);
  });

  it("drops a card update whose card is in no loaded message while nothing runs", () => {
    const { ws, emit, session } = makeWorkspace();
    session.isRunning = false;
    emit({
      kind: "subagent_done",
      content: "",
      subagent: { taskId: "gone", description: "", status: "stopped" },
    });
    expect(ws.messages.some((m) => m.kind === "agent")).toBe(false);
  });

  it("gives a card that starts while nothing runs a finished reply its updates still reach", () => {
    const { ws, emit, session, agentMsgs, log } = makeWorkspace();
    session.isRunning = false;
    log.length = 0;
    emit(subagentStart("bg-1"));
    expect(agentMsgs()).toHaveLength(1);
    const reply = agentMsgs()[0];
    expect(reply.status).toBe("done");
    expect(log).toEqual([
      `new ${reply.id} streaming`,
      `event ${reply.id} subagent_start`,
      `done ${reply.id} done`,
    ]);
    expect(ws.isIdle).toBe(true);
    emit({
      kind: "subagent_done",
      content: "",
      subagent: { taskId: "bg-1", description: "", status: "completed", summary: "ok" },
    });
    expect(agentMsgs()).toHaveLength(1);
    expect(reply.events![0].subagent).toMatchObject({ status: "completed", summary: "ok" });
  });

  it("does not count a card that starts while nothing runs as a reply to the last message", () => {
    const { ws, emit, session, agentMsgs } = makeWorkspace();
    ws.deliver("do it", { workspaceId: "ws-lead", name: "lead", role: "lead" }, "do it");
    emit({ kind: "text_delta", content: "ok" });
    emit({ kind: "result", content: "" });
    session.isRunning = false;
    emit(subagentStart("bg-1"));
    expect(agentMsgs()).toHaveLength(2);
    expect(ws.lastDelivered()[0].replies.map((m) => m.content)).toEqual(["ok"]);
  });

  it("drops a tool result whose call is in no loaded message while nothing runs", () => {
    const { ws, emit, session } = makeWorkspace();
    session.isRunning = false;
    emit({ kind: "tool_result", content: "late", toolUseId: "unknown" });
    expect(ws.messages.some((m) => m.kind === "agent")).toBe(false);
  });

  it("finishes a reply still streaming before a new prompt takes its place", async () => {
    const { ws, emit, session, agentMsgs, done, log } = makeWorkspace();
    session.isRunning = false;
    emit({ kind: "text_delta", content: "stray" });
    const stray = agentMsgs()[0];
    expect(stray.status).toBe("streaming");
    await ws.sendMessage("next");
    expect(stray.status).toBe("done");
    expect(done).toContainEqual({ msgId: stray.id, status: "done" });
    const next = agentMsgs()[1];
    expect(log.indexOf(`done ${stray.id} done`)).toBeLessThan(
      log.indexOf(`new ${next.id} streaming`),
    );
    expect(agentMsgs().filter((m) => m.status === "streaming")).toHaveLength(1);
  });

  it("a stop finishes every reply of the agent still streaming, so it can be archived", async () => {
    const { ws, session, agentInfo, done } = makeWorkspace();
    ws.setMessages([
      {
        id: "stale",
        kind: "agent",
        agentId: agentInfo.id,
        content: "card only",
        timestamp: 1,
        status: "streaming",
        events: [],
      },
    ]);
    await ws.sendMessage("go");
    ws.abortAgent(agentInfo.id);
    session.isRunning = false;
    expect(ws.messages.find((m) => m.id === "stale")).toMatchObject({
      status: "done",
      content: "card only",
    });
    expect(done).toContainEqual({ msgId: "stale", status: "done" });
    expect(ws.messages.some((m) => m.status === "streaming")).toBe(false);
    expect(ws.isIdle).toBe(true);
  });

  it("the Stop button finishes a reply left streaming even with no turn to interrupt", async () => {
    const { ws, session, agentInfo } = makeWorkspace();
    const interrupt = vi.fn(() => Promise.resolve(true));
    Object.assign(session, { interrupt, interruptPending: false });
    ws.setMessages([
      {
        id: "stale",
        kind: "agent",
        agentId: agentInfo.id,
        content: "card only",
        timestamp: 1,
        status: "streaming",
        events: [],
      },
    ]);
    await ws.interruptAgent(agentInfo.id);
    expect(interrupt).not.toHaveBeenCalled();
    expect(ws.messages[0].status).toBe("done");
    expect(ws.isIdle).toBe(true);

    await ws.sendMessage("go");
    const live = ws.messages.find((m) => m.kind === "agent" && m.id !== "stale")!;
    await ws.interruptAgent(agentInfo.id);
    expect(interrupt).toHaveBeenCalled();
    // The running turn ends with its result, not here.
    expect(live.status).toBe("streaming");
  });

  it("a Stop that finishes a stray reply tells clients the agent is idle", async () => {
    const { ws, emit, session, agentInfo, agentMsgs, log } = makeWorkspace();
    Object.assign(session, { interrupt: () => Promise.resolve(true), interruptPending: false });
    session.isRunning = false;
    emit({ kind: "tool_use", content: "**Read** `/a`", toolUseId: "t1" });
    expect(log.at(-1)).toBe(`event ${agentMsgs()[0].id} tool_use`);
    log.length = 0;
    await ws.interruptAgent(agentInfo.id);
    expect(log).toEqual([`done ${agentMsgs()[0].id} done`, "idle"]);
  });

  it("finishes every reply left streaming when the context is cleared", () => {
    const { ws, emit, session, agentInfo, agentMsgs, done } = makeWorkspace();
    ws.setMessages([
      {
        id: "stale",
        kind: "agent",
        agentId: agentInfo.id,
        content: "",
        timestamp: 1,
        status: "streaming",
        events: [],
      },
    ]);
    session.isRunning = false;
    emit({ kind: "text_delta", content: "stray" });
    expect(ws.clearContext(agentInfo.id)).toBe(true);
    expect(agentMsgs().map((m) => m.status)).toEqual(["done", "done"]);
    expect(done).toContainEqual({ msgId: agentMsgs()[1].id, status: "done" });
    expect(ws.isIdle).toBe(true);
  });

  it("attaches a late tool result to the call that made it", async () => {
    const { ws, emit, session, agentMsgs, done } = makeWorkspace();
    await ws.sendMessage("run it");
    emit({ kind: "tool_use", content: "**Bash** sleep", toolUseId: "t1", toolName: "Bash" });
    emit({ kind: "result", content: "" });
    session.isRunning = false;
    const first = agentMsgs()[0];
    expect(first.status).toBe("done");
    emit({ kind: "tool_result", content: "finished", toolUseId: "t1", durationMs: 9000 });
    expect(agentMsgs()).toHaveLength(1);
    expect(first.events![0].toolResult).toBe("finished");
    expect(first.events![0].durationMs).toBe(9000);
    // The owner is re-announced so open clients pick up the result.
    expect(done.filter((d) => d.msgId === first.id).length).toBeGreaterThanOrEqual(2);
  });

  it("drops the retry banner once the turn finishes and keeps errors out of the text", async () => {
    const { ws, emit, agentMsgs } = makeWorkspace();
    await ws.sendMessage("go");
    emit({ kind: "retry", content: "API retry 1/10 in 1s" });
    emit({ kind: "text_delta", content: "answer" });
    emit({ kind: "result", content: "" });
    expect(agentMsgs()[0].events!.some((e) => e.kind === "retry")).toBe(false);
    await ws.sendMessage("again");
    emit({ kind: "text_delta", content: "partial" });
    emit({ kind: "error", content: "boom" });
    const failed = agentMsgs()[1];
    expect(failed.status).toBe("error");
    expect(failed.content).toBe("partial");
    expect(failed.events!.at(-1)).toMatchObject({ kind: "error", content: "boom" });
  });

  it("applies a grandchild's events inside the nested card and drops ownerless carriers", async () => {
    const { ws, emit, agentMsgs } = makeWorkspace();
    await ws.sendMessage("go");
    emit(subagentStart("outer"));
    emit({
      kind: "subagent_progress",
      content: "",
      subagent: {
        taskId: "outer",
        description: "",
        _innerEvent: subagentStart("inner") as StreamEvent,
      },
    });
    emit({
      kind: "subagent_progress",
      content: "",
      subagent: {
        taskId: "outer",
        description: "",
        _innerEvent: {
          kind: "subagent_progress",
          content: "",
          subagent: {
            taskId: "inner",
            description: "",
            _innerEvent: { kind: "tool_use", content: "**Read** `/a`", toolUseId: "r1" },
          },
        },
      },
    });
    // A carrier for a task nobody started: dropped, no phantom card.
    emit({
      kind: "subagent_progress",
      content: "",
      subagent: {
        taskId: "ghost",
        description: "",
        _innerEvent: { kind: "thinking", content: "…" },
      },
    });
    const events = agentMsgs()[0].events!;
    expect(events.map((e) => e.kind)).toEqual(["subagent_start"]);
    const inner = events[0].subagent!.events!;
    expect(inner.map((e) => e.kind)).toEqual(["subagent_start"]);
    expect(inner[0].subagent!.events!.map((e) => e.kind)).toEqual(["tool_use"]);
  });
});

describe("messages delivered from a project", () => {
  const lead = { workspaceId: "ws-lead", name: "lead", role: "lead" as const };

  it("shows the text with its sender and sends the model the prompt", () => {
    const { ws, session } = makeWorkspace();
    expect(ws.deliver("fix the parser", lead, "[From the lead]\n\nfix the parser")).toBe("sent");
    expect(session.sent).toEqual(["[From the lead]\n\nfix the parser"]);
    const msg = ws.messages.find((m) => m.kind === "user")!;
    expect(msg).toMatchObject({ content: "fix the parser", from: lead, status: "done" });
  });

  it("queues behind a busy agent and dispatches the prompt", async () => {
    const { ws, session, emit } = makeWorkspace();
    session.isRunning = true;
    const worker = { workspaceId: "ws-w", name: "parser fix", role: "worker" as const };
    expect(ws.deliver("done: see branch fix/parser", worker, "[From parser fix]\n\ndone")).toBe(
      "queued",
    );
    expect(session.sent).toEqual([]);
    expect(ws.messages.find((m) => m.kind === "user")!.status).toBe("queued");
    session.isRunning = false;
    emit({ kind: "result", content: "" });
    await new Promise((r) => setTimeout(r, 0));
    expect(session.sent).toEqual(["[From parser fix]\n\ndone"]);
  });

  it("keeps the project link across a restart", () => {
    const { ws } = makeWorkspace();
    ws.projectLink = { projectId: "proj-1", role: "worker" };
    const registry = new HostRegistry();
    registry.register(new FakeHost());
    const restored = Workspace.fromState(ws.getState(), registry);
    expect(restored.getInfo(false).projectLink).toEqual({ projectId: "proj-1", role: "worker" });
  });
});

describe("interrupting a workspace", () => {
  it("falls back to a full stop for a backend without interrupts", async () => {
    const { ws } = makeWorkspace();
    await ws.sendMessage("long job");
    expect(ws.messages.find((m) => m.kind === "agent")!.status).toBe("streaming");
    await ws.interruptAll();
    const reply = ws.messages.find((m) => m.kind === "agent")!;
    expect(reply).toMatchObject({ status: "done", content: "*\\[interrupted\\]*" });
  });

  it("takes the process down on a second Stop the backend has not answered", async () => {
    const { ws, session, agentInfo } = makeWorkspace();
    let pending = false;
    const handle = session as FakeSession & {
      interrupt(): Promise<boolean>;
      interruptPending: boolean;
    };
    handle.interrupt = () => {
      pending = true;
      return new Promise<boolean>(() => {});
    };
    Object.defineProperty(handle, "interruptPending", { get: () => pending });
    const abort = vi.spyOn(session, "abort");
    await ws.sendMessage("stuck");
    void ws.interruptAgent(agentInfo.id);
    expect(abort).not.toHaveBeenCalled();
    await ws.interruptAgent(agentInfo.id);
    expect(abort).toHaveBeenCalled();
    expect(ws.messages.find((m) => m.kind === "agent")).toMatchObject({ status: "done" });
  });

  it("stops a turn whose process is still starting, which has nothing to interrupt yet", async () => {
    const { ws, session, agentInfo } = makeWorkspace();
    (session as FakeSession & { interrupt(): Promise<boolean> }).interrupt = () =>
      Promise.resolve(false);
    const abort = vi.spyOn(session, "abort");
    await ws.sendMessage("first after a restart");
    await ws.interruptAgent(agentInfo.id);
    expect(abort).toHaveBeenCalled();
  });

  it("forgets the context figure when the context is cleared", async () => {
    const { ws, emit, agentInfo, session } = makeWorkspace();
    await ws.sendMessage("hi");
    emit({ kind: "result", content: "", context: { tokens: 42000, window: 200000 } });
    session.isRunning = false;
    const entry = ws.agents.get(agentInfo.id)!;
    expect(ws.agentInfo(entry).context).toEqual({ tokens: 42000, window: 200000 });
    expect(ws.clearContext(agentInfo.id)).toBe(true);
    expect(ws.agentInfo(entry).context).toBeNull();
  });

  it("renders a turn the backend reports as interrupted like a stop", async () => {
    const { ws, emit } = makeWorkspace();
    await ws.sendMessage("go");
    emit({ kind: "text_delta", content: "halfway" });
    emit({ kind: "result", content: "", interrupted: true });
    expect(ws.messages.find((m) => m.kind === "agent")).toMatchObject({
      status: "done",
      content: "halfway\n\n*\\[interrupted\\]*",
    });
  });
});

describe("/model", () => {
  const reply = (ws: Workspace) => ws.messages.filter((m) => m.kind === "agent").at(-1)!.content;

  it("shows the model and the ones of its backend it can move to", async () => {
    const { ws } = makeWorkspace("claude-opus-5-5");
    await ws.sendMessage("/model");
    expect(reply(ws)).toContain("runs on **Claude Opus 5.5**");
    expect(reply(ws)).toContain("`claude-fable-5-2`");
    expect(reply(ws)).not.toContain("gpt-");
  });

  it("moves the conversation to another model, with effort and fast mode it takes", async () => {
    const envs: Array<[string, string | undefined]> = [];
    const { ws, session, agentInfo, emit } = makeWorkspace("claude-opus-5-5");
    (ws as unknown as { cb: WorkspaceCallbacks }).cb.sessionEnv = (model, account) => {
      envs.push([model, account]);
      return { PROVIDER: model };
    };
    session.getState().config.effort = "xhigh";
    session.getState().config.fast = true;
    await ws.sendMessage("/model claude-fable-5-2");
    expect(reply(ws)).toMatch(/moves from Claude Opus 5.5 to \*\*Claude Fable 5.2\*\*/);
    expect(ws.agents.get(agentInfo.id)!.info.model).toBe("claude-fable-5-2");
    expect(session.getState().config).toMatchObject({
      model: "claude-fable-5-2",
      effort: "xhigh",
      fast: true,
    });
    expect(envs).toEqual([["claude-fable-5-2", undefined]]);
    expect(session.providerEnv).toEqual({ PROVIDER: "claude-fable-5-2" });

    // Replies from here on say which model they ran on.
    await ws.sendMessage("go on");
    emit({ kind: "text_delta", content: "ok" });
    emit({ kind: "result", content: "" });
    expect(ws.messages.filter((m) => m.kind === "agent").at(-1)!.model).toBe("claude-fable-5-2");
  });

  it("drops effort and fast mode a model does not take", async () => {
    const { ws, session } = makeWorkspace("claude-opus-5-5");
    session.getState().config.effort = "xhigh";
    session.getState().config.fast = true;
    await ws.sendMessage("/model deepseek-v4-pro");
    expect(session.getState().config).toMatchObject({ model: "deepseek-v4-pro" });
    expect(session.getState().config.effort).toBeUndefined();
    expect(session.getState().config.fast).toBeUndefined();
    // Nor offered, nor taken by /effort: every path agrees.
    expect(ws.getInfo(false).agents[0].effortLevels).toEqual([]);
    await ws.sendMessage("/effort high");
    expect(session.getState().config.effort).toBeUndefined();
  });

  it("stays within its backend, and warns about a model the list does not know", async () => {
    const { ws, agentInfo } = makeWorkspace("claude-opus-5-5");
    await ws.sendMessage("/model gpt-6-astra");
    expect(reply(ws)).toContain("continues only on a Claude model");
    expect(ws.agents.get(agentInfo.id)!.info.model).toBe("claude-opus-5-5");
    await ws.sendMessage("/model claude-opus-6");
    expect(ws.agents.get(agentInfo.id)!.info.model).toBe("claude-opus-6");
    expect(reply(ws)).toContain("is not in the model list");
  });
});
