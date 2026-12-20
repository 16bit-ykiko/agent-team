import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  AGY_INSTRUCTIONS,
  AGY_MEDIA_WARN_BYTES,
  AGY_TIMINGS,
  AgySession,
} from "../../src/session/agy";
import { createLogTailer, parseAgyRetryLog } from "../../src/session/acp";
import { extractWebSearchSummary, readWebSearchSummary } from "../../src/session/agy-store";
import { endedText, logTail } from "../../src/session/agy-tasks";
import { PanelMcpSocket } from "../../src/session/panel-mcp";
import { HostRegistry, LocalHost } from "../../src/session/host";
import { closeHistory, loadAll, saveIndex, saveWorkspace } from "../../src/workspace/state";
import { Workspace } from "../../src/workspace/workspace";
import type { RpcMessage, Transport } from "../../src/session/codex-rpc";
import type { StreamEvent } from "../../src/session/claude";

type Params = Record<string, unknown>;
type Update = Record<string, unknown>;

// An in-memory `agy acp`: answers the session's requests from per-method
// handlers (a throw is a JSON-RPC error), keeps the conversations a load
// replays, and lets a test stream updates into a running prompt. The
// recorded behaviour lives in tests/snap/agy; these are the cases no
// recording shows, or only with real time.
class FakeAgy {
  written: RpcMessage[] = [];
  connections = 0;
  stored: Update[] = [];
  private listeners: Array<(m: RpcMessage) => void> = [];
  private closers: Array<(r: string) => void> = [];
  private prompt: ((r: unknown) => void) | null = null;
  handlers: Record<string, (p: Params) => unknown> = {
    initialize: () => ({ protocolVersion: 1 }),
    "session/new": () => {
      this.update({
        sessionUpdate: "available_commands_update",
        availableCommands: [{ name: "goal" }, { name: "teamwork" }],
      });
      return { sessionId: "s1", configOptions: options("gemini-4-carbon", "medium") };
    },
    "session/resume": () => ({ configOptions: options("gemini-4-carbon", "medium") }),
    "session/set_config_option": (p) =>
      p.configId === "model"
        ? { configOptions: options(p.value as string, "medium") }
        : { configOptions: options("gemini-3.8-flash", p.value as string) },
    "session/load": (p) => {
      const id = p.sessionId as string;
      for (const u of id === "s1" ? this.stored : (this.children.get(id) ?? [])) this.update(u, id);
      return {};
    },
    // agy (1.5.15+) ends the prompt it still holds when the next comes.
    "session/prompt": () => {
      this.prompt?.({ stopReason: "end_turn", usage: { inputTokens: 7 } });
      return new Promise((r) => (this.prompt = r));
    },
  };

  transport(pid?: number): Transport {
    this.connections++;
    const listeners: Array<(m: RpcMessage) => void> = [];
    const closers: Array<(r: string) => void> = [];
    this.listeners = listeners;
    this.closers = closers;
    return {
      write: (m) => {
        this.written.push(m);
        if (m.method && m.id != null) void this.answer(m, listeners);
      },
      onMessage: (cb) => listeners.push(cb),
      onClose: (cb) => closers.push(cb),
      close: () => setTimeout(() => closers.splice(0).forEach((cb) => cb("agy acp exited")), 1),
      pid,
    };
  }

  private async answer(m: RpcMessage, listeners: Array<(m: RpcMessage) => void>): Promise<void> {
    const handler = this.handlers[m.method!];
    let reply: RpcMessage;
    try {
      reply = { id: m.id, result: handler ? await handler((m.params ?? {}) as Params) : {} };
    } catch (e) {
      const code = (e as { code?: number }).code ?? -32603;
      reply = { id: m.id, error: { code, message: (e as Error).message } };
    }
    for (const cb of listeners) cb(reply);
  }

  // A subagent's conversation, by its id.
  children = new Map<string, Update[]>();

  update(update: Update, sessionId = "s1"): void {
    for (const cb of this.listeners)
      cb({ method: "session/update", params: { sessionId, update } });
  }

  // Streams updates into the running prompt, then ends it.
  turn(
    updates: Update[],
    stopReason = "end_turn",
    usage: Record<string, number> = { inputTokens: 100, outputTokens: 5 },
  ): void {
    for (const u of updates) this.update(u);
    this.end(stopReason, usage);
  }

  // Ends the running prompt with no more updates.
  end(stopReason = "end_turn", usage: Record<string, number> = { inputTokens: 100 }): void {
    this.prompt?.({ stopReason, usage });
    this.prompt = null;
  }

  // Answers the running prompt with a JSON-RPC error.
  fail(message: string): void {
    this.prompt?.(Promise.reject(new Error(message)));
    this.prompt = null;
  }

  get prompting(): boolean {
    return this.prompt !== null;
  }

  exit(): void {
    this.closers.splice(0).forEach((cb) => cb("agy acp exited (1)"));
  }

  sent(method: string): Params[] {
    return this.written.filter((m) => m.method === method).map((m) => (m.params ?? {}) as Params);
  }
}

function options(model: string, effort: string) {
  return [
    { id: "model", currentValue: model },
    { id: "thought_level", currentValue: effort },
  ];
}

const user = (text: string) => ({
  sessionUpdate: "user_message_chunk",
  content: { type: "text", text },
});
const agent = (text: string) => ({
  sessionUpdate: "agent_message_chunk",
  content: { type: "text", text },
});
const command = (id: string, line: string, status: string, output?: string) => ({
  sessionUpdate: "tool_call",
  toolCallId: id,
  name: "run_command",
  kind: "execute",
  title: line,
  status,
  args: { CommandLine: line },
  ...(output && {
    rawOutput: { output, exit_code: 0 },
    content: [{ type: "content", content: { type: "text", text: output } }],
  }),
});
const used = (n: number) => ({ sessionUpdate: "usage_update", used: n, size: 1000 });

async function flush(): Promise<void> {
  for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r));
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (cond: () => boolean, ms = 5_000) => {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await sleep(10);
  }
};

let fake: FakeAgy;
beforeEach(() => {
  fake = new FakeAgy();
  AgySession.hooks = {
    transport: () => fake.transport(),
    mcpServer: () => ({ name: "panel", command: "node", args: [], env: [] }),
    timers: false,
  };
});
afterEach(() => {
  AgySession.hooks = null;
});

function session(model = "agy/gemini-3.8-flash", effort: string | undefined = "low") {
  const s = new AgySession({ cwd: "/tmp", backend: "agy", model, effort });
  const events: StreamEvent[] = [];
  const states: string[] = [];
  s.on("event", (e: StreamEvent) => events.push(e));
  s.on("runState", (st: string) => states.push(st));
  return { s, events, states };
}

describe("AgySession", () => {
  it("starts agy's session, sets the model and thought level, and maps a turn", async () => {
    const { s, events } = session();
    void s.send("hi");
    await flush();
    expect(fake.sent("session/set_config_option").map((p) => [p.configId, p.value])).toEqual([
      ["model", "gemini-3.8-flash"],
      ["thought_level", "low"],
    ]);
    fake.turn([agent("hel"), agent("lo")]);
    await flush();
    expect(events.map((e) => e.kind)).toEqual(["text_delta", "text_delta", "result"]);
    expect(events.at(-1)).toMatchObject({ effort: "low" });
    expect(s.sessionId).toBe("s1");
    expect(s.usage.input_tokens).toBe(100);
    // The panel shows what agy streams: no load.
    expect(fake.sent("session/load")).toEqual([]);
  });

  it("gives every session the panel's tools and their instructions, its project's after", async () => {
    const { s } = session();
    s.setPanelTools({
      instructions: "Be brief.",
      tools: [{ name: "report", description: "", shape: {}, handler: () => Promise.resolve("") }],
    });
    void s.send("go");
    await flush();
    expect(fake.sent("session/new")[0]).toMatchObject({
      mcpServers: [{ name: "panel" }],
      _meta: { antigravity: { systemPrompt: { append: `${AGY_INSTRUCTIONS}\n\nBe brief.` } } },
    });
    expect(s.toolset.tools.map((t) => t.name)).toEqual([
      "run",
      "task_output",
      "task_stop",
      "report",
    ]);
    expect(AGY_INSTRUCTIONS).toContain("`run` tool, not run_command");
  });

  it("cancels the running prompt on Stop and closes its open calls", async () => {
    const { s, events } = session();
    void s.send("go");
    await flush();
    fake.update(command("c1", "sleep 30", "in_progress"));
    expect(await s.interrupt()).toBe(true);
    expect(fake.sent("session/cancel")).toEqual([{ sessionId: "s1" }]);
    fake.turn([], "cancelled");
    await flush();
    expect(events.filter((e) => e.kind === "tool_result")).toMatchObject([
      { toolUseId: "c1", content: "Interrupted", isError: true },
    ]);
    expect(events.at(-1)).toMatchObject({ kind: "result", interrupted: true });
    expect(s.runState).toBe("idle");
  });

  it("resumes the conversation in a new process, and loads it when agy cannot resume it", async () => {
    const restored = AgySession.fromState({
      sessionId: "s1",
      config: { cwd: "/tmp", backend: "agy", model: "agy/gemini-3.8-flash", effort: "low" },
      usage: {
        input_tokens: 0,
        output_tokens: 0,
        cache_read_tokens: 0,
        cache_creation_tokens: 0,
        turns: 0,
        duration_ms: 0,
      },
    });
    const events: StreamEvent[] = [];
    restored.on("event", (e: StreamEvent) => events.push(e));
    fake.handlers["session/resume"] = () => {
      throw new Error("Failed to read session s1; retry, or load it with session/load");
    };
    fake.stored = [user("earlier"), agent("reply")];
    void restored.send("again");
    await flush();
    expect(fake.sent("session/new")).toEqual([]);
    expect(fake.sent("session/load")).toHaveLength(1);
    expect(fake.sent("session/prompt")).toHaveLength(1);
    // The replay is the past, not this turn's.
    fake.turn([agent("ok")]);
    await flush();
    expect(events.map((e) => [e.kind, e.content])).toEqual([
      ["text_delta", "ok"],
      ["result", ""],
    ]);
  });

  it("warns when agy no longer has the conversation it loads", async () => {
    const restored = AgySession.fromState({
      sessionId: "s1",
      config: { cwd: "/tmp", backend: "agy", model: "agy/gemini-3.8-flash", effort: "low" },
      usage: {
        input_tokens: 0,
        output_tokens: 0,
        cache_read_tokens: 0,
        cache_creation_tokens: 0,
        turns: 0,
        duration_ms: 0,
      },
    });
    const events: StreamEvent[] = [];
    restored.on("event", (e: StreamEvent) => events.push(e));
    fake.handlers["session/resume"] = () => {
      throw new Error("Failed to read session s1; retry, or load it with session/load");
    };
    void restored.send("again");
    await flush();
    expect(events[0]).toMatchObject({ kind: "notice", level: "warning" });
  });

  it("fails the turn when agy exits mid-turn and starts it again on the next message", async () => {
    const { s, events } = session();
    void s.send("go");
    await flush();
    fake.update(command("c2", "make", "in_progress"));
    fake.exit();
    await flush();
    expect(events.map((e) => e.kind)).toEqual(["tool_use", "tool_result", "error"]);
    expect(events[1]).toMatchObject({ toolUseId: "c2", content: "(stopped)", isError: true });
    expect(events.at(-1)).toMatchObject({ content: "[agy error] agy acp exited (1)" });
    expect(s.isRunning).toBe(false);
    void s.send("again");
    await flush();
    expect(fake.connections).toBe(2);
    expect(fake.sent("session/resume")).toEqual([expect.objectContaining({ sessionId: "s1" })]);
  });

  it("puts the panel's MCP answer on the call, as agy's update carries none", async () => {
    const { s, events } = session();
    s.setPanelTools({
      instructions: "",
      tools: [{ name: "report", description: "", shape: {}, handler: () => Promise.resolve("") }],
    });
    void s.send("go");
    await flush();
    const call = {
      sessionUpdate: "tool_call",
      toolCallId: "m1",
      name: "mcp_panel_report",
      args: { text: "hi", toolSummary: "Report" },
      status: "in_progress",
    };
    fake.update(call);
    // The same tool answered for other arguments first (a call agy runs
    // alongside), then for this call's.
    s.noteToolAnswer("report", { text: "other" }, "Other.", false);
    s.noteToolAnswer("report", { text: "hi", toolSummary: "Report" }, "Reported.", false);
    fake.update({ ...call, sessionUpdate: "tool_call_update", status: "completed" });
    const use = events.find((e) => e.kind === "tool_use");
    expect(use?.toolName).toBe("mcp__panel__report");
    expect(use?.content).not.toContain("toolSummary");
    expect(events.find((e) => e.kind === "tool_result")).toMatchObject({
      toolUseId: "m1",
      content: "Reported.",
    });
  });

  it("drops a stopped process's open calls and panel answers: the next turn sends none to the background", async () => {
    const { s, events } = session();
    s.setPanelTools({
      instructions: "",
      tools: [{ name: "report", description: "", shape: {}, handler: () => Promise.resolve("") }],
    });
    void s.send("go");
    await flush();
    fake.update(command("c1", "sleep 30", "in_progress"));
    s.noteToolAnswer("report", {}, "Refused.", true);
    s.abort();
    await flush();
    void s.send("next");
    await flush();
    const call = {
      sessionUpdate: "tool_call",
      toolCallId: "m1",
      name: "mcp_panel_report",
      status: "in_progress",
    };
    fake.update(call);
    s.noteToolAnswer("report", {}, "Reported.", false);
    fake.update({ ...call, sessionUpdate: "tool_call_update", status: "completed" });
    fake.turn([agent("ok")]);
    await flush();
    expect(s.runState).toBe("idle");
    expect(s.backgroundTaskList).toEqual([]);
    expect(events.filter((e) => e.kind === "tool_result").map((e) => e.content)).toEqual([
      "(stopped)",
      "Reported.",
    ]);
  });

  it("keeps a session id only from the process it still talks to", async () => {
    const { s } = session();
    let answer: (v: unknown) => void = () => {};
    fake.handlers["session/new"] = () => new Promise((r) => (answer = r));
    void s.send("go");
    await flush();
    const first = answer;
    s.abort();
    fake.handlers["session/new"] = () => ({ sessionId: "s1", configOptions: [] });
    void s.send("again");
    await flush();
    first({ sessionId: "stale", configOptions: [] });
    await flush();
    expect(s.sessionId).toBe("s1");
  });

  it("shows the reply to a slash command", async () => {
    const { s, events } = session();
    void s.send("/goal finish it");
    await flush();
    fake.turn([agent("Goal set.")]);
    await flush();
    expect(events.map((e) => [e.kind, e.content])).toEqual([
      ["text_delta", "Goal set."],
      ["result", ""],
    ]);
  });

  it("stops a background command's card by ending the process group agy runs it in", async () => {
    // This process stands in for agy: each command is its child leading a
    // process group of its own, as `bash -c` or, for a lone command, what
    // bash execed in its place.
    AgySession.hooks = { ...AgySession.hooks, transport: () => fake.transport(process.pid) };
    const run = (line: string) => {
      const child = spawn("bash", ["-c", line], { detached: true, stdio: "ignore" });
      return {
        child,
        exited: new Promise<string | null>((r) => child.on("exit", (_c, sig) => r(sig))),
      };
    };
    const lone = run("sleep 31");
    await new Promise((r) => setTimeout(r, 50));
    const list = run("sleep 33 && echo late");
    const { s } = session();
    void s.send("go");
    await flush();
    fake.turn([
      command("c1", "sleep 31", "in_progress"),
      command("c2", "sleep 33 && echo late", "in_progress"),
      agent("started"),
    ]);
    await flush();
    try {
      await s.stopTask("c1");
      expect(await lone.exited).toBe("SIGTERM");
      expect(list.child.exitCode).toBeNull();
      await s.stopTask("c2");
      expect(await list.exited).toBe("SIGTERM");
      await expect(s.stopTask("nope")).rejects.toThrow("No such command");
    } finally {
      lone.child.kill();
      list.child.kill();
    }
  });

  it("counts a turn's input apart from its cached reads, as agy reports them", async () => {
    const { s } = session();
    void s.send("one");
    await flush();
    fake.turn([agent("ok")], "end_turn", {
      inputTokens: 2267,
      outputTokens: 3,
      cachedReadTokens: 8134,
      totalTokens: 10404,
    });
    await flush();
    expect(s.usage).toMatchObject({
      input_tokens: 2267,
      output_tokens: 3,
      cache_read_tokens: 8134,
    });
  });

  it("puts agy's last usage_update on a turn's result and emits each step live", async () => {
    const { s, events } = session();
    const live: Array<{ tokens: number; window: number }> = [];
    s.on("context", (c: { tokens: number; window: number }) => live.push(c));
    void s.send("one");
    await flush();
    fake.update({ sessionUpdate: "usage_update", used: 0, size: 1048576 });
    fake.update({ sessionUpdate: "usage_update", used: 9079, size: 1048576 });
    fake.update({ sessionUpdate: "usage_update", used: 9079, size: 1048576 });
    fake.update({ sessionUpdate: "usage_update", used: 11414, size: 1048576 });
    expect(live).toEqual([
      { tokens: 9079, window: 1048576 },
      { tokens: 11414, window: 1048576 },
    ]);
    fake.turn([agent("ok")]);
    await flush();
    expect(events.find((e) => e.kind === "result")?.context).toEqual({
      tokens: 11414,
      window: 1048576,
    });
    // The prompt's usage sums the turn's model calls: no context figure.
    expect(await s.getContextUsage()).toMatchObject({ totalTokens: 11414, maxTokens: 1048576 });
  });

  it("gives a main call the latest like answer, a subagent's card the one before", async () => {
    AgySession.hooks = { ...AgySession.hooks, findSubagent: () => "child1" };
    const { s, events } = session();
    void s.send("go");
    await flush();
    fake.update({
      sessionUpdate: "tool_call",
      toolCallId: "sa1",
      name: "invoke_subagent",
      args: { Prompt: "p", Role: "R", TypeName: "self" },
      status: "completed",
    });
    fake.update(used(10));
    s.checkHeld();
    await flush();
    // The subagent asks first; agy's own like call, in the prompt it holds, after.
    s.noteToolAnswer("task_output", { task_id: "t1" }, "S1", false);
    s.noteToolAnswer("task_output", { task_id: "t1" }, "M1", false);
    const call = {
      sessionUpdate: "tool_call",
      toolCallId: "m1",
      name: "mcp_panel_task_output",
      args: { task_id: "t1" },
      status: "in_progress",
    };
    fake.update(call);
    fake.update({ ...call, sessionUpdate: "tool_call_update", status: "completed" });
    // A message goes in meanwhile: the subagent's answer stays for its card.
    fake.children.set("child1", [
      { ...call, toolCallId: "c1", status: "completed" },
      {
        sessionUpdate: "tool_call",
        toolCallId: "r1",
        name: "send_message",
        args: { Message: "done", Recipient: "s1" },
        status: "completed",
      },
    ]);
    fake.end();
    await flush();
    void s.send("next");
    await flush();
    fake.end();
    await flush();
    expect(events.find((e) => e.kind === "tool_result" && e.toolUseId === "m1")?.content).toBe(
      "M1",
    );
    const inner = events
      .filter((e) => e.kind === "subagent_progress")
      .map((e) => e.subagent!._innerEvent!)
      .find((e) => e.kind === "tool_result" && e.toolUseId === "c1");
    expect(inner?.content).toBe("S1");
    s.abort();
  });

  describe("a subagent's card", () => {
    const invoke = (status: string) => ({
      sessionUpdate: "tool_call",
      toolCallId: "sa1",
      name: "invoke_subagent",
      args: { Prompt: "make it", Role: "Team Coordinator", TypeName: "teamwork" },
      status,
    });
    const report = {
      sessionUpdate: "tool_call",
      toolCallId: "r1",
      name: "send_message",
      args: { Message: "hi.txt is written.", Recipient: "s1" },
      status: "completed",
    };
    const done = (events: StreamEvent[]) => events.find((e) => e.kind === "subagent_done");
    const inner = (events: StreamEvent[]) =>
      events
        .filter((e) => e.kind === "subagent_progress")
        .map((e) => [e.subagent!._innerEvent!.kind, e.subagent!._innerEvent!.content]);

    // agy holds the prompt while its subagent runs; the panel's turn ended
    // on it (checkHeld, where the timers would).
    const started = async () => {
      AgySession.hooks = { ...AgySession.hooks, findSubagent: () => "child1" };
      const t = session();
      void t.s.send("/teamwork make it");
      await flush();
      fake.update(invoke("in_progress"));
      fake.update(invoke("completed"));
      fake.update(agent("Handed off."));
      fake.update(used(10));
      t.s.checkHeld();
      await flush();
      return t;
    };

    it("is filled from its conversation once agy answers the prompt it held, and done", async () => {
      const { s, events } = await started();
      expect(events.find((e) => e.kind === "subagent_start")).toMatchObject({
        toolUseId: "sa1",
        subagent: { taskId: "sa1", agentType: "teamwork", description: "Team Coordinator" },
      });
      expect(s.runState).toBe("waiting");
      expect(s.backgroundTaskList).toMatchObject([{ id: "sa1", type: "local_agent" }]);
      // Nothing loads while agy holds the prompt: a load would cancel it.
      expect(fake.sent("session/load")).toEqual([]);
      fake.children.set("child1", [
        agent("Starting."),
        command("w1", "echo hi > hi.txt", "completed", "Command output:\n"),
        report,
        agent("Reported."),
      ]);
      // agy wakes on the report, in the prompt it holds, and ends it.
      events.length = 0;
      fake.update(agent("It is written."));
      fake.update(used(20));
      fake.end();
      await flush();
      expect(events[0]).toMatchObject({ level: "wakeup", content: "A subagent reported back" });
      expect(fake.sent("session/load").map((p) => p.sessionId)).toEqual(["child1"]);
      expect(inner(events)).toEqual([
        ["text", "Starting."],
        ["tool_use", "**Bash**\n```bash\necho hi > hi.txt\n```"],
        ["tool_result", "(no output)"],
        ["tool_use", "**SendMessage**\n\n> hi.txt is written."],
        ["tool_result", "done"],
        ["text", "Reported."],
      ]);
      expect(done(events)?.subagent).toMatchObject({
        status: "completed",
        summary: "hi.txt is written.",
      });
      expect(s.runState).toBe("idle");
    });

    it("loads before the next prompt goes in", async () => {
      const { s } = await started();
      fake.end();
      await flush();
      void s.send("next");
      await flush();
      const methods = fake.written.map((m) => m.method).filter(Boolean);
      expect(methods.slice(-2)).toEqual(["session/load", "session/prompt"]);
    });

    it("gets none for a failed call, and ends as failed when its call fails", async () => {
      const { s, events } = session();
      void s.send("go");
      await flush();
      fake.turn([
        { ...invoke("failed"), toolCallId: "sa0" },
        invoke("in_progress"),
        invoke("failed"),
        agent("Both failed."),
      ]);
      await flush();
      const starts = events.filter((e) => e.kind === "subagent_start");
      expect(starts.map((e) => e.subagent?.taskId)).toEqual(["sa1"]);
      expect(done(events)?.subagent).toMatchObject({ taskId: "sa1", status: "failed" });
      expect(s.backgroundTaskList).toEqual([]);
    });

    it("stops following it on the card's Stop, as agy cannot stop it", async () => {
      const { s, events } = await started();
      await s.stopTask("sa1");
      expect(done(events)?.subagent?.status).toBe("stopped");
      expect(s.runState).toBe("idle");
      expect(s.backgroundTaskList).toEqual([]);
    });

    it("tracks a revived subagent on a new card when send_message wakes a finished child, showing only new work", async () => {
      const { s, events } = await started();
      const round1 = [
        agent("Starting."),
        command("w1", "echo hi > hi.txt", "completed", "Command output:\n"),
        report,
        agent("Reported."),
      ];
      fake.children.set("child1", round1);
      fake.update(agent("It is written."));
      fake.update(used(20));
      fake.end();
      await flush();

      events.length = 0;
      const sendMsg = (status: string) => ({
        sessionUpdate: "tool_call",
        toolCallId: "sm1",
        name: "send_message",
        args: { Message: "Now check angle.", Recipient: "child1" },
        status,
      });
      void s.send("adjust");
      await flush();
      fake.update(sendMsg("in_progress"));
      fake.update(sendMsg("completed"));
      fake.update(agent("Checking angle."));
      fake.update(used(30));
      s.checkHeld();
      await flush();

      expect(events.find((e) => e.kind === "subagent_start")).toMatchObject({
        toolUseId: "sm1",
        subagent: {
          taskId: "sm1",
          agentType: "teamwork",
          description: "Team Coordinator",
          prompt: "Now check angle.",
          taskType: "local_agent",
          status: "running",
        },
      });
      expect(s.runState).toBe("waiting");
      expect(s.backgroundTaskList).toMatchObject([
        { id: "sm1", type: "local_agent", description: "Team Coordinator" },
      ]);

      const report2 = {
        sessionUpdate: "tool_call",
        toolCallId: "r2",
        name: "send_message",
        args: { Message: "Angle updated.", Recipient: "s1" },
        status: "completed",
      };
      fake.children.set("child1", [
        ...round1,
        command("w2", "echo tilted", "completed", "Command output:\ntilted\n"),
        report2,
        agent("Done round 2."),
      ]);

      events.length = 0;
      fake.update(agent("All fixed."));
      fake.update(used(40));
      fake.end();
      await flush();

      expect(events[0]).toMatchObject({ level: "wakeup", content: "A subagent reported back" });
      expect(fake.sent("session/load").map((p) => p.sessionId)).toEqual(["child1", "child1"]);
      expect(inner(events)).toEqual([
        ["tool_use", "**Bash**\n```bash\necho tilted\n```"],
        ["tool_result", "tilted"],
        ["tool_use", "**SendMessage**\n\n> Angle updated."],
        ["tool_result", "done"],
        ["text", "Done round 2."],
      ]);
      expect(done(events)?.subagent).toMatchObject({
        taskId: "sm1",
        status: "completed",
        summary: "Angle updated.",
      });
      expect(s.runState).toBe("idle");
      expect(s.backgroundTaskList).toEqual([]);
    });

    it("does not duplicate a card for a still-running subagent, self-recipient, or failed send_message", async () => {
      const { s, events } = await started();
      events.length = 0;
      // Messaging the already-running subagent keeps its existing card without adding another.
      void s.send("steer");
      await flush();
      fake.update({
        sessionUpdate: "tool_call",
        toolCallId: "sm-dup",
        name: "send_message",
        args: { Message: "Extra detail", Recipient: "child1" },
        status: "completed",
      });
      fake.update({
        sessionUpdate: "tool_call",
        toolCallId: "sm-self",
        name: "send_message",
        args: { Message: "Loopback", Recipient: "s1" },
        status: "completed",
      });
      fake.update({
        sessionUpdate: "tool_call",
        toolCallId: "sm-fail0",
        name: "send_message",
        args: { Message: "Bad", Recipient: "child-missing" },
        status: "failed",
      });
      fake.update(agent("Noted."));
      fake.update(used(25));
      s.checkHeld();
      await flush();
      expect(events.filter((e) => e.kind === "subagent_start")).toEqual([]);
      expect(s.backgroundTaskList.map((t) => t.id)).toEqual(["sa1"]);

      // Finish sa1, then verify a send_message that fails on update closes its card as failed.
      fake.end();
      await flush();
      events.length = 0;
      void s.send("retry bad");
      await flush();
      fake.turn([
        {
          sessionUpdate: "tool_call",
          toolCallId: "sm-fail1",
          name: "send_message",
          args: { Message: "Hi", Recipient: "child-dead" },
          status: "in_progress",
        },
        {
          sessionUpdate: "tool_call_update",
          toolCallId: "sm-fail1",
          name: "send_message",
          status: "failed",
        },
        agent("Failed."),
      ]);
      await flush();
      expect(events.find((e) => e.kind === "subagent_start")?.subagent?.taskId).toBe("sm-fail1");
      expect(done(events)?.subagent).toMatchObject({ taskId: "sm-fail1", status: "failed" });
      expect(s.backgroundTaskList).toEqual([]);
    });

    it("tracks send_message to a prior subagent conversation not seen in this process", async () => {
      const { s, events } = session();
      void s.send("continue old child");
      await flush();
      fake.update({
        sessionUpdate: "tool_call",
        toolCallId: "sm-old",
        name: "send_message",
        args: { Message: "Resume audit", Recipient: "child-before-restart" },
        status: "completed",
      });
      fake.update(agent("Resumed."));
      fake.update(used(15));
      s.checkHeld();
      await flush();

      expect(events.find((e) => e.kind === "subagent_start")).toMatchObject({
        toolUseId: "sm-old",
        subagent: {
          taskId: "sm-old",
          description: "subagent",
          agentType: "subagent",
          prompt: "Resume audit",
          status: "running",
        },
      });
      expect(s.runState).toBe("waiting");
      fake.children.set("child-before-restart", [
        {
          sessionUpdate: "tool_call",
          toolCallId: "r-old",
          name: "send_message",
          args: { Message: "Audit passed.", Recipient: "s1" },
          status: "completed",
        },
      ]);
      events.length = 0;
      fake.update(agent("Passed."));
      fake.update(used(20));
      fake.end();
      await flush();
      expect(fake.sent("session/load").map((p) => p.sessionId)).toEqual(["child-before-restart"]);
      expect(done(events)?.subagent).toMatchObject({
        taskId: "sm-old",
        status: "completed",
        summary: "Audit passed.",
      });
      expect(s.runState).toBe("idle");
    });
  });

  it("shows agy's questions with their options, and sends the answer to a new agy process", async () => {
    const { s, events } = session();
    void s.send("go");
    await flush();
    const ask = {
      sessionUpdate: "tool_call",
      toolCallId: "q1",
      name: "ask_question",
      args: {
        questions: [
          {
            question: "1. Purpose?",
            options: ["(Recommended) Test", "Production"],
            is_multi_select: false,
          },
          { question: "2. Which?", options: ["A", "B"], is_multi_select: true },
        ],
      },
      status: "pending",
    };
    fake.turn([ask]);
    await flush();
    const use = events.find((e) => e.kind === "tool_use");
    expect(use?.toolName).toBe("AskQuestion");
    expect(use?.content).toBe(
      "**AskQuestion**\n\n**1. Purpose?**\n- (Recommended) Test\n- Production\n\n**2. Which?** *(any of)*\n- A\n- B",
    );
    expect(events.find((e) => e.kind === "tool_result")?.content).toBe("Answer in a message.");
    expect(s.runState).toBe("idle");
    // agy waits on it in this process, where a prompt would only get it back:
    // the answer goes to a new one, which resumes the conversation.
    void s.send("1, then 2");
    await flush();
    expect(fake.connections).toBe(2);
    expect(fake.sent("session/resume")).toHaveLength(1);
    expect(fake.sent("session/prompt").at(-1)).toMatchObject({
      prompt: [{ type: "text", text: "1, then 2" }],
    });
  });

  it("switches agy's model and thought level before the next prompt, and only then", async () => {
    const { s } = session();
    void s.send("one");
    await flush();
    fake.turn([agent("a")]);
    await flush();
    void s.send("two");
    await flush();
    fake.turn([agent("b")]);
    await flush();
    expect(fake.sent("session/set_config_option")).toHaveLength(2);
    s.setModel("agy/gemini-4-hydrogen", "xhigh");
    void s.send("three");
    await flush();
    expect(
      fake
        .sent("session/set_config_option")
        .slice(2)
        .map((p) => [p.configId, p.value]),
    ).toEqual([
      ["model", "gemini-4-hydrogen"],
      ["thought_level", "xhigh"],
    ]);
  });
});

describe("AgySession on real timers", () => {
  const saved = { ...AGY_TIMINGS };
  beforeEach(() => {
    Object.assign(AGY_TIMINGS, { heldMs: 100, quietMs: 200 });
    AgySession.hooks = {
      transport: () => fake.transport(),
      mcpServer: () => ({ name: "panel", command: "node", args: [], env: [] }),
    };
  });
  afterEach(() => {
    Object.assign(AGY_TIMINGS, saved);
  });

  describe("a prompt agy holds open for its own background command", () => {
    // agy's reply to a prompt that started a background command, the prompt
    // left open (agy/background).
    const started = async () => {
      const it = session();
      void it.s.send("go");
      await flush();
      fake.update(used(10));
      fake.update(command("c1", "sleep 5", "in_progress"));
      fake.update(agent("started"));
      fake.update(used(20));
      await until(() => it.events.some((e) => e.kind === "result"));
      return it;
    };

    it("ends the panel's turn once only that command is left, and shows its end as a wake-up", async () => {
      const { s, events } = await started();
      expect(fake.prompting).toBe(true);
      expect(s.runState).toBe("waiting");
      expect(events.find((e) => e.kind === "subagent_start")?.subagent?.status).toBe("running");
      events.length = 0;
      // The command ends and agy replies, live in the prompt it held.
      fake.update(command("c1", "sleep 5", "completed", "x"));
      fake.update(agent("It finished."));
      fake.update(used(30));
      fake.end("end_turn", { inputTokens: 40, outputTokens: 3 });
      await until(() => events.some((e) => e.kind === "result"));
      expect(events.map((e) => e.kind)).toEqual([
        "tool_result",
        "subagent_done",
        "notice",
        "text_delta",
        "result",
      ]);
      expect(events[2]).toMatchObject({ level: "wakeup", content: "`sleep 5` finished" });
      expect(s.usage.input_tokens).toBe(40);
      expect(s.runState).toBe("idle");
      // Never a load: it would cancel the prompt and the command.
      await sleep(300);
      expect(fake.sent("session/load")).toEqual([]);
      s.abort();
    });

    it("sends the next message with no load first, and counts the prompt agy ended for it", async () => {
      const { s, events } = await started();
      events.length = 0;
      void s.send("next");
      await until(() => fake.sent("session/prompt").length === 2);
      fake.update(agent("ok"));
      fake.update(used(25));
      await until(() => events.some((e) => e.kind === "result"));
      expect(events.filter((e) => e.kind === "notice")).toEqual([]);
      expect(events.find((e) => e.kind === "text_delta")?.content).toBe("ok");
      expect(s.usage.input_tokens).toBe(7);
      expect(fake.sent("session/load")).toEqual([]);
      s.abort();
    });

    it("keeps the turn while a foreground command runs, started after the model call ended", async () => {
      const { s, events } = session();
      void s.send("go");
      await flush();
      fake.update(used(10));
      fake.update(command("c1", "make", "in_progress"));
      await sleep(300);
      expect(events.some((e) => e.kind === "result")).toBe(false);
      expect(s.runState).toBe("working");
      s.abort();
    });

    it("ends the wake-up turn of the prompt agy holds when the next message stopped before its prompt", async () => {
      const { s, events } = await started();
      let release: (v: unknown) => void = () => {};
      fake.handlers["session/set_config_option"] = () => new Promise((r) => (release = r));
      s.setEffort("high");
      void s.send("next");
      await flush();
      expect(await s.interrupt()).toBe(true);
      release({ configOptions: options("gemini-3.8-flash", "high") });
      await until(() => !s.isRunning);
      events.length = 0;
      fake.update(command("c1", "sleep 5", "completed", "x"));
      fake.update(agent("It finished."));
      fake.update(used(30));
      fake.end();
      await until(() => events.some((e) => e.kind === "result"));
      expect(s.isRunning).toBe(false);
      expect(fake.sent("session/prompt")).toHaveLength(1);
      s.abort();
    });

    it("ends it too after the next message failed before its prompt", async () => {
      const { s, events } = await started();
      fake.handlers["session/set_config_option"] = () => {
        throw new Error("bad level");
      };
      s.setEffort("high");
      void s.send("next");
      await until(() => events.some((e) => e.kind === "error"));
      events.length = 0;
      fake.update(command("c1", "sleep 5", "completed", "x"));
      fake.update(agent("It finished."));
      fake.update(used(30));
      fake.end();
      await until(() => events.some((e) => e.kind === "result"));
      expect(s.isRunning).toBe(false);
      s.abort();
    });

    it("lets the next message's turn run on when agy answers the held prompt before it went in", async () => {
      const { s, events } = await started();
      let release: (v: unknown) => void = () => {};
      fake.handlers["session/set_config_option"] = () => new Promise((r) => (release = r));
      s.setEffort("high");
      void s.send("next");
      await flush();
      fake.end();
      await flush();
      expect(s.isRunning).toBe(true);
      events.length = 0;
      release({ configOptions: options("gemini-3.8-flash", "high") });
      await until(() => fake.sent("session/prompt").length === 2);
      fake.update(agent("ok"));
      fake.end();
      await until(() => events.some((e) => e.kind === "result"));
      expect(events.find((e) => e.kind === "text_delta")?.content).toBe("ok");
      s.abort();
    });

    it("settles when the prompt agy holds fails while the panel is idle", async () => {
      const { s } = await started();
      expect(s.runState).toBe("waiting");
      fake.fail("internal error");
      await flush();
      // A command's end later closes its card: no turn waits on an answer.
      fake.update(command("c1", "sleep 5", "completed", "x"));
      fake.update(agent("Done."));
      await sleep(400);
      expect(s.isRunning).toBe(false);
      expect(s.runState).toBe("idle");
      s.abort();
    });

    it("stops agy's wake-up turn with session/cancel, as any turn", async () => {
      const { s, events } = await started();
      events.length = 0;
      fake.update(command("c1", "sleep 5", "completed", "x"));
      fake.update(agent("Looking"));
      await until(() => s.isRunning);
      expect(await s.interrupt()).toBe(true);
      expect(fake.sent("session/cancel")).toHaveLength(1);
      fake.end("cancelled");
      await until(() => !s.isRunning);
      expect(events.at(-1)).toMatchObject({ kind: "result", interrupted: true });
      s.abort();
    });
  });

  it("ends the panel's turn on a prompt agy holds for its timer, sleeps, and shows the timer's wake-up", async () => {
    const { s, events, states } = session();
    const activity: Array<string | null> = [];
    s.on("activity", (a: string | null) => activity.push(a));
    void s.send("go");
    await flush();
    const timer = {
      sessionUpdate: "tool_call",
      toolCallId: "t1",
      name: "schedule",
      args: { DurationSeconds: 60, Prompt: "Check back" },
      status: "in_progress",
    };
    fake.update(used(10));
    fake.update(timer);
    fake.update(agent("Waiting."));
    fake.update(used(20));
    await until(() => events.some((e) => e.kind === "result"));
    expect(events.find((e) => e.kind === "tool_use")?.content).toBe(
      "**schedule** in 60 s: Check back",
    );
    expect(events.find((e) => e.kind === "tool_result")).toMatchObject({
      toolUseId: "t1",
      content: "Wakes agy in 60 s.",
    });
    expect(s.runState).toBe("sleeping");
    expect(activity.at(-1)).toMatch(/^sleeping until /);
    events.length = 0;
    // It fires: agy's wake-up model call follows in the prompt it holds.
    fake.update({ ...timer, sessionUpdate: "tool_call_update", status: "completed" });
    expect(s.isRunning).toBe(true);
    fake.update(agent("Checked."));
    fake.update(used(30));
    fake.end();
    await until(() => events.some((e) => e.kind === "result"));
    expect(events.map((e) => [e.kind, e.content])).toEqual([
      ["notice", "Timer `Check back` fired"],
      ["text_delta", "Checked."],
      ["result", ""],
    ]);
    expect(states.slice(-3)).toEqual(["sleeping", "working", "idle"]);
    expect(activity.at(-1)).toBeNull();
    expect(fake.sent("session/load")).toEqual([]);
    s.abort();
  });

  it("shows what agy streams outside any prompt live, as a wake-up turn ended once it is quiet", async () => {
    const { s, events } = session();
    void s.send("go");
    await flush();
    fake.turn([agent("one")]);
    await flush();
    events.length = 0;
    fake.update(agent("Woke up."));
    fake.update(used(9));
    expect(s.isRunning).toBe(true);
    await until(() => !s.isRunning);
    expect(events.map((e) => [e.kind, e.content])).toEqual([
      ["notice", "agy carried on by itself"],
      ["text_delta", "Woke up."],
      ["result", ""],
    ]);
    expect(s.runState).toBe("idle");
    s.abort();
  });
});

describe("the panel's tasks", () => {
  // agy's call of the panel's `run`, as it streams it, then what the
  // panel's MCP server does with it: the handler's answer, noted.
  const run = async (s: AgySession, id: string, args: Record<string, unknown>) => {
    fake.update({
      sessionUpdate: "tool_call",
      toolCallId: id,
      name: "mcp_panel_run",
      args: { ...args, toolSummary: "Run it" },
      status: "in_progress",
    });
    const tool = s.toolset.tools.find((t) => t.name === "run")!;
    const text = await tool.handler(args);
    s.noteToolAnswer("run", args, text, false);
    fake.update({
      sessionUpdate: "tool_call_update",
      toolCallId: id,
      name: "mcp_panel_run",
      args,
      status: "completed",
    });
    return text;
  };
  const tool = (s: AgySession, name: string) => s.toolset.tools.find((t) => t.name === name)!;
  const prompts = () =>
    fake.sent("session/prompt").map((p) => (p.prompt as Array<{ text: string }>)[0].text);
  const taskId = (text: string) => /as task (\S+),/.exec(text)![1];

  it("answers a command that ends within its wait with its output: no card", async () => {
    const { s, events } = session();
    void s.send("go");
    await flush();
    const text = await run(s, "r1", { command: "echo hi; echo oops >&2; exit 3", wait_seconds: 5 });
    expect(text).toMatch(/^The command exited with code 3 after \d+ s\./);
    expect(text).toContain("hi\noops");
    expect(events.find((e) => e.kind === "tool_use")).toMatchObject({
      toolName: "Bash",
      content: "**Bash**\n```bash\necho hi; echo oops >&2; exit 3\n```",
    });
    expect(events.find((e) => e.kind === "tool_result")?.content).toBe(text);
    expect(events.some((e) => e.kind === "subagent_start")).toBe(false);
    s.abort();
  });

  it("leaves one still running in the background with a card, and wakes agy with its end", async () => {
    const { s, events } = session();
    const due: boolean[] = [];
    s.on("wakeDue", () => due.push(s.wakeDue));
    void s.send("go");
    await flush();
    const text = await run(s, "r1", {
      command: "sleep 0.3; echo bg-finished",
      description: "A short wait",
      wait_seconds: 0,
    });
    const id = /as task (\S+),/.exec(text)![1];
    expect(text).toContain("do not poll it");
    const card = events.find((e) => e.kind === "subagent_start");
    expect(card).toMatchObject({
      toolUseId: "r1",
      subagent: { taskId: id, taskType: "local_bash", description: "A short wait" },
    });
    fake.turn([agent("started")]);
    await flush();
    expect(s.runState).toBe("waiting");
    expect(s.backgroundTaskList).toMatchObject([{ id, type: "local_bash" }]);
    await until(() => due.length > 0);
    expect(events.find((e) => e.kind === "subagent_done")?.subagent).toMatchObject({
      taskId: id,
      status: "completed",
      summary: "bg-finished",
    });
    expect(s.runState).toBe("idle");
    // As the workspace sends it once its queue is empty.
    const wake = s.takeWake()!;
    expect(wake.banner).toBe("`sleep 0.3; echo bg-finished` finished");
    expect(wake.prompt).toMatch(
      new RegExp(
        `^\\[agent-team panel\\] Background task ${id} \\(\`sleep 0.3; echo bg-finished\`\\) exited with code 0 after \\d+ s\\.\\nOutput .*\\nbg-finished$`,
      ),
    );
    expect(s.wakeDue).toBe(false);
    expect(s.takeWake()).toBeNull();
    s.abort();
  });

  it("takes a task's end that came during a turn along with the next message", async () => {
    const { s, events } = session();
    void s.send("go");
    await flush();
    const text = await run(s, "r1", { command: "exit 1", wait_seconds: 0 });
    const id = /as task (\S+),/.exec(text)![1];
    // It ends while the turn still runs: no wake-up now.
    await until(() => events.some((e) => e.kind === "subagent_done"));
    expect(s.wakeDue).toBe(false);
    expect(events.find((e) => e.kind === "subagent_done")?.subagent).toMatchObject({
      status: "failed",
      summary: "(exit code 1)",
    });
    fake.turn([agent("started")]);
    await flush();
    // The turn's end: the workspace takes the wake-up, unless a message
    // waits; that one takes the end along.
    expect(s.wakeDue).toBe(true);
    events.length = 0;
    void s.send("next");
    await flush();
    expect(prompts().at(-1)).toMatch(
      new RegExp(
        `^\\[agent-team panel\\] Background task ${id} \\(\`exit 1\`\\) exited with code 1 after \\d+ s\\.[\\s\\S]*\\n\\nnext$`,
      ),
    );
    expect(events[0]).toMatchObject({
      kind: "notice",
      level: "wakeup",
      content: "`exit 1` finished",
    });
    expect(s.wakeDue).toBe(false);
    s.abort();
  });

  it("stops a task on its card's Stop, and tells agy with the next message only", async () => {
    const { s, events } = session();
    const due: boolean[] = [];
    s.on("wakeDue", () => due.push(true));
    void s.send("go");
    await flush();
    const text = await run(s, "r1", { command: "sleep 30", wait_seconds: 0 });
    const id = /as task (\S+),/.exec(text)![1];
    fake.turn([agent("started")]);
    await flush();
    await s.stopTask(id);
    await until(() => events.some((e) => e.kind === "subagent_done"));
    expect(events.find((e) => e.kind === "subagent_done")?.subagent?.status).toBe("stopped");
    expect(due).toEqual([]);
    expect(s.wakeDue).toBe(false);
    expect(s.runState).toBe("idle");
    await expect(s.stopTask(id)).rejects.toThrow("No such command");
    void s.send("next");
    await flush();
    expect(prompts().at(-1)).toContain(`Background task ${id} (\`sleep 30\`) was stopped`);
    // No banner for a stop.
    expect(events.filter((e) => e.kind === "notice")).toEqual([]);
    s.abort();
  });

  it("shows a task's output so far, and its end to a task_output that comes first", async () => {
    const { s } = session();
    void s.send("go");
    await flush();
    const text = await run(s, "r1", { command: "echo early; sleep 0.3", wait_seconds: 0 });
    const id = /as task (\S+),/.exec(text)![1];
    await sleep(100);
    expect(await tool(s, "task_output").handler({ task_id: id })).toMatch(
      new RegExp(`^Task ${id} is still running[\\s\\S]*\\nearly$`),
    );
    await until(() => s.backgroundTaskList.length === 0);
    expect(await tool(s, "task_output").handler({ task_id: id })).toContain("exited with code 0");
    fake.turn([agent("done")]);
    await flush();
    // Told already: nothing goes with the next prompt.
    expect(s.wakeDue).toBe(false);
    await expect(tool(s, "task_output").handler({ task_id: "t9-x" })).rejects.toThrow("No task");
    expect(await tool(s, "task_stop").handler({ task_id: id })).toBe(
      `Task ${id} has already ended.`,
    );
    s.abort();
  });

  it("waits for the end of a subagent's command, listed meanwhile, as agy's stream shows no call to card", async () => {
    const { s, events } = session();
    void s.send("go");
    await flush();
    const answer = tool(s, "run").handler({ command: "sleep 3.5; echo sub", wait_seconds: 1 });
    await until(() => s.backgroundTaskList.length === 1, 4_000);
    expect(s.backgroundTaskList[0]).toMatchObject({
      type: "local_bash",
      description: "sleep 3.5; echo sub",
    });
    expect(await answer).toMatch(/^The command exited with code 0[\s\S]*\nsub$/);
    expect(s.backgroundTaskList).toEqual([]);
    expect(events.some((e) => e.kind === "subagent_start" || e.kind === "subagent_done")).toBe(
      false,
    );
    s.abort();
  }, 10_000);

  it("lets a subagent's command, waited on past its wait, go on through Stop of the main turn", async () => {
    const { s } = session();
    void s.send("go");
    await flush();
    let answered = false;
    const answer = tool(s, "run")
      .handler({ command: "sleep 3.5; echo sub", wait_seconds: 1 })
      .finally(() => (answered = true));
    await until(() => s.backgroundTaskList.length === 1, 4_000);
    await s.interrupt();
    await sleep(100);
    expect(answered).toBe(false);
    expect(await answer).toMatch(/^The command exited with code 0[\s\S]*\nsub$/);
    s.abort();
  }, 10_000);

  it("leaves a subagent's command with no wait in the background, for task_output, and its Stop ends it", async () => {
    const { s, events } = session();
    const due: boolean[] = [];
    s.on("wakeDue", () => due.push(true));
    void s.send("go");
    await flush();
    const text = await tool(s, "run").handler({ command: "sleep 30", wait_seconds: 0 });
    expect(text).toMatch(/^Running in the background as task (\S+), [\s\S]*ask task_output/);
    const id = /as task (\S+),/.exec(text)![1];
    expect(s.backgroundTaskList.map((t) => t.id)).toEqual([id]);
    expect(await tool(s, "task_output").handler({ task_id: id })).toMatch(/is still running/);
    fake.turn([agent("ok")]);
    await flush();
    expect(s.runState).toBe("waiting");
    await s.stopTask(id);
    await until(() => s.backgroundTaskList.length === 0);
    expect(s.runState).toBe("idle");
    expect(events.some((e) => e.kind === "subagent_start" || e.kind === "subagent_done")).toBe(
      false,
    );
    expect(due).toEqual([]);
    expect(s.wakeDue).toBe(false);
    s.abort();
  }, 10_000);

  it("ends a command its `run` waits on when the turn is stopped", async () => {
    const { s } = session();
    void s.send("go");
    await flush();
    fake.update({
      sessionUpdate: "tool_call",
      toolCallId: "r1",
      name: "mcp_panel_run",
      args: { command: "sleep 30" },
      status: "in_progress",
    });
    const answer = tool(s, "run").handler({ command: "sleep 30" });
    await sleep(100);
    await s.interrupt();
    expect(await answer).toMatch(/^The command was stopped after \d+ s\./);
    s.abort();
  });

  it("ends its tasks with the session, their cards at once", async () => {
    const { s, events } = session();
    void s.send("go");
    await flush();
    const text = await run(s, "r1", { command: "sleep 30", wait_seconds: 0 });
    const log = /its output in (\S+)\./.exec(text)![1];
    expect(fs.existsSync(log)).toBe(true);
    s.abort();
    // The workspace may drop the session's listeners right after.
    expect(events.find((e) => e.kind === "subagent_done")?.subagent?.status).toBe("stopped");
    expect(s.backgroundTaskList).toEqual([]);
    await sleep(200);
    expect(events.filter((e) => e.kind === "subagent_done")).toHaveLength(1);
  });

  it("kills what a stopped task started that ignores SIGTERM, once its shell is gone", async () => {
    const { s, events } = session();
    void s.send("go");
    await flush();
    const text = await run(s, "r1", {
      command: "( trap '' TERM; echo ready; exec sleep 30 ) & echo pid=$!; wait",
      wait_seconds: 0,
    });
    const id = taskId(text);
    const log = /its output in (\S+)\./.exec(text)![1];
    // Its trap is set.
    await until(() => /ready/.test(fs.readFileSync(log, "utf8")));
    const child = Number(/pid=(\d+)/.exec(fs.readFileSync(log, "utf8"))![1]);
    const alive = () => {
      try {
        process.kill(child, 0);
        return true;
      } catch {
        return false;
      }
    };
    await s.stopTask(id);
    await until(() => events.some((e) => e.kind === "subagent_done"));
    expect(alive()).toBe(true);
    await until(() => !alive(), 6_000);
    s.abort();
  }, 10_000);
  it("ends what a command left running in its group with the session", async () => {
    const { s } = session();
    void s.send("go");
    await flush();
    const text = await run(s, "r1", {
      command: "( exec sleep 60 ) & echo pid=$!",
      wait_seconds: 5,
    });
    const child = Number(/pid=(\d+)/.exec(text)![1]);
    const alive = () => {
      try {
        process.kill(child, 0);
        return true;
      } catch {
        return false;
      }
    };
    expect(alive()).toBe(true);
    s.abort();
    await until(() => !alive());
  });

  it("drops a task's end the abort came for while its wake-up prompt waited on agy", async () => {
    const { s } = session();
    void s.send("go");
    await flush();
    await run(s, "r1", { command: "sleep 0.1; echo a", wait_seconds: 0 });
    fake.turn([agent("started")]);
    await flush();
    fake.exit();
    await flush();
    await until(() => s.wakeDue);
    let init: (v: unknown) => void = () => {};
    const ok = fake.handlers.initialize;
    fake.handlers.initialize = () => new Promise((r) => (init = r));
    void s.send(s.takeWake()!.prompt);
    await flush();
    s.abort();
    init({ protocolVersion: 1 });
    await flush();
    fake.handlers.initialize = ok;
    void s.send("fresh");
    await until(() => prompts().length === 2);
    expect(prompts().at(-1)).toBe("fresh");
    s.abort();
  });

  it("keeps a task's end for the next prompt when the one carrying it failed", async () => {
    const { s, events } = session();
    void s.send("go");
    await flush();
    await run(s, "r1", { command: "exit 1", wait_seconds: 0 });
    await until(() => events.some((e) => e.kind === "subagent_done"));
    fake.turn([agent("started")]);
    await flush();
    const ok = fake.handlers["session/prompt"];
    fake.handlers["session/prompt"] = () => {
      throw new Error("RESOURCE_EXHAUSTED");
    };
    void s.send("next");
    await until(() => events.some((e) => e.kind === "error"));
    // Not to wake agy after the error.
    expect(s.wakeDue).toBe(false);
    fake.handlers["session/prompt"] = ok;
    void s.send("again");
    await until(() => prompts().length === 3);
    expect(prompts().at(-1)).toMatch(/^\[agent-team panel\] Background task [\s\S]*\n\nagain$/);
    s.abort();
  });

  it("keeps the ends a wake-up carried when its prompt failed, or agy exited on it", async () => {
    const { s, events } = session();
    void s.send("go");
    await flush();
    await run(s, "r1", { command: "echo a", wait_seconds: 0 });
    await until(() => events.some((e) => e.kind === "subagent_done"));
    fake.turn([agent("started")]);
    await flush();
    const ok = fake.handlers["session/prompt"];
    fake.handlers["session/prompt"] = () => {
      throw new Error("RESOURCE_EXHAUSTED");
    };
    void s.send(s.takeWake()!.prompt);
    await until(() => events.some((e) => e.kind === "error"));
    fake.handlers["session/prompt"] = () => new Promise(() => {});
    void s.send("again");
    await until(() => prompts().length === 3);
    expect(prompts().at(-1)).toMatch(/exited with code 0[\s\S]*\n\nagain$/);
    // agy exits on it before it streamed anything: the next takes them.
    fake.exit();
    await until(() => !s.isRunning);
    fake.handlers["session/prompt"] = ok;
    void s.send("third");
    await until(() => prompts().length === 4);
    expect(prompts().at(-1)).toMatch(/exited with code 0[\s\S]*\n\nthird$/);
    s.abort();
  });

  it("wakes no one with a task that ends after a Stop, before its turn ended", async () => {
    const { s, events } = session();
    void s.send("go");
    await flush();
    const id = taskId(await run(s, "r1", { command: "sleep 0.2", wait_seconds: 0 }));
    await s.interrupt();
    await until(() => events.some((e) => e.kind === "subagent_done" && e.subagent?.taskId === id));
    fake.end("cancelled");
    await until(() => !s.isRunning);
    expect(s.wakeDue).toBe(false);
    s.abort();
  });

  it("ends its commands' groups at once with the session, its logs too, and leaves an empty group alone", async () => {
    const { s } = session();
    void s.send("go");
    await flush();
    const quick = await run(s, "r0", { command: "echo pgid=$$", wait_seconds: 5 });
    const empty = Number(/pgid=(\d+)/.exec(quick)![1]);
    const text = await run(s, "r1", {
      command: "( trap '' TERM; echo ready; exec sleep 60 ) & echo pid=$!; wait",
      wait_seconds: 0,
    });
    const log = /its output in (\S+)\./.exec(text)![1];
    await until(() => /ready/.test(fs.readFileSync(log, "utf8")));
    const child = Number(/pid=(\d+)/.exec(fs.readFileSync(log, "utf8"))![1]);
    const kill = vi.spyOn(process, "kill");
    try {
      s.abort();
      expect(kill.mock.calls.some(([pid]) => pid === -empty)).toBe(false);
      expect(fs.existsSync(path.dirname(log))).toBe(false);
    } finally {
      kill.mockRestore();
    }
    await until(() => {
      try {
        process.kill(child, 0);
        return false;
      } catch {
        return true;
      }
    }, 1_000);
  });

  it("matches agy's call with a property the run tool lacks", async () => {
    const { s, events } = session();
    void s.send("go");
    await flush();
    const text = await run(s, "r1", { command: "sleep 30", wait_seconds: 0, timeout: 60 });
    expect(text).toMatch(/goes on in the background as task/);
    expect(events.find((e) => e.kind === "subagent_start")?.toolUseId).toBe("r1");
    s.abort();
  });

  it("wakes no one with a task's end after Stop of the turn it ended in", async () => {
    const { s, events } = session();
    void s.send("go");
    await flush();
    await run(s, "r1", { command: "echo a", wait_seconds: 0 });
    await until(() => events.some((e) => e.kind === "subagent_done"));
    await s.interrupt();
    fake.end("cancelled");
    await until(() => events.some((e) => e.kind === "result"));
    expect(s.wakeDue).toBe(false);
    void s.send("next");
    await flush();
    expect(prompts().at(-1)).toMatch(/exited with code 0[\s\S]*\n\nnext$/);
    s.abort();
  });

  it("closes a call agy left open when it answered: nothing of it runs on", async () => {
    const { s, events } = session();
    void s.send("go");
    await flush();
    fake.turn([
      {
        sessionUpdate: "tool_call",
        toolCallId: "x1",
        name: "browser",
        status: "in_progress",
      },
      agent("done"),
    ]);
    await flush();
    expect(events.find((e) => e.kind === "tool_result")).toMatchObject({
      toolUseId: "x1",
      content: "(no result)",
    });
    expect(s.runState).toBe("idle");
  });

  it("keeps a task's end out of a slash command's prompt, for the prompt after it", async () => {
    const { s, events } = session();
    void s.send("go");
    await flush();
    const id = taskId(await run(s, "r1", { command: "sleep 30", wait_seconds: 0 }));
    fake.turn([agent("started")]);
    await flush();
    await s.stopTask(id);
    await until(() => events.some((e) => e.kind === "subagent_done"));
    void s.send("/compact");
    await flush();
    expect(prompts().at(-1)).toBe("/compact");
    fake.turn([agent("Compacted.")]);
    await flush();
    void s.send("next");
    await flush();
    expect(prompts().at(-1)).toMatch(/was stopped[\s\S]*\n\nnext$/);
    s.abort();
  });

  it("finds agy's call for a run whose MCP request came first", async () => {
    const { s, events } = session();
    void s.send("go");
    await flush();
    const args = { command: "sleep 30", wait_seconds: 0 };
    const answer = tool(s, "run").handler(args);
    await sleep(150);
    fake.update({
      sessionUpdate: "tool_call",
      toolCallId: "r1",
      name: "mcp_panel_run",
      args,
      status: "in_progress",
    });
    expect(await answer).toMatch(/goes on in the background as task/);
    expect(events.find((e) => e.kind === "subagent_start")?.toolUseId).toBe("r1");
    s.abort();
  });

  it("names how many tasks it waits on as they end", async () => {
    const { s } = session();
    const activity: Array<string | null> = [];
    s.on("activity", (a: string | null) => activity.push(a));
    void s.send("go");
    await flush();
    const a = taskId(await run(s, "r1", { command: "sleep 30", wait_seconds: 0 }));
    await run(s, "r2", { command: "sleep 31", wait_seconds: 0 });
    fake.turn([agent("started")]);
    await flush();
    expect(activity.at(-1)).toBe("waiting on 2 background tasks");
    await s.stopTask(a);
    await until(() => s.backgroundTaskList.length === 1);
    expect(activity.at(-1)).toBe("waiting on sleep 31");
    s.abort();
    expect(activity.at(-1)).toBeNull();
  });

  it("tells no later prompt of a task the session's end stopped, nor a new conversation", async () => {
    const { s, events } = session();
    void s.send("go");
    await flush();
    await run(s, "r1", { command: "sleep 30", wait_seconds: 0 });
    fake.turn([agent("started")]);
    await flush();
    // As Workspace.clearContext does.
    s.abort();
    s.sessionId = null;
    await until(() => events.some((e) => e.kind === "subagent_done"));
    void s.send("fresh start");
    await flush();
    expect(fake.sent("session/new")).toHaveLength(2);
    expect(prompts().at(-1)).toBe("fresh start");
    s.abort();
  });

  it("leaves a command in the background once its wait runs out; agy's task_stop ends it", async () => {
    const { s, events } = session();
    const due: boolean[] = [];
    s.on("wakeDue", () => due.push(true));
    void s.send("go");
    await flush();
    const t0 = Date.now();
    const text = await run(s, "r1", { command: "sleep 30", wait_seconds: 1 });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(900);
    expect(text).toMatch(/^Still running after 1 s: it goes on in the background as task \S+,/);
    const id = taskId(text);
    expect(events.find((e) => e.kind === "subagent_start")).toMatchObject({
      toolUseId: "r1",
      subagent: { taskId: id, taskType: "local_bash" },
    });
    expect(await tool(s, "task_stop").handler({ task_id: id })).toBe(
      `Task ${id} is being stopped.`,
    );
    await until(() => events.some((e) => e.kind === "subagent_done"));
    expect(events.find((e) => e.kind === "subagent_done")?.subagent?.status).toBe("stopped");
    fake.turn([agent("stopped it")]);
    await flush();
    expect(due).toEqual([]);
    expect(s.wakeDue).toBe(false);
    expect(s.runState).toBe("idle");
    await expect(tool(s, "task_stop").handler({ task_id: "t99-x" })).rejects.toThrow("No task");
    s.abort();
  });

  it("tells agy of several ends in one prompt, the banner naming those that finished", async () => {
    const { s, events } = session();
    void s.send("go");
    await flush();
    const a = taskId(await run(s, "r1", { command: "sleep 0.3; echo aaa", wait_seconds: 0 }));
    const b = taskId(await run(s, "r2", { command: "sleep 30", wait_seconds: 0 }));
    fake.turn([agent("started")]);
    await flush();
    expect(s.backgroundTaskList.map((t) => t.id)).toEqual([a, b]);
    await s.stopTask(b);
    await until(() => events.filter((e) => e.kind === "subagent_done").length === 2);
    const wake = s.takeWake()!;
    expect(wake.banner).toBe("`sleep 0.3; echo aaa` finished");
    expect(wake.prompt).toContain(
      `Background task ${a} (\`sleep 0.3; echo aaa\`) exited with code 0`,
    );
    expect(wake.prompt).toContain(`Background task ${b} (\`sleep 30\`) was stopped`);
    expect(s.takeWake()).toBeNull();
    s.abort();
  });

  it("says a command could not start, in the foreground and on a card", async () => {
    const s = new AgySession({
      cwd: path.join(os.tmpdir(), "agy-no-such-folder"),
      backend: "agy",
      model: "agy/gemini-3.8-flash",
      effort: "low",
    });
    const events: StreamEvent[] = [];
    s.on("event", (e: StreamEvent) => events.push(e));
    void s.send("go");
    await flush();
    const fg = await run(s, "r1", { command: "echo hi", wait_seconds: 5 });
    expect(fg).toMatch(/^The command could not start after \d+ s\.[\s\S]*ENOENT/);
    await run(s, "r2", { command: "echo hi", wait_seconds: 0 });
    await until(() => events.some((e) => e.kind === "subagent_done"));
    expect(events.find((e) => e.kind === "subagent_done")?.subagent).toMatchObject({
      status: "failed",
      summary: "spawn bash ENOENT\n(did not start)",
    });
    s.abort();
  });

  it("keeps a task through agy's exit, and sends its end to a new agy, resumed", async () => {
    const { s } = session();
    const due: boolean[] = [];
    s.on("wakeDue", () => due.push(true));
    void s.send("go");
    await flush();
    const id = taskId(await run(s, "r1", { command: "sleep 0.3; echo late", wait_seconds: 0 }));
    fake.turn([agent("started")]);
    await flush();
    fake.exit();
    await flush();
    expect(s.backgroundTaskList.map((t) => t.id)).toEqual([id]);
    expect(s.runState).toBe("waiting");
    await until(() => due.length > 0);
    void s.send(s.takeWake()!.prompt);
    await flush();
    expect(fake.connections).toBe(2);
    expect(fake.sent("session/resume")).toHaveLength(1);
    expect(prompts().at(-1)).toContain("late");
    s.abort();
  });

  it("keeps a task's end for the next message when Stop came before its wake-up went in", async () => {
    const { s, events } = session();
    void s.send("go");
    await flush();
    await run(s, "r1", { command: "sleep 0.2; echo late", wait_seconds: 0 });
    fake.turn([agent("started")]);
    await flush();
    fake.exit();
    await flush();
    await until(() => s.wakeDue);
    // The wake-up waits on a new agy when Stop comes.
    let resumed: (v: unknown) => void = () => {};
    fake.handlers["session/resume"] = () => new Promise((r) => (resumed = r));
    void s.send(s.takeWake()!.prompt);
    await flush();
    expect(await s.interrupt()).toBe(true);
    resumed({ configOptions: options("gemini-3.8-flash", "low") });
    await flush();
    expect(events.at(-1)).toMatchObject({ kind: "result", interrupted: true });
    expect(prompts()).toHaveLength(1);
    // Not woken again, after a Stop; told with the next message.
    expect(s.wakeDue).toBe(false);
    void s.send("next");
    await flush();
    expect(prompts().at(-1)).toMatch(/^\[agent-team panel\] Background task [\s\S]*late\n\nnext$/);
    s.abort();
  });

  it("wakes agy with a task's end in a new prompt while it holds one for its own command", async () => {
    const { s, events } = session();
    void s.send("go");
    await flush();
    fake.update(used(10));
    fake.update(command("c1", "sleep 50", "in_progress"));
    const id = taskId(await run(s, "r1", { command: "sleep 0.3; echo panel", wait_seconds: 0 }));
    fake.update(agent("started"));
    fake.update(used(20));
    s.checkHeld();
    await flush();
    expect(fake.prompting).toBe(true);
    expect(s.backgroundTaskList.map((t) => t.id).sort()).toEqual(["c1", id].sort());
    await until(() => s.wakeDue);
    events.length = 0;
    void s.send(s.takeWake()!.prompt);
    await flush();
    expect(prompts()).toHaveLength(2);
    fake.update(agent("noted"));
    fake.update(used(30));
    fake.end();
    await flush();
    expect(events.map((e) => [e.kind, e.content])).toEqual([
      ["text_delta", "noted"],
      ["result", ""],
    ]);
    expect(s.backgroundTaskList.map((t) => t.id)).toEqual(["c1"]);
    expect(s.runState).toBe("waiting");
    s.abort();
  });

  it("lets a command a subagent's run waits on go on through Stop of the main turn", async () => {
    const { s } = session();
    void s.send("go");
    await flush();
    // A subagent's call: agy's stream here does not show it.
    let answered = false;
    const answer = tool(s, "run")
      .handler({ command: "sleep 0.4; echo sub", wait_seconds: 5 })
      .finally(() => (answered = true));
    await sleep(100);
    await s.interrupt();
    await sleep(50);
    expect(answered).toBe(false);
    expect(await answer).toMatch(/^The command exited with code 0[\s\S]*\nsub$/);
    s.abort();
  });

  it("stops a turn whose prompt waits on a subagent's load: no prompt goes out", async () => {
    AgySession.hooks = { ...AgySession.hooks, findSubagent: () => "child1" };
    const { s, events } = session();
    void s.send("/teamwork make it");
    await flush();
    const invoke = (status: string) => ({
      sessionUpdate: "tool_call",
      toolCallId: "sa1",
      name: "invoke_subagent",
      args: { Prompt: "make it", Role: "R", TypeName: "teamwork" },
      status,
    });
    fake.update(invoke("in_progress"));
    fake.update(invoke("completed"));
    fake.update(agent("Handed off."));
    fake.update(used(10));
    s.checkHeld();
    await flush();
    let release: () => void = () => {};
    fake.handlers["session/load"] = () => new Promise((r) => (release = () => r({})));
    fake.end();
    await flush();
    expect(fake.sent("session/load")).toHaveLength(1);
    void s.send("next");
    await flush();
    expect(await s.interrupt()).toBe(true);
    release();
    await flush();
    expect(fake.sent("session/prompt")).toHaveLength(1);
    expect(fake.sent("session/cancel")).toEqual([]);
    expect(events.at(-1)).toMatchObject({ kind: "result", interrupted: true });
    expect(s.interruptPending).toBe(false);
  });
});

describe("a task's output tail", () => {
  it("keeps at most 40 lines and 8 KB, cut at a line, a long last line and a progress meter's last state", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-tail-"));
    try {
      const f = path.join(dir, "a.log");
      fs.writeFileSync(f, Array.from({ length: 100 }, (_, i) => `line ${i + 1}`).join("\n") + "\n");
      const t = logTail(f).split("\n");
      expect(t).toHaveLength(40);
      expect([t[0], t.at(-1)]).toEqual(["line 61", "line 100"]);
      fs.writeFileSync(
        f,
        Array.from({ length: 30 }, (_, i) => `${i}`.padEnd(999, "y")).join("\n") + "\n",
      );
      const big = logTail(f);
      expect(Buffer.byteLength(big)).toBeLessThanOrEqual(8192);
      expect(big.split("\n").every((l) => l.length === 999)).toBe(true);
      fs.writeFileSync(f, "x".repeat(10_000) + "\n");
      expect(logTail(f)).toBe("x".repeat(8191));
      fs.writeFileSync(f, Array.from({ length: 2000 }, (_, i) => `${i}%`).join("\r") + "\rdone\n");
      expect(logTail(f)).toBe("done");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the workspace and an agy agent's tasks", () => {
  const workspace = () => {
    const registry = new HostRegistry();
    registry.register(new LocalHost("local", "Local"));
    const ws = new Workspace("ws-agy", "t", "p", "local", "/tmp", registry, {
      onNewMessage: () => {},
      onStreamEvent: () => {},
      onMessageDone: () => {},
    });
    const info = ws.addAgent("A", "agy/gemini-3.8-flash", "a", "#888", {
      backend: "agy",
      effort: "low",
    });
    return { ws, s: ws.agents.get(info.id)!.session as unknown as AgySession };
  };
  const prompts = () =>
    fake.sent("session/prompt").map((p) => (p.prompt as Array<{ text: string }>)[0].text);
  const run = async (s: AgySession, id: string, args: Record<string, unknown>) => {
    fake.update({
      sessionUpdate: "tool_call",
      toolCallId: id,
      name: "mcp_panel_run",
      args,
      status: "in_progress",
    });
    const text = await s.toolset.tools.find((t) => t.name === "run")!.handler(args);
    s.noteToolAnswer("run", args, text, false);
    fake.update({
      sessionUpdate: "tool_call_update",
      toolCallId: id,
      name: "mcp_panel_run",
      args,
      status: "completed",
    });
    return /as task (\S+),/.exec(text)![1];
  };

  it("sends a message queued during the turn with a task's end ahead of it: no wake-up of its own", async () => {
    const { ws, s } = workspace();
    void ws.sendMessage("go");
    await flush();
    const id = await run(s, "r1", { command: "sleep 0.2; echo built", wait_seconds: 0 });
    await until(() => !s.backgroundTaskList.length);
    void ws.sendMessage("next");
    await flush();
    expect(ws.messages.find((m) => m.content === "next")?.status).toBe("queued");
    fake.turn([agent("started")]);
    await until(() => prompts().length === 2);
    expect(prompts()[1]).toMatch(
      new RegExp(`^\\[agent-team panel\\] Background task ${id} [\\s\\S]*built\\n\\nnext$`),
    );
    expect(ws.messages.at(-1)!.events?.[0]).toMatchObject({
      kind: "notice",
      level: "wakeup",
      content: "`sleep 0.2; echo built` finished",
    });
    fake.turn([agent("ok")]);
    await sleep(50);
    expect(prompts()).toHaveLength(2);
    const first = ws.messages.filter((m) => m.kind === "agent")[0];
    expect(first.events?.find((e) => e.kind === "subagent_start")?.subagent).toMatchObject({
      taskId: id,
      status: "completed",
    });
    ws.dispose();
  });

  it("wakes the free agent with a task's end under its banner, and one ending meanwhile after", async () => {
    const { ws, s } = workspace();
    void ws.sendMessage("go");
    await flush();
    await run(s, "r1", { command: "sleep 0.3; echo a", wait_seconds: 0 });
    await run(s, "r2", { command: "sleep 0.6; echo b", wait_seconds: 0 });
    fake.turn([agent("started")]);
    await until(() => prompts().length === 2);
    expect(prompts()[1]).toContain("echo a");
    expect(ws.messages.filter((m) => m.kind === "user")).toHaveLength(1);
    await until(() => !s.backgroundTaskList.length);
    fake.turn([agent("one")]);
    await until(() => prompts().length === 3);
    expect(prompts()[2]).toContain("echo b");
    expect(ws.messages.at(-1)!.events?.[0]).toMatchObject({
      level: "wakeup",
      content: "`sleep 0.6; echo b` finished",
    });
    fake.turn([agent("two")]);
    await sleep(30);
    ws.dispose();
  });
});

describe("agy 1.5.27+ adaptations", () => {
  it("handles lazy call_mcp_tool for panel/run (foreground, background card, wake-up) and panel tools", async () => {
    const { s, events } = session();
    s.setPanelTools({
      instructions: "",
      tools: [{ name: "report", description: "", shape: {}, handler: () => Promise.resolve("") }],
    });
    const due: boolean[] = [];
    s.on("wakeDue", () => due.push(s.wakeDue));
    void s.send("go");
    await flush();

    // 1) Lazy panel/report with 1.5.19+ content & rawOutput
    fake.update({
      sessionUpdate: "tool_call",
      toolCallId: "lr1",
      name: "call_mcp_tool",
      title: "MCP Tool report",
      args: { ServerName: "panel", ToolName: "report", Arguments: { text: "hello" } },
      status: "in_progress",
    });
    s.noteToolAnswer("report", { text: "hello" }, "Reported.", false);
    fake.update({
      sessionUpdate: "tool_call_update",
      toolCallId: "lr1",
      name: "call_mcp_tool",
      args: { ServerName: "panel", ToolName: "report", Arguments: { text: "hello" } },
      status: "completed",
      rawOutput: "Reported.",
      content: [{ type: "content", content: { type: "text", text: "Reported." } }],
    });
    expect(events.find((e) => e.toolUseId === "lr1" && e.kind === "tool_use")).toMatchObject({
      toolName: "mcp__panel__report",
    });
    expect(events.find((e) => e.toolUseId === "lr1" && e.kind === "tool_result")).toMatchObject({
      content: "Reported.",
    });

    // 2) Lazy panel/run exceeding wait_seconds: matched to main call, gets card, does not block
    const runArgs = {
      command: "sleep 0.3; echo lazy-ok",
      description: "lazy test",
      wait_seconds: 0,
    };
    fake.update({
      sessionUpdate: "tool_call",
      toolCallId: "lr2",
      name: "call_mcp_tool",
      title: "MCP Tool run",
      args: { ServerName: "panel", ToolName: "run", Arguments: runArgs },
      status: "in_progress",
    });
    const text = await s.toolset.tools.find((t) => t.name === "run")!.handler(runArgs);
    expect(text).toContain("goes on in the background as task");
    const taskId = /as task (\S+),/.exec(text)![1];
    s.noteToolAnswer("run", runArgs, text, false);
    fake.update({
      sessionUpdate: "tool_call_update",
      toolCallId: "lr2",
      name: "call_mcp_tool",
      args: { ServerName: "panel", ToolName: "run", Arguments: runArgs },
      status: "completed",
      rawOutput: text,
      content: [{ type: "content", content: { type: "text", text } }],
    });
    expect(events.find((e) => e.toolUseId === "lr2" && e.kind === "tool_use")).toMatchObject({
      toolName: "Bash",
      content: "**Bash**\n```bash\nsleep 0.3; echo lazy-ok\n```",
    });
    expect(events.find((e) => e.kind === "subagent_start")).toMatchObject({
      toolUseId: "lr2",
      subagent: { taskId, taskType: "local_bash", description: "lazy test" },
    });

    // 3) Non-panel call_mcp_tool renders cleanly with server/tool and arguments
    fake.update({
      sessionUpdate: "tool_call",
      toolCallId: "ext1",
      name: "call_mcp_tool",
      title: "MCP Tool list_issues",
      args: { ServerName: "github", ToolName: "list_issues", Arguments: { repo: "a/b" } },
      status: "in_progress",
    });
    fake.update({
      sessionUpdate: "tool_call_update",
      toolCallId: "ext1",
      name: "call_mcp_tool",
      status: "completed",
      rawOutput: "2 issues",
    });
    expect(events.find((e) => e.toolUseId === "ext1" && e.kind === "tool_use")).toMatchObject({
      toolName: "mcp__github__list_issues",
      content: expect.stringContaining("**github/list_issues**") as string,
    });
    expect(events.find((e) => e.toolUseId === "ext1" && e.kind === "tool_result")).toMatchObject({
      content: "2 issues",
    });

    fake.turn([agent("started")]);
    await flush();
    await until(() => due.length > 0);
    expect(events.find((e) => e.kind === "subagent_done")?.subagent).toMatchObject({
      taskId,
      status: "completed",
      summary: "lazy-ok",
    });
    s.abort();
  });

  it("matches lazy call_mcp_tool panel calls inside a subagent's loaded conversation", async () => {
    AgySession.hooks = { ...AgySession.hooks, findSubagent: () => "child-lazy" };
    const { s, events } = session();
    void s.send("go");
    await flush();
    fake.update({
      sessionUpdate: "tool_call",
      toolCallId: "sa-lazy",
      name: "invoke_subagent",
      args: { Prompt: "run cmd", Role: "Runner", TypeName: "self" },
      status: "completed",
    });
    fake.update(used(10));
    s.checkHeld();
    await flush();
    s.noteToolAnswer("run", { command: "echo child-lazy" }, "child-lazy", false);
    fake.children.set("child-lazy", [
      {
        sessionUpdate: "tool_call",
        toolCallId: "c-lazy-1",
        name: "call_mcp_tool",
        args: { ServerName: "panel", ToolName: "run", Arguments: { command: "echo child-lazy" } },
        status: "completed",
      },
      {
        sessionUpdate: "tool_call",
        toolCallId: "c-lazy-2",
        name: "send_message",
        args: { Message: "child-lazy", Recipient: "s1" },
        status: "completed",
      },
    ]);
    fake.end();
    await flush();
    const inner = events
      .filter((e) => e.kind === "subagent_progress")
      .map((e) => e.subagent!._innerEvent!);
    expect(inner.find((e) => e.toolUseId === "c-lazy-1" && e.kind === "tool_use")).toMatchObject({
      toolName: "Bash",
      content: "**Bash**\n```bash\necho child-lazy\n```",
    });
    expect(inner.find((e) => e.toolUseId === "c-lazy-1" && e.kind === "tool_result")).toMatchObject(
      { content: "child-lazy" },
    );
    s.abort();
  });

  it("uses MCP _meta conversation_id to keep a subagent's identical run separate from the main session", async () => {
    const { s, events } = session();
    void s.send("go");
    await flush();
    const mcp = new PanelMcpSocket(
      () => s.toolset,
      (t, a, text, err) => s.noteToolAnswer(t, a, text, err),
      (meta) =>
        Boolean(
          meta.parentConversationId || (meta.conversationId && meta.conversationId !== s.sessionId),
        ),
    );
    await mcp.listen();
    const cmd = mcp.command("panel");
    const child = spawn(cmd.command, cmd.args, { stdio: ["pipe", "pipe", "ignore"] });
    const waiting = new Map<number, (m: Record<string, unknown>) => void>();
    let reqId = 0;
    let buf = "";
    child.stdout.on("data", (d: Buffer) => {
      buf += d.toString();
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const line of lines) {
        if (!line) continue;
        const m = JSON.parse(line) as { id?: number };
        if (m.id != null) waiting.get(m.id)?.(m);
      }
    });
    const callMcp = (params: Record<string, unknown>) =>
      new Promise<Record<string, unknown>>((resolve) => {
        const id = ++reqId;
        waiting.set(id, resolve);
        child.stdin.write(
          JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params }) + "\n",
        );
      });
    try {
      const sameArgs = { command: "sleep 30", wait_seconds: 0 };
      // Open a main-session call with the same arguments first.
      fake.update({
        sessionUpdate: "tool_call",
        toolCallId: "main-r1",
        name: "mcp_panel_run",
        args: sameArgs,
        status: "in_progress",
      });
      // Subagent calls with identical arguments: _meta identifies it immediately
      // so it must NOT steal the main call's card or wait 2s.
      const t0 = Date.now();
      const subReply = await callMcp({
        name: "run",
        arguments: sameArgs,
        _meta: {
          "antigravity.google/conversation_id": "sub-conv-1",
          "antigravity.google/parent_conversation_id": "s1",
        },
      });
      expect(Date.now() - t0).toBeLessThan(1_000);
      const subText = (subReply.result as { content: Array<{ text: string }> }).content[0].text;
      expect(subText).toContain("ask task_output");
      expect(events.some((e) => e.kind === "subagent_start")).toBe(false);

      // Now main session's call runs and binds to main-r1.
      const mainReply = await callMcp({
        name: "run",
        arguments: sameArgs,
        _meta: { "antigravity.google/conversation_id": "s1" },
      });
      const mainText = (mainReply.result as { content: Array<{ text: string }> }).content[0].text;
      expect(mainText).toContain("do not poll it");
      expect(events.find((e) => e.kind === "subagent_start")?.toolUseId).toBe("main-r1");
    } finally {
      child.kill();
      mcp.close();
      s.abort();
    }
  });

  it("renders multi-hunk edit_file Edits arrays as diff blocks", async () => {
    const { s, events } = session();
    void s.send("go");
    await flush();
    fake.turn([
      {
        sessionUpdate: "tool_call",
        toolCallId: "e1",
        name: "edit_file",
        args: {
          Path: "/tmp/a.txt",
          Edits: [
            { Target: "one", Replacement: "ONE" },
            { Target: "three", Replacement: "THREE" },
          ],
        },
        status: "completed",
      },
      agent("edited"),
    ]);
    await flush();
    const edit = events.find((e) => e.kind === "tool_use" && e.toolName === "Edit");
    expect(edit?.content).toBe(
      "**Edit** `/tmp/a.txt`\n```diff\n- one\n+ ONE\n@@\n- three\n+ THREE\n```",
    );
  });

  it("recovers with session/new when session/load or session/resume returns -32002", async () => {
    const state = {
      sessionId: "gone-1",
      config: { cwd: "/tmp", backend: "agy" as const, model: "agy/gemini-4-carbon", effort: "low" },
      usage: {
        input_tokens: 0,
        output_tokens: 0,
        cache_read_tokens: 0,
        cache_creation_tokens: 0,
        turns: 0,
        duration_ms: 0,
      },
    };
    // Case 1: resume fails with -32603, load rejects with -32002
    const s1 = AgySession.fromState(state);
    const e1: StreamEvent[] = [];
    s1.on("event", (e: StreamEvent) => e1.push(e));
    fake.handlers["session/resume"] = () => {
      throw new Error("Failed to read session gone-1; retry, or load it with session/load");
    };
    fake.handlers["session/load"] = () => {
      throw Object.assign(new Error("Session not found: gone-1"), { code: -32002 });
    };
    void s1.send("hi");
    await flush();
    expect(fake.sent("session/load")).toHaveLength(1);
    expect(fake.sent("session/new")).toHaveLength(1);
    expect(s1.sessionId).toBe("s1");
    expect(e1[0]).toMatchObject({ kind: "notice", level: "warning" });
    fake.turn([agent("fresh")]);
    await flush();
    expect(e1.find((e) => e.kind === "text_delta")?.content).toBe("fresh");

    // Case 2: resume directly rejects with -32002 (foreign session)
    fake = new FakeAgy();
    const s2 = AgySession.fromState(state);
    const e2: StreamEvent[] = [];
    s2.on("event", (e: StreamEvent) => e2.push(e));
    fake.handlers["session/resume"] = () => {
      throw Object.assign(new Error("Session not found: gone-1"), { code: -32002 });
    };
    void s2.send("hi");
    await flush();
    expect(fake.sent("session/load")).toEqual([]);
    expect(fake.sent("session/new")).toHaveLength(1);
    expect(s2.sessionId).toBe("s1");
    expect(e2[0]).toMatchObject({ kind: "notice", level: "warning" });
    fake.turn([agent("ok")]);
    await flush();
  });

  it("persists running panel task stops across a panel restart and delivers them on the next message", async () => {
    const { s, events } = session();
    void s.send("go");
    await flush();
    const args = { command: "sleep 30", description: "long job", wait_seconds: 0 };
    fake.update({
      sessionUpdate: "tool_call",
      toolCallId: "r-restart",
      name: "mcp_panel_run",
      args,
      status: "in_progress",
    });
    const text = await s.toolset.tools.find((t) => t.name === "run")!.handler(args);
    const id = /as task (\S+),/.exec(text)![1];
    fake.turn([agent("started")]);
    await flush();

    // Panel restart: closes card, kills task, keeps note in SessionState.
    s.abort("restart");
    expect(events.find((e) => e.kind === "subagent_done")?.subagent?.status).toBe("stopped");
    const saved = s.getState();
    expect(saved.pendingTaskNotes).toHaveLength(1);
    expect(saved.pendingTaskNotes![0]).toMatchObject({
      id,
      command: "sleep 30",
      end: { stopped: true, output: "Stopped by a panel restart." },
    });

    // Restored session does not auto-wake, holds note across a slash command,
    // and prepends it to the next regular message with no wakeup banner.
    fake = new FakeAgy();
    const restored = AgySession.fromState(saved);
    const rEvents: StreamEvent[] = [];
    restored.on("event", (e: StreamEvent) => rEvents.push(e));
    expect(restored.wakeDue).toBe(false);

    void restored.send("/compact");
    await flush();
    const firstPrompt = (fake.sent("session/prompt")[0].prompt as Array<{ text: string }>)[0].text;
    expect(firstPrompt).toBe("/compact");
    fake.turn([agent("compacted")]);
    await flush();

    void restored.send("continue");
    await flush();
    const secondPrompt = (fake.sent("session/prompt")[1].prompt as Array<{ text: string }>)[0].text;
    expect(secondPrompt).toContain(`Background task ${id} (\`sleep 30\`) was stopped`);
    expect(secondPrompt).toContain("Stopped by a panel restart.");
    expect(secondPrompt).toMatch(/\n\ncontinue$/);
    expect(rEvents.filter((e) => e.kind === "notice")).toEqual([]);
    fake.turn([agent("ok")]);
    await flush();
    expect(restored.getState().pendingTaskNotes).toBeUndefined();

    // A user abort drops pending notes instead of persisting them.
    restored.abort("user");
    expect(restored.getState().pendingTaskNotes).toBeUndefined();
  });

  it("parses agy retry log lines and emits retry banners and activity during a turn", async () => {
    expect(
      parseAgyRetryLog(
        "I1210 14:03:41.126281 112132 machine_generate.go:597] Run: attempt 1 failed (request failed: stream idle timeout (5m0s): context deadline exceeded), retrying in 4s",
      ),
    ).toEqual({ attempt: 1, reason: "stream idle timeout (5m0s)", delay: "4s" });
    expect(
      parseAgyRetryLog(
        'I1210 14:22:15.786070 114224 machine_generate.go:597] Run: attempt 2 failed (request failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse": EOF), retrying in 5.236609016s',
      ),
    ).toEqual({ attempt: 2, reason: "EOF", delay: "5s" });
    expect(parseAgyRetryLog("I1210 14:21:30.403 http_helpers.go:818] URL: https://x")).toBeNull();

    let emitLog: ((line: string) => void) | undefined;
    AgySession.hooks = {
      ...AgySession.hooks,
      transport: (_s, _a, onLogLine) => {
        emitLog = onLogLine;
        return fake.transport();
      },
    };
    const { s, events } = session();
    const activity: Array<string | null> = [];
    s.on("activity", (a: string | null) => activity.push(a));
    void s.send("go");
    await flush();
    emitLog!(
      "I1210 14:03:41.126 112 machine_generate.go:597] Run: attempt 1 failed (request failed: stream idle timeout (5m0s): context deadline exceeded), retrying in 4s",
    );
    expect(events).toContainEqual({
      kind: "retry",
      level: "warning",
      content: "API retry #1 in 4s — stream idle timeout (5m0s)",
    });
    expect(activity.at(-1)).toBe("retrying (#1)");
    // Once output resumes, the retrying activity clears.
    fake.update(agent("recovered"));
    expect(activity.at(-1)).toBeNull();
    fake.end();
    await flush();
    // Lines outside a turn are ignored.
    const count = events.length;
    emitLog!(
      "I1210 14:04:00.000 112 machine_generate.go:597] Run: attempt 1 failed (stream reading error: unexpected EOF), retrying in 4s",
    );
    expect(events).toHaveLength(count);
  });

  it("warns when cumulative media read_file bytes cross 20 MB, persists across restart, and resets on /compact or auto-compaction", async () => {
    expect(AGY_INSTRUCTIONS).toContain("invoke_subagent");
    expect(AGY_INSTRUCTIONS).toContain("/compact");
    const sizes = new Map<string, number>([
      ["/tmp/a.mp4", 12 * 1024 * 1024],
      ["/tmp/b.wav", 10 * 1024 * 1024],
      ["/tmp/c.png", 5 * 1024 * 1024],
      ["/tmp/d.mp4", 18 * 1024 * 1024],
      ["/tmp/big.ts", 50 * 1024 * 1024],
    ]);
    AgySession.hooks = { ...AgySession.hooks, statSize: (p) => sizes.get(p) ?? null };
    const { s, events } = session();
    const readMedia = (
      id: string,
      filePath: string,
      status: "completed" | "failed" = "completed",
    ) => {
      fake.update({
        sessionUpdate: "tool_call",
        toolCallId: id,
        name: "read_file",
        args: { Path: filePath },
        status: "in_progress",
      });
      fake.update({
        sessionUpdate: "tool_call_update",
        toolCallId: id,
        name: "read_file",
        args: { Path: filePath },
        status,
      });
    };

    void s.send("inspect");
    await flush();
    // Non-media text file and failed media read never count.
    readMedia("m0", "/tmp/big.ts");
    readMedia("m0b", "/tmp/a.mp4", "failed");
    readMedia("m1", "/tmp/a.mp4"); // 12 MB < 20 MB
    expect(events.filter((e) => e.kind === "notice")).toEqual([]);
    readMedia("m2", "/tmp/b.wav"); // 22 MB >= 20 MB -> warns once
    const warns = () => events.filter((e) => e.kind === "notice" && e.level === "warning");
    expect(warns()).toHaveLength(1);
    expect(warns()[0].content).toContain("2 media files");
    expect(warns()[0].content).toContain("22.0 MB raw");
    expect(warns()[0].content).toContain("/compact");
    // Adding 5 MB (27 MB < 40 MB) does not spam another warning.
    readMedia("m3", "/tmp/c.png");
    expect(warns()).toHaveLength(1);
    fake.turn([agent("ok")]);
    await flush();

    // Restart preserves the accumulated media count and next warning threshold (40 MB).
    const saved = s.getState();
    expect(saved.mediaContext).toEqual({ bytes: 27 * 1024 * 1024, files: 3 });
    fake = new FakeAgy();
    const restored = AgySession.fromState(saved);
    const rEvents: StreamEvent[] = [];
    restored.on("event", (e: StreamEvent) => rEvents.push(e));
    void restored.send("more");
    await flush();
    readMedia("m4", "/tmp/d.mp4"); // 45 MB >= 40 MB -> warns again
    expect(rEvents.filter((e) => e.kind === "notice" && e.level === "warning")).toHaveLength(1);
    fake.turn([agent("done")]);
    await flush();

    // /compact clears media tracking once the turn completes normally.
    void restored.send("/compact");
    await flush();
    fake.turn([agent("compacted")]);
    await flush();
    expect(restored.getState().mediaContext).toBeUndefined();

    // Auto-compaction (large context dropping sharply) also resets tracking.
    void restored.send("next");
    await flush();
    fake.update({ sessionUpdate: "usage_update", used: 300_000, size: 1_048_576 });
    readMedia("m5", "/tmp/a.mp4");
    expect(restored.getState().mediaContext?.bytes).toBe(12 * 1024 * 1024);
    fake.update({ sessionUpdate: "usage_update", used: 40_000, size: 1_048_576 });
    expect(restored.getState().mediaContext).toBeUndefined();
    expect(AGY_MEDIA_WARN_BYTES).toBe(20 * 1024 * 1024);
    fake.turn([agent("ok")]);
    await flush();
  });

  it("preserves in-flight notes when a panel restart happens before agy streams anything", async () => {
    const { s } = session();
    void s.send("go");
    await flush();
    const args = { command: "echo done", wait_seconds: 0 };
    fake.update({
      sessionUpdate: "tool_call",
      toolCallId: "r-if",
      name: "mcp_panel_run",
      args,
      status: "in_progress",
    });
    const text = await s.toolset.tools.find((t) => t.name === "run")!.handler(args);
    const id = /as task (\S+),/.exec(text)![1];
    await until(() => !s.backgroundTaskList.length);
    fake.turn([agent("started")]);
    await flush();
    // Start a new turn carrying the task end, then restart before any update arrives.
    void s.send("follow up");
    await flush();
    s.abort("restart");
    const saved = s.getState();
    expect(saved.pendingTaskNotes?.map((n) => n.id)).toEqual([id]);
  });

  it("preserves waking notes across restart during connect and protects gen 2 inFlightNotes when gen 1 held prompt settles", async () => {
    // Case 1: abort("restart") while takeWake() prompt is still connecting
    const { s, events } = session();
    void s.send("go");
    await flush();
    const args = { command: "echo wake-race", wait_seconds: 0 };
    fake.update({
      sessionUpdate: "tool_call",
      toolCallId: "r-wr",
      name: "mcp_panel_run",
      args,
      status: "in_progress",
    });
    const text = await s.toolset.tools.find((t) => t.name === "run")!.handler(args);
    const id = /as task (\S+),/.exec(text)![1];
    fake.turn([agent("started")]);
    await flush();
    fake.exit();
    await flush();
    await until(() => s.wakeDue);
    let initResolve: (v: unknown) => void = () => {};
    const origInit = fake.handlers.initialize;
    fake.handlers.initialize = () => new Promise((r) => (initResolve = r));
    void s.send(s.takeWake()!.prompt);
    await flush();
    s.abort("restart");
    initResolve({ protocolVersion: 1 });
    await flush();
    fake.handlers.initialize = origInit;
    expect(s.getState().pendingTaskNotes?.map((n) => n.id)).toEqual([id]);

    // Case 2: gen 1 held prompt resolving while gen 2 carries inFlightNotes must not wipe gen 2's notes
    fake = new FakeAgy();
    const { s: s2 } = session();
    const heldResolvers: Array<(v: unknown) => void> = [];
    fake.handlers["session/prompt"] = () => new Promise((r) => heldResolvers.push(r));
    void s2.send("start held");
    await flush();
    fake.update(used(10));
    fake.update(command("c-hold", "sleep 50", "in_progress"));
    const id2 = /as task (\S+),/.exec(
      await (async () => {
        const a2 = { command: "echo gen2-note", wait_seconds: 0 };
        fake.update({
          sessionUpdate: "tool_call",
          toolCallId: "r-g2",
          name: "mcp_panel_run",
          args: a2,
          status: "in_progress",
        });
        const out = await s2.toolset.tools.find((t) => t.name === "run")!.handler(a2);
        fake.update({
          sessionUpdate: "tool_call_update",
          toolCallId: "r-g2",
          name: "mcp_panel_run",
          args: a2,
          status: "completed",
        });
        return out;
      })(),
    )![1];
    fake.update(agent("holding"));
    fake.update(used(20));
    s2.checkHeld();
    await flush();
    await until(() => s2.wakeDue);
    // Start gen 2 carrying id2 as waking/inFlightNotes (do not stream any update yet)
    void s2.send(s2.takeWake()!.prompt);
    await flush();
    expect(heldResolvers).toHaveLength(2);
    // Now gen 1's held prompt resolves before gen 2 streams anything
    heldResolvers[0]({ stopReason: "end_turn", usage: { inputTokens: 5 } });
    await flush();
    // Restart right now: gen 2's inFlightNotes must still be intact!
    s2.abort("restart");
    expect(s2.getState().pendingTaskNotes?.map((n) => n.id)).toEqual([id2]);
    expect(events.length).toBeGreaterThan(0);
  });

  it("ignores -32002 from a stale replaced open() without clobbering sessionId or emitting warnings", async () => {
    const state = {
      sessionId: "keep-me",
      config: { cwd: "/tmp", backend: "agy" as const, model: "agy/gemini-4-carbon", effort: "low" },
      usage: {
        input_tokens: 0,
        output_tokens: 0,
        cache_read_tokens: 0,
        cache_creation_tokens: 0,
        turns: 0,
        duration_ms: 0,
      },
    };
    const s = AgySession.fromState(state);
    const events: StreamEvent[] = [];
    s.on("event", (e: StreamEvent) => events.push(e));
    let rejectResume: (e: Error) => void = () => {};
    fake.handlers["session/resume"] = () => new Promise((_, rej) => (rejectResume = rej));
    const sendPromise = s.send("hi").catch(() => {});
    await flush();
    s.abort("restart");
    rejectResume(Object.assign(new Error("Session not found: keep-me"), { code: -32002 }));
    await sendPromise;
    await flush();
    expect(s.sessionId).toBe("keep-me");
    expect(fake.sent("session/new")).toEqual([]);
    expect(events.filter((e) => e.kind === "notice")).toEqual([]);
  });

  it("resolves relative read_file paths, counts partial tool_call_update, respects leading-space /compact, and clears stale state on lost conversation or clearContext", async () => {
    const sizes = new Map<string, number>([
      ["/tmp/media/clip.mp4", 15 * 1024 * 1024],
      ["/tmp/media/clip2.wav", 10 * 1024 * 1024],
    ]);
    AgySession.hooks = { ...AgySession.hooks, statSize: (p) => sizes.get(p) ?? null };
    const { s, events } = session();
    void s.send("go");
    await flush();
    // Relative path with partial completing tool_call_update (omits name & args)
    fake.update({
      sessionUpdate: "tool_call",
      toolCallId: "rm1",
      name: "read_file",
      args: { Path: "media/clip.mp4" },
      status: "in_progress",
    });
    fake.update({
      sessionUpdate: "tool_call_update",
      toolCallId: "rm1",
      status: "completed",
    });
    expect(s.getState().mediaContext).toEqual({ bytes: 15 * 1024 * 1024, files: 1 });
    fake.update({
      sessionUpdate: "tool_call",
      toolCallId: "rm2",
      name: "read_file",
      args: { Path: "media/clip2.wav" },
      status: "completed",
    });
    expect(s.getState().mediaContext).toEqual({ bytes: 25 * 1024 * 1024, files: 2 });
    expect(events.filter((e) => e.kind === "notice" && e.level === "warning")).toHaveLength(1);
    fake.turn([agent("ok")]);
    await flush();

    // Leading-space " /compact" is not a slash command and must NOT reset media tracking
    void s.send(" /compact");
    await flush();
    fake.turn([agent("not compacted")]);
    await flush();
    expect(s.getState().mediaContext).toEqual({ bytes: 25 * 1024 * 1024, files: 2 });

    // clearContext (sessionId = null) resets media tracking immediately
    s.sessionId = null;
    expect(s.getState().mediaContext).toBeUndefined();

    // Lost conversation (-32002) clears stale pendingTaskNotes and mediaContext before session/new
    const restored = AgySession.fromState({
      sessionId: "lost-id",
      config: { cwd: "/tmp", backend: "agy", model: "agy/gemini-4-carbon", effort: "low" },
      usage: {
        input_tokens: 0,
        output_tokens: 0,
        cache_read_tokens: 0,
        cache_creation_tokens: 0,
        turns: 0,
        duration_ms: 0,
      },
      pendingTaskNotes: [
        {
          id: "t1-old",
          command: "echo stale",
          end: {
            exitCode: 0,
            signal: null,
            output: "stale",
            log: "",
            durationMs: 10,
            stopped: false,
          },
        },
      ],
      mediaContext: { bytes: 25 * 1024 * 1024, files: 2 },
    });
    fake = new FakeAgy();
    fake.handlers["session/resume"] = () => {
      throw Object.assign(new Error("Session not found: lost-id"), { code: -32002 });
    };
    void restored.send("fresh msg");
    await flush();
    const sentPrompt = (fake.sent("session/prompt")[0].prompt as Array<{ text: string }>)[0].text;
    expect(sentPrompt).toBe("fresh msg");
    expect(restored.getState().mediaContext).toBeUndefined();
    expect(restored.getState().pendingTaskNotes).toBeUndefined();
    fake.turn([agent("ok")]);
    await flush();

    // Empty reload() replay also clears stale pendingTaskNotes and mediaContext
    const restored2 = AgySession.fromState({
      sessionId: "empty-load",
      config: { cwd: "/tmp", backend: "agy", model: "agy/gemini-4-carbon", effort: "low" },
      usage: {
        input_tokens: 0,
        output_tokens: 0,
        cache_read_tokens: 0,
        cache_creation_tokens: 0,
        turns: 0,
        duration_ms: 0,
      },
      pendingTaskNotes: [
        {
          id: "t2-old",
          command: "echo stale2",
          end: {
            exitCode: 0,
            signal: null,
            output: "stale2",
            log: "",
            durationMs: 10,
            stopped: false,
          },
        },
      ],
      mediaContext: { bytes: 25 * 1024 * 1024, files: 2 },
    });
    fake = new FakeAgy();
    fake.handlers["session/resume"] = () => {
      throw new Error("Failed to read session empty-load; retry, or load it with session/load");
    };
    fake.handlers["session/load"] = () => ({});
    void restored2.send("fresh msg 2");
    await flush();
    const sentPrompt2 = (fake.sent("session/prompt")[0].prompt as Array<{ text: string }>)[0].text;
    expect(sentPrompt2).toBe("fresh msg 2");
    expect(restored2.getState().mediaContext).toBeUndefined();
    expect(restored2.getState().pendingTaskNotes).toBeUndefined();
    restored2.abort();
  });

  it("interrupts a fromMain run immediately even before its tool_call arrives, without affecting a concurrent identical subagent run", async () => {
    const { s } = session();
    void s.send("go");
    await flush();
    const mcp = new PanelMcpSocket(
      () => s.toolset,
      (t, a, text, err) => s.noteToolAnswer(t, a, text, err),
      (meta) =>
        Boolean(
          meta.parentConversationId || (meta.conversationId && meta.conversationId !== s.sessionId),
        ),
    );
    await mcp.listen();
    const cmd = mcp.command("panel");
    const child = spawn(cmd.command, cmd.args, { stdio: ["pipe", "pipe", "ignore"] });
    const waiting = new Map<number, (m: Record<string, unknown>) => void>();
    let reqId = 0;
    let buf = "";
    child.stdout.on("data", (d: Buffer) => {
      buf += d.toString();
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const line of lines) {
        if (!line) continue;
        const m = JSON.parse(line) as { id?: number };
        if (m.id != null) waiting.get(m.id)?.(m);
      }
    });
    const callMcp = (params: Record<string, unknown>) =>
      new Promise<Record<string, unknown>>((resolve) => {
        const id = ++reqId;
        waiting.set(id, resolve);
        child.stdin.write(
          JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params }) + "\n",
        );
      });
    try {
      const sameArgs = { command: "sleep 0.5; echo ok", wait_seconds: 5 };
      // Start main run (no tool_call frame yet!) and identical subagent run simultaneously.
      const mainP = callMcp({
        name: "run",
        arguments: sameArgs,
        _meta: { "antigravity.google/conversation_id": "s1" },
      });
      const subP = callMcp({
        name: "run",
        arguments: sameArgs,
        _meta: {
          "antigravity.google/conversation_id": "sub-1",
          "antigravity.google/parent_conversation_id": "s1",
        },
      });
      await sleep(100);
      const t0 = Date.now();
      await s.interrupt();
      const mainRes = await mainP;
      expect(Date.now() - t0).toBeLessThan(1_000);
      const mainText = (mainRes.result as { content: Array<{ text: string }> }).content[0].text;
      expect(mainText).toContain("was stopped");
      // Subagent run must survive main interrupt and complete normally.
      const subRes = await subP;
      const subText = (subRes.result as { content: Array<{ text: string }> }).content[0].text;
      expect(subText).toContain("exited with code 0");
      expect(subText).toContain("ok");
      expect(s.backgroundTaskList).toEqual([]);
    } finally {
      child.kill();
      mcp.close();
      s.abort();
    }
  });

  it("drains polled retry logs at turn boundaries and handles UTF-8 splits and truncation in createLogTailer", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-tailer-"));
    try {
      const file = path.join(dir, "acp.log");
      const seen: string[] = [];
      const tailer = createLogTailer(file, (l) => seen.push(l));
      // Split a 3-byte UTF-8 char across two writes
      const bytes = Buffer.from("line1-中\npartial", "utf8");
      fs.writeFileSync(file, bytes.subarray(0, 7)); // cuts inside '中'
      tailer.drain();
      expect(seen).toEqual([]);
      fs.appendFileSync(file, bytes.subarray(7));
      tailer.drain();
      expect(seen).toEqual(["line1-中"]);
      tailer.drain(true);
      expect(seen).toEqual(["line1-中", "partial"]);
      // Truncate/rotate file (size < offset)
      fs.writeFileSync(file, "after-rotate\n");
      tailer.drain();
      expect(seen).toEqual(["line1-中", "partial", "after-rotate"]);
      tailer.stop();
      fs.appendFileSync(file, "ignored\n");
      tailer.drain(true);
      expect(seen).toEqual(["line1-中", "partial", "after-rotate"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }

    // Cross-turn bleed & post-recovery drain
    const pendingLog: string[] = [];
    AgySession.hooks = {
      ...AgySession.hooks,
      transport: (_s, _a, onLogLine) => {
        const base = fake.transport();
        return {
          ...base,
          drainLog: () => {
            for (const line of pendingLog.splice(0)) onLogLine?.(line);
          },
        };
      },
    };
    const { s, events } = session();
    void s.send("turn 1");
    await flush();
    // Retry line queued in log right as recovery chunk streams: onTurnUpdate drains it quietly
    pendingLog.push(
      "I1210 14:03:41.126 112 machine_generate.go:597] Run: attempt 1 failed (EOF), retrying in 4s",
    );
    fake.update(agent("recovered"));
    expect(events.filter((e) => e.kind === "retry")).toEqual([]);
    fake.end();
    await flush();
    // Stale retry line queued while idle between turns: drained before turn 2 prompts
    pendingLog.push(
      "I1210 14:04:00.000 112 machine_generate.go:597] Run: attempt 2 failed (EOF), retrying in 4s",
    );
    void s.send("turn 2");
    await flush();
    expect(events.filter((e) => e.kind === "retry")).toEqual([]);
    expect(pendingLog).toEqual([]);
    fake.turn([agent("ok")]);
    await flush();
  });

  it("falls back to panel answer on empty rawOutput/content and preserves answer.isError", async () => {
    const { s, events } = session();
    s.setPanelTools({
      instructions: "",
      tools: [{ name: "report", description: "", shape: {}, handler: () => Promise.resolve("") }],
    });
    void s.send("go");
    await flush();
    // Empty rawOutput "" and empty content text should fall back to panel answer
    fake.update({
      sessionUpdate: "tool_call",
      toolCallId: "e-empty",
      name: "mcp_panel_report",
      args: { a: 1 },
      status: "in_progress",
    });
    s.noteToolAnswer("report", { a: 1 }, "actual panel text", false);
    fake.update({
      sessionUpdate: "tool_call_update",
      toolCallId: "e-empty",
      name: "mcp_panel_report",
      args: { a: 1 },
      status: "completed",
      rawOutput: "",
      content: [{ type: "content", content: { type: "text", text: "" } }],
    });
    expect(events.find((e) => e.toolUseId === "e-empty" && e.kind === "tool_result")).toMatchObject(
      { content: "actual panel text" },
    );

    // answer.isError preserved even when ACP reports status: "completed" with non-empty output
    fake.update({
      sessionUpdate: "tool_call",
      toolCallId: "e-err",
      name: "mcp_panel_report",
      args: { a: 2 },
      status: "in_progress",
    });
    s.noteToolAnswer("report", { a: 2 }, "refused", true);
    fake.update({
      sessionUpdate: "tool_call_update",
      toolCallId: "e-err",
      name: "mcp_panel_report",
      args: { a: 2 },
      status: "completed",
      rawOutput: "refused",
      content: [{ type: "content", content: { type: "text", text: "refused" } }],
    });
    expect(events.find((e) => e.toolUseId === "e-err" && e.kind === "tool_result")).toMatchObject({
      content: "refused",
      isError: true,
    });
    fake.turn([agent("ok")]);
    await flush();
  });

  it("keeps partial log tail and drops deleted log path when restart stops a running task", async () => {
    const { s } = session();
    void s.send("go");
    await flush();
    const args = { command: "echo partial-line; sleep 30", wait_seconds: 0 };
    fake.update({
      sessionUpdate: "tool_call",
      toolCallId: "r-tail",
      name: "mcp_panel_run",
      args,
      status: "in_progress",
    });
    const text = await s.toolset.tools.find((t) => t.name === "run")!.handler(args);
    const log = /its output in (\S+)\./.exec(text)![1];
    await until(() => /partial-line/.test(fs.readFileSync(log, "utf8")));
    fake.turn([agent("started")]);
    await flush();

    s.abort("restart");
    expect(fs.existsSync(log)).toBe(false);
    const note = s.getState().pendingTaskNotes![0];
    expect(note.end.log).toBe("");
    expect(note.end.output).toContain("Stopped by a panel restart.");
    expect(note.end.output).toContain("partial-line");
    const rendered = endedText(note.id, note.command, note.end);
    expect(rendered).not.toContain("all of it in");
    expect(rendered).toContain("Output (its last lines):");
  });

  it("strips retry before empty-output diagnostic and round-trips agy restart state through Workspace + sqlite", async () => {
    let emitLog: ((line: string) => void) | undefined;
    const sizes = new Map<string, number>([["/tmp/big.mp4", 12 * 1024 * 1024]]);
    AgySession.hooks = {
      ...AgySession.hooks,
      statSize: (p) => sizes.get(p) ?? null,
      transport: (_s, _a, onLogLine) => {
        emitLog = onLogLine;
        return fake.transport();
      },
    };
    const registry = new HostRegistry();
    registry.register(new LocalHost("local", "Local"));
    const ws = new Workspace("ws-rt", "t", "p", "local", "/tmp", registry, {
      onNewMessage: () => {},
      onStreamEvent: () => {},
      onMessageDone: () => {},
    });
    const info = ws.addAgent("A", "agy/gemini-4-carbon", "a", "#888", {
      backend: "agy",
      effort: "low",
    });
    const s = ws.agents.get(info.id)!.session as unknown as AgySession;

    // 1) Retry followed by empty result renders diagnostic instead of empty bubble
    void ws.sendMessage("first");
    await flush();
    emitLog!(
      "I1210 14:03:41.126 112 machine_generate.go:597] Run: attempt 1 failed (EOF), retrying in 4s",
    );
    fake.end();
    await flush();
    const firstReply = ws.messages.filter((m) => m.kind === "agent")[0];
    expect(firstReply.events?.some((e) => e.kind === "retry")).toBe(false);
    expect(firstReply.content).toContain("no output");

    // 2) Running task + media + queued message -> abortAll("restart") must NOT dequeue and must persist through SQLite
    void ws.sendMessage("second");
    await flush();
    fake.update({
      sessionUpdate: "tool_call",
      toolCallId: "rm-ws",
      name: "read_file",
      args: { Path: "/tmp/big.mp4" },
      status: "completed",
    });
    const runArgs = { command: "sleep 30", wait_seconds: 0 };
    fake.update({
      sessionUpdate: "tool_call",
      toolCallId: "r-ws",
      name: "mcp_panel_run",
      args: runArgs,
      status: "in_progress",
    });
    const text = await s.toolset.tools.find((t) => t.name === "run")!.handler(runArgs);
    const id = /as task (\S+),/.exec(text)![1];
    void ws.sendMessage("queued-during-restart");
    await flush();
    const promptsBefore = fake.sent("session/prompt").length;
    ws.abortAll("restart");
    await sleep(30);
    // Restart abort must not dequeue the queued message.
    expect(fake.sent("session/prompt")).toHaveLength(promptsBefore);

    const base = fs.mkdtempSync(path.join(os.tmpdir(), "agent-team-agy-rt-"));
    try {
      const state = ws.getState();
      saveWorkspace(base, state);
      saveIndex(base, [state.id]);
      const loaded = loadAll(base);
      expect(loaded).toHaveLength(1);
      const restoredWs = Workspace.fromState(loaded[0], registry, {
        onNewMessage: () => {},
        onStreamEvent: () => {},
        onMessageDone: () => {},
      });
      const restoredSession = restoredWs.agents.get(info.id)!.session as unknown as AgySession;
      expect(restoredSession.getState().pendingTaskNotes?.map((n) => n.id)).toEqual([id]);
      expect(restoredSession.getState().mediaContext).toEqual({
        bytes: 12 * 1024 * 1024,
        files: 1,
      });
      expect(restoredWs.clearContext(info.id)).toBe(true);
      expect(restoredSession.getState().mediaContext).toBeUndefined();
      restoredWs.dispose();
    } finally {
      closeHistory(base);
      fs.rmSync(base, { recursive: true, force: true });
      ws.dispose();
    }
  });

  it("does not resurrect lost-conversation waking notes, preserves waking notes across pre-prompt agyWork, and clears inFlightNotes on checkHeld", async () => {
    // 1) Lost conversation during takeWake() reconnect must not resurrect waking notes even if session/new fails
    const { s } = session();
    void s.send("go");
    await flush();
    const args = { command: "echo lost-wake", wait_seconds: 0 };
    fake.update({
      sessionUpdate: "tool_call",
      toolCallId: "r-lw",
      name: "mcp_panel_run",
      args,
      status: "in_progress",
    });
    await s.toolset.tools.find((t) => t.name === "run")!.handler(args);
    fake.turn([agent("started")]);
    await flush();
    fake.exit();
    await flush();
    await until(() => s.wakeDue);
    fake.handlers["session/resume"] = () => {
      throw Object.assign(new Error("Session not found: s1"), { code: -32002 });
    };
    fake.handlers["session/new"] = () => {
      throw new Error("network down");
    };
    await s.send(s.takeWake()!.prompt).catch(() => {});
    await flush();
    expect(s.getState().pendingTaskNotes).toBeUndefined();

    // 2) Pre-prompt agyWork update must not wipe new turn's waking inFlightNotes,
    //    and checkHeld() without WORK chunks must clear inFlightNotes once released.
    fake = new FakeAgy();
    const { s: s2 } = session();
    const resolvers: Array<(v: unknown) => void> = [];
    fake.handlers["session/prompt"] = () => new Promise((r) => resolvers.push(r));
    void s2.send("hold subagent");
    await flush();
    fake.update(used(10));
    fake.update({
      sessionUpdate: "tool_call",
      toolCallId: "sa-hold",
      name: "invoke_subagent",
      args: { Prompt: "work", Role: "W", TypeName: "self" },
      status: "completed",
    });
    const a2 = { command: "echo pre-work", wait_seconds: 0 };
    fake.update({
      sessionUpdate: "tool_call",
      toolCallId: "r-pw",
      name: "mcp_panel_run",
      args: a2,
      status: "in_progress",
    });
    const t2 = await s2.toolset.tools.find((t) => t.name === "run")!.handler(a2);
    const id2 = /as task (\S+),/.exec(t2)![1];
    fake.update({
      sessionUpdate: "tool_call_update",
      toolCallId: "r-pw",
      name: "mcp_panel_run",
      args: a2,
      status: "completed",
    });
    fake.update(agent("holding"));
    fake.update(used(20));
    s2.checkHeld();
    await flush();
    await until(() => s2.wakeDue);
    // Pause applyConfig while gen 2 carries waking notes; agyWork streams a chunk from held gen 1.
    let cfgResolve: (v: unknown) => void = () => {};
    fake.handlers["session/set_config_option"] = () => new Promise((r) => (cfgResolve = r));
    s2.setEffort("high");
    void s2.send(s2.takeWake()!.prompt);
    await flush();
    fake.update(agent("late held chunk"));
    await flush();
    // Before session/prompt is sent, waking notes must still be in getState().
    expect(s2.getState().pendingTaskNotes?.map((n) => n.id)).toEqual([id2]);
    cfgResolve({ configOptions: options("gemini-4-carbon", "high") });
    await flush();
    // Release gen 2 via checkHeld() with usage_update alone (no WORK chunk on gen 2).
    fake.update(used(30));
    s2.checkHeld();
    await flush();
    expect(s2.getState().pendingTaskNotes).toBeUndefined();
    s2.abort();
  });

  it("emits a compact banner on silent /compact so Workspace does not show a no-output error", async () => {
    const sizes = new Map<string, number>([["/tmp/a.mp4", 12 * 1024 * 1024]]);
    AgySession.hooks = { ...AgySession.hooks, statSize: (p) => sizes.get(p) ?? null };
    const registry = new HostRegistry();
    registry.register(new LocalHost("local", "Local"));
    const ws = new Workspace("ws-compact", "t", "p", "local", "/tmp", registry, {
      onNewMessage: () => {},
      onStreamEvent: () => {},
      onMessageDone: () => {},
    });
    const info = ws.addAgent("A", "agy/gemini-4-neon", "a", "#888", {
      backend: "agy",
      effort: "high",
    });

    // 1) Normal silent /compact: emits compact banner, no false "(no output ...)" error.
    void ws.sendMessage("/compact");
    await flush();
    fake.end("end_turn");
    await flush();
    const compactedMsg = ws.getMessages().at(-1)!;
    expect(compactedMsg.status).toBe("done");
    expect(compactedMsg.content).toBe("");
    expect(compactedMsg.events).toContainEqual(
      expect.objectContaining({ kind: "compact", content: "Context compacted" }),
    );

    // 2) Cancelled /compact: interrupted, no compact banner.
    void ws.sendMessage("/compact");
    await flush();
    await ws.interruptAgent(info.id);
    fake.end("cancelled");
    await flush();
    const cancelledMsg = ws.getMessages().at(-1)!;
    expect(cancelledMsg.events?.some((e) => e.kind === "compact")).toBe(false);

    // 3) Refused /compact: error banner, no compact banner.
    void ws.sendMessage("/compact");
    await flush();
    fake.end("refusal");
    await flush();
    const refusedMsg = ws.getMessages().at(-1)!;
    expect(refusedMsg.status).toBe("error");
    expect(refusedMsg.events?.some((e) => e.kind === "compact")).toBe(false);

    // 4) /compact that streams prose keeps agy's own text without synthesizing a duplicate banner.
    void ws.sendMessage("/compact");
    await flush();
    fake.turn([agent("Nothing to compact.")]);
    await flush();
    const proseMsg = ws.getMessages().at(-1)!;
    expect(proseMsg.content).toBe("Nothing to compact.");
    expect(proseMsg.events?.some((e) => e.kind === "compact")).toBe(false);

    ws.dispose();
  });

  it("backgroundTaskCheck reports output tail for regular panel run tasks and skips daemon tasks", async () => {
    const s = new AgySession({ model: "agy/gemini-4-neon", cwd: "/tmp", backend: "agy" });
    const runTool = s.toolset.tools.find((t) => t.name === "run")!;
    void s.send("run both");
    await flush();

    const regularArgs = { command: "echo waiting-line; sleep 30", wait_seconds: 0 };
    const daemonArgs = { command: "sleep 30", wait_seconds: 0, daemon: true };
    fake.update({
      sessionUpdate: "tool_call",
      toolCallId: "r-reg",
      name: "mcp_panel_run",
      args: regularArgs,
      status: "in_progress",
    });
    fake.update({
      sessionUpdate: "tool_call",
      toolCallId: "r-dae",
      name: "mcp_panel_run",
      args: daemonArgs,
      status: "in_progress",
    });
    const regRes = await runTool.handler(regularArgs);
    const daeRes = await runTool.handler(daemonArgs);
    const regId = /as task (\S+),/.exec(regRes)![1];
    const daeId = /as task (\S+),/.exec(daeRes)![1];
    fake.end("end_turn");
    await flush();

    await until(() =>
      Boolean(s.backgroundTaskCheck(regId, true)?.outputTail?.includes("waiting-line")),
    );
    const regInfo = s.backgroundTaskCheck(regId, true)!;
    expect(regInfo.checkable).toBe(true);
    expect(regInfo.command).toBe(regularArgs.command);
    expect(regInfo.log).toContain(regId);
    expect(regInfo.lastOutputAt).toBeGreaterThan(0);
    expect(regInfo.outputTail).toContain("waiting-line");
    expect(s.backgroundTaskCheck(regId, false)?.outputTail).toBeUndefined();

    expect(s.backgroundTaskCheck(daeId, true)).toEqual({ checkable: false });
    expect(s.backgroundTaskCheck("missing")).toBeNull();
    s.abort();
  });

  it("formats read_file/write_file/edit_file with resolved absolute paths and reads search_web summaries as markdown", async () => {
    const tmpBrain = fs.mkdtempSync(path.join(os.tmpdir(), "agent-team-agy-brain-"));
    try {
      const logsDir = path.join(tmpBrain, "s1", ".system_generated", "logs");
      fs.mkdirSync(logsDir, { recursive: true });
      const query = 'RFC 9110 "418"';
      const entry = {
        step_index: 2,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        created_at: new Date().toISOString(),
        content: [
          "Created At: 2026-12-21T01:31:34+08:00",
          "Completed At: 2026-12-21T01:31:39+08:00",
          `The search for "${query}" returned the following summary:`,
          "Status **418** is reserved as Unused.\n\nSources:\n[1] [httpwg.org](https://httpwg.org)",
        ].join("\n"),
      };
      fs.writeFileSync(path.join(logsDir, "transcript_full.jsonl"), JSON.stringify(entry) + "\n");

      expect(extractWebSearchSummary(entry.content, query)).toBe(
        "Status **418** is reserved as Unused.\n\nSources:\n[1] [httpwg.org](https://httpwg.org)",
      );
      expect(readWebSearchSummary("s1", query, Date.now() - 1000, tmpBrain)).toContain(
        "Status **418** is reserved as Unused.",
      );
      expect(readWebSearchSummary("s1", "other query", Date.now() - 1000, tmpBrain)).toBeNull();

      AgySession.hooks = {
        ...AgySession.hooks,
        readWebSearch: (convId, q, since) => readWebSearchSummary(convId, q, since, tmpBrain),
      };

      const s = new AgySession({ model: "agy/gemini-4-neon", cwd: "/repo/pkg", backend: "agy" });
      const evs: StreamEvent[] = [];
      s.on("event", (e: StreamEvent) => evs.push(e));
      void s.send("check files and web");
      await flush();

      fake.update({
        sessionUpdate: "tool_call",
        toolCallId: "rf-1",
        name: "read_file",
        title: "File ../shared/a.ts",
        args: { Path: "../shared/a.ts" },
        status: "in_progress",
      });
      fake.update({
        sessionUpdate: "tool_call",
        toolCallId: "wf-1",
        name: "write_file",
        args: { Path: "src/out.ts", Content: "export const x = 1;" },
        status: "completed",
      });
      fake.update({
        sessionUpdate: "tool_call",
        toolCallId: "ef-1",
        name: "edit_file",
        args: { Path: "./src/out.ts", Target: "1", Replacement: "2" },
        status: "completed",
      });
      fake.update({
        sessionUpdate: "tool_call",
        toolCallId: "sw-1",
        name: "search_web",
        args: { query, domain: "httpwg.org" },
        status: "in_progress",
      });
      fake.update({
        sessionUpdate: "tool_call_update",
        toolCallId: "sw-1",
        name: "search_web",
        status: "completed",
      });
      fake.update({
        sessionUpdate: "tool_call",
        toolCallId: "sw-miss",
        name: "search_web",
        args: { query: "unmatched query" },
        status: "completed",
      });
      fake.end("end_turn");
      await flush();

      const rf = evs.find((e) => e.kind === "tool_use" && e.toolUseId === "rf-1")!;
      expect(rf.toolName).toBe("Read");
      expect(rf.content).toBe("**Read** `/repo/shared/a.ts`");

      const wf = evs.find((e) => e.kind === "tool_use" && e.toolUseId === "wf-1")!;
      expect(wf.toolName).toBe("Write");
      expect(wf.content).toContain("**Write** `/repo/pkg/src/out.ts`");

      const ef = evs.find((e) => e.kind === "tool_use" && e.toolUseId === "ef-1")!;
      expect(ef.toolName).toBe("Edit");
      expect(ef.content).toContain("**Edit** `/repo/pkg/src/out.ts`");

      const swUse = evs.find((e) => e.kind === "tool_use" && e.toolUseId === "sw-1")!;
      expect(swUse.toolName).toBe("WebSearch");
      expect(swUse.content).toBe(`**WebSearch** \`${query}\` (httpwg.org)`);

      const swRes = evs.find((e) => e.kind === "tool_result" && e.toolUseId === "sw-1")!;
      expect(swRes.isMarkdown).toBe(true);
      expect(swRes.content).toContain("Status **418** is reserved as Unused.");

      const swMissRes = evs.find((e) => e.kind === "tool_result" && e.toolUseId === "sw-miss")!;
      expect(swMissRes.content).toBe("done");
      s.abort();
    } finally {
      fs.rmSync(tmpBrain, { recursive: true, force: true });
    }
  });
});
