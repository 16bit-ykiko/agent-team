import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { HookInput, Options, Query, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { ClaudeSession, StreamEvent } from "../../src/session/claude";
import { HostRegistry, LocalHost } from "../../src/session/host";
import { Workspace } from "../../src/workspace/workspace";
import {
  leadToolset,
  workerToolset,
  type PanelApi,
  type PanelToolset,
} from "../../src/project/tools";

// A real query spawns the Claude CLI on the user's account: every test runs
// against a stub that throws unless the test installs a fake SDK, and the
// stub is back before anything a test leaves scheduled can reach it.
const noSdk = {
  query: (): Query => {
    throw new Error("real Claude SDK reached from a unit test");
  },
};
beforeEach(() => {
  ClaudeSession.sdk = noSdk;
});
afterEach(() => {
  ClaudeSession.sdk = noSdk;
});

// handleSDKMessage is the seam between the SDK's message stream and our
// StreamEvent protocol. The constructor is inert (no SDK import, no process),
// so we can drive it directly with recorded SDK payloads.
function makeSession() {
  const session = new ClaudeSession({ cwd: "/tmp" });
  // Tests drive the SDK stream directly; pretend a prompt was pushed so the
  // first turn is not flagged as self-initiated.
  (session as unknown as { expectingTurn: boolean }).expectingTurn = true;
  const events: StreamEvent[] = [];
  session.on("event", (e: StreamEvent) => events.push(e));
  const dispatch = (msg: unknown) =>
    (session as unknown as { handleSDKMessage(m: unknown): void }).handleSDKMessage(msg);
  return { events, dispatch };
}

function taskStarted(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: "system",
    subtype: "task_started",
    task_id: "task-1",
    tool_use_id: "toolu_1",
    description: "investigate the bug",
    session_id: "sess-1",
    ...over,
  };
}

function taskProgress(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: "system",
    subtype: "task_progress",
    task_id: "task-1",
    tool_use_id: "toolu_1",
    description: "investigate the bug",
    summary: "reading files",
    usage: { total_tokens: 1200, tool_uses: 3, duration_ms: 4500 },
    session_id: "sess-1",
    ...over,
  };
}

function taskNotification(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: "system",
    subtype: "task_notification",
    task_id: "task-1",
    tool_use_id: "toolu_1",
    status: "completed",
    summary: "all done",
    session_id: "sess-1",
    ...over,
  };
}

// Frames the test pushes, pulled by a query's for-await loop.
function feeder() {
  const queue: unknown[] = [];
  let wake: (() => void) | null = null;
  let end: Error | true | null = null;
  const settle = () => {
    wake?.();
    wake = null;
  };
  return {
    push(frame: unknown) {
      queue.push(frame);
      settle();
    },
    end() {
      end ??= true;
      settle();
    },
    fail(err: Error) {
      end ??= err;
      settle();
    },
    async *[Symbol.asyncIterator]() {
      for (;;) {
        if (queue.length) yield queue.shift();
        else if (end === true) return;
        else if (end) throw end;
        else await new Promise<void>((r) => (wake = r));
      }
    },
  };
}

interface FakeQuery {
  frames: ReturnType<typeof feeder>;
  options: Options;
  prompts: string[];
  closed: boolean;
}

// Stand-in for the SDK: one FakeQuery per CLI process the session starts.
// Aborting a query's signal fails it a little later, as the real process
// takes a moment to die.
function fakeClaude(): FakeQuery[] {
  const queries: FakeQuery[] = [];
  ClaudeSession.sdk = {
    query: ({ prompt, options = {} }) => {
      const q: FakeQuery = { frames: feeder(), options, prompts: [], closed: false };
      queries.push(q);
      void (async () => {
        for await (const m of prompt as AsyncIterable<SDKUserMessage>) {
          q.prompts.push(m.message.content as string);
        }
      })();
      options.abortController?.signal.addEventListener("abort", () => {
        setTimeout(() => q.frames.fail(new Error("Claude Code process aborted by user")), 10);
      });
      const query = {
        [Symbol.asyncIterator]: () => q.frames[Symbol.asyncIterator](),
        close: () => {
          q.closed = true;
          q.frames.end();
        },
        supportedCommands: () => Promise.resolve([]),
        stopTask: () => Promise.resolve(),
      };
      return query as unknown as Query;
    },
  };
  return queries;
}

const flush = async () => {
  for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r));
};
// Frames consumed and the workspace's deferred dequeue run.
const settle = async () => {
  await flush();
  await new Promise((r) => setTimeout(r, 5));
  await flush();
};

function claudeWorkspace() {
  const registry = new HostRegistry();
  registry.register(new LocalHost("local", "Local"));
  const ws = new Workspace("ws", "t", "p", "local", "/tmp", registry, {
    onNewMessage: () => {},
    onStreamEvent: () => {},
    onMessageDone: () => {},
  });
  const { id } = ws.addAgent("A", "claude-opus-5-5", "🤖", "#888", { backend: "claude" });
  const entry = ws.agents.get(id)!;
  const reply = (content: string) =>
    ws.messages.find((m) => m.kind === "agent" && m.content.startsWith(content))!;
  const card = (taskId: string) =>
    ws.messages
      .flatMap((m) => m.events ?? [])
      .find((e) => e.kind === "subagent_start" && e.subagent?.taskId === taskId)?.subagent;
  return { ws, entry, agentId: id, reply, card };
}

const frame = {
  delta: (text: string) => ({
    type: "stream_event",
    parent_tool_use_id: null,
    session_id: "sess-1",
    event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
  }),
  result: (over: Record<string, unknown> = {}) => ({
    type: "result",
    subtype: "success",
    result: "",
    num_turns: 1,
    session_id: "sess-1",
    ...over,
  }),
  toolUse: (
    id: string,
    name: string,
    input: Record<string, unknown>,
    parent: string | null = null,
  ) => ({
    type: "assistant",
    parent_tool_use_id: parent,
    session_id: "sess-1",
    message: { content: [{ type: "tool_use", id, name, input }] },
  }),
  toolResult: (id: string, content: unknown, parent: string | null = null) => ({
    type: "user",
    parent_tool_use_id: parent,
    session_id: "sess-1",
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content }] },
  }),
  background: (ids: string[], taskType = "local_bash") => ({
    type: "system",
    subtype: "background_tasks_changed",
    session_id: "sess-1",
    tasks: ids.map((task_id) => ({ task_id, task_type: taskType, description: task_id })),
  }),
};

// A turn that leaves a background shell running, in the order of fixture
// claude/bash-bg.
function backgroundShellTurn(q: FakeQuery): void {
  q.frames.push(frame.toolUse("toolu_bg", "Bash", { command: "sleep 60" }));
  q.frames.push(frame.background(["bt1"]));
  q.frames.push(
    taskStarted({
      task_id: "bt1",
      tool_use_id: "toolu_bg",
      task_type: "local_bash",
      is_backgrounded: true,
    }),
  );
  q.frames.push(frame.toolResult("toolu_bg", "Command running in background with ID: bt1"));
  q.frames.push(frame.delta("started"));
  q.frames.push(frame.result());
}

// What the CLI answers a ScheduleWakeup call with (snap fixture
// claude/wakeup-interrupt); the wake-up counts from this.
const scheduled = (id: string, seconds = 60) =>
  frame.toolResult(
    id,
    `Next wakeup scheduled for 12:00:00 (in ${seconds}s). Nothing more to do this turn — the harness re-invokes you when the wakeup fires or a task-notification arrives.`,
  );

function sleepingTurn(q: FakeQuery): void {
  q.frames.push(frame.toolUse("w", "ScheduleWakeup", { delaySeconds: 600 }));
  q.frames.push(scheduled("w", 600));
  q.frames.push(frame.result());
}

describe("task_started → subagent classification", () => {
  it("opens the card when a running command is moved to the background later", () => {
    const { events, dispatch } = makeSession();
    dispatch(taskStarted({ task_type: "local_bash", is_backgrounded: false }));
    expect(events).toHaveLength(0);
    dispatch({
      type: "system",
      subtype: "background_tasks_changed",
      session_id: "s",
      tasks: [{ task_id: "task-1", task_type: "local_bash", description: "investigate the bug" }],
    });
    expect(events.map((e) => e.kind)).toEqual(["subagent_start"]);
    expect(events[0].subagent?.agentType).toBe("shell");
    // Idempotent: the level signal repeats, the card does not.
    dispatch({
      type: "system",
      subtype: "task_updated",
      session_id: "s",
      task_id: "task-1",
      patch: { is_backgrounded: true },
    });
    expect(events).toHaveLength(1);
  });

  it("times a command moved to the background from its call, not from its late task frame", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(0);
      const { events, dispatch } = makeSession();
      dispatch({
        type: "assistant",
        session_id: "s",
        parent_tool_use_id: null,
        message: {
          content: [
            { type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "sleep 60" } },
          ],
        },
      });
      // The CLI announces a foreground command's task only once it has run
      // a few seconds (snap fixture claude/bash-long).
      vi.setSystemTime(3000);
      dispatch(taskStarted({ task_type: "local_bash", is_backgrounded: false }));
      vi.setSystemTime(20_000);
      dispatch({
        type: "system",
        subtype: "task_updated",
        session_id: "s",
        task_id: "task-1",
        patch: { is_backgrounded: true },
      });
      vi.setSystemTime(60_000);
      dispatch(taskNotification({ status: "completed" }));
      const done = events.find((e) => e.kind === "subagent_done")!;
      expect(done.subagent?.durationMs).toBe(60_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it("renders a local_workflow task as a workflow card", () => {
    const { events, dispatch } = makeSession();
    dispatch(taskStarted({ task_type: "local_workflow", workflow_name: "review" }));

    expect(events).toHaveLength(1);
    expect(events[0].subagent?.agentType).toBe("workflow");
  });

  it("hides skip_transcript housekeeping tasks", () => {
    const { events, dispatch } = makeSession();
    dispatch(
      taskStarted({ task_type: "local_agent", subagent_type: "Explore", skip_transcript: true }),
    );

    expect(events).toHaveLength(0);
  });

  it("falls back to subagent_type presence when task_type is absent (older SDKs)", () => {
    const { events, dispatch } = makeSession();
    dispatch(taskStarted({ subagent_type: "general-purpose" }));
    dispatch(taskStarted({ task_id: "task-2", tool_use_id: "toolu_2" }));

    // Untyped and not backgrounded: an ordinary tool call, no card.
    expect(events).toHaveLength(1);
    expect(events[0].kind).toBe("subagent_start");
    expect(events[0].subagent?.taskId).toBe("task-1");
    expect(events[0].subagent?.agentType).toBe("general-purpose");
  });

  it("ignores progress/notification for tasks never registered as subagents", () => {
    const { events, dispatch } = makeSession();
    dispatch(taskProgress({ task_id: "unknown" }));
    dispatch(taskNotification({ task_id: "unknown" }));

    expect(events).toHaveLength(0);
  });
});

describe("subagent lifecycle", () => {
  it("drops progress for a task after its notification", () => {
    const { events, dispatch } = makeSession();
    dispatch(taskStarted({ task_type: "local_agent", subagent_type: "Explore" }));
    dispatch(taskNotification());
    dispatch(taskProgress());
    expect(events.map((e) => e.kind)).toEqual(["subagent_start", "subagent_done"]);
  });

  it("routes a subagent's backgrounded shell task as a card inside its card", () => {
    const { events, dispatch } = makeSession();
    dispatch(taskStarted({ task_type: "local_agent", subagent_type: "general-purpose" }));
    dispatch({
      type: "assistant",
      parent_tool_use_id: "toolu_1",
      message: {
        role: "assistant",
        content: [{ type: "tool_use", id: "toolu_bash", name: "Bash", input: {} }],
      },
      session_id: "sess-1",
    });
    dispatch(
      taskStarted({
        task_id: "task-bash",
        tool_use_id: "toolu_bash",
        task_type: "local_bash",
        is_backgrounded: true,
      }),
    );

    const nestedShell = events[events.length - 1];
    expect(nestedShell.kind).toBe("subagent_progress");
    expect(nestedShell.subagent?.taskId).toBe("task-1");
    expect(nestedShell.subagent?._innerEvent?.kind).toBe("subagent_start");
    expect(nestedShell.subagent?._innerEvent?.subagent?.taskId).toBe("task-bash");
    expect(nestedShell.subagent?._innerEvent?.subagent?.agentType).toBe("shell");
  });
});

describe("rate limit surfacing", () => {
  // As the CLI sends them (snap fixture claude/usage-limit): the limit's
  // state when it changes, and the API-error message ending each refused turn.
  const rateLimitEvent = (info: Record<string, unknown>) => ({
    type: "rate_limit_event",
    rate_limit_info: info,
    session_id: "sess-1",
  });
  const refusal = (text = "You've hit your session limit · resets 1:50am (Asia/Shanghai)") => ({
    type: "assistant",
    message: { content: [{ type: "text", text }] },
    parent_tool_use_id: null,
    error: "rate_limit",
    session_id: "sess-1",
  });
  const refusedResult = {
    type: "result",
    subtype: "success",
    is_error: true,
    result: "You've hit your session limit",
    session_id: "sess-1",
  };
  const fiveHour = { status: "rejected", rateLimitType: "five_hour", resetsAt: 1_800_000_000 };

  function watch() {
    const session = new ClaudeSession({ cwd: "/tmp" });
    const priv = session as unknown as {
      handleSDKMessage(m: unknown): void;
      inputController: unknown;
      pushMessage(m: string): void;
    };
    priv.inputController = { push() {}, end() {} };
    const errors: string[] = [];
    const signals: Array<{ rateLimitType?: string; resetsAt?: number }> = [];
    session.on("event", (e: StreamEvent) => {
      if (e.kind === "error") errors.push(e.content);
    });
    session.on("rateLimit", (info: { rateLimitType?: string; resetsAt?: number }) =>
      signals.push(info),
    );
    return {
      errors,
      signals,
      dispatch: (m: unknown) => priv.handleSDKMessage(m),
      push: (m: string) => priv.pushMessage(m),
    };
  }

  it("reports a turn the usage limit refuses: an error, and the limit with its type and reset", () => {
    const { errors, signals, dispatch, push } = watch();
    push("first");
    dispatch(rateLimitEvent(fiveHour));
    // The limit's state ends no turn by itself.
    expect(errors).toEqual([]);
    dispatch(refusal());
    expect(errors).toEqual([expect.stringContaining("Usage limit reached (five-hour). Resets at")]);
    expect(signals).toEqual([{ rateLimitType: "five_hour", resetsAt: 1_800_000_000 }]);
  });

  it("reports each refused turn, one the CLI sends no rate_limit_event for too", () => {
    const { errors, signals, dispatch, push } = watch();
    push("first");
    dispatch(rateLimitEvent(fiveHour));
    dispatch(refusal());
    dispatch(refusedResult);
    // A wake-up while the limit stands: only its refusal.
    dispatch(refusal());
    dispatch(refusedResult);
    expect(errors).toHaveLength(2);
    expect(signals).toHaveLength(2);
    expect(signals[1]).toEqual({ rateLimitType: "five_hour", resetsAt: 1_800_000_000 });
  });

  it("takes a 429 with no usage limit standing for a plain error", () => {
    const { errors, signals, dispatch, push } = watch();
    // The CLI marks any 429 a rate_limit: throttling, load.
    const busy = "API Error: Server is temporarily limiting requests (not your usage limit)";
    push("first");
    dispatch(refusal(busy));
    // A limit that has lifted stands no more.
    dispatch(rateLimitEvent(fiveHour));
    dispatch(rateLimitEvent({ status: "allowed", rateLimitType: "five_hour" }));
    dispatch(refusal(busy));
    expect(errors).toEqual([busy, busy]);
    expect(signals).toEqual([]);
  });

  it("stays silent for allowed statuses", () => {
    const { events, dispatch } = makeSession();
    dispatch(rateLimitEvent({ status: "allowed", rateLimitType: "five_hour" }));
    dispatch(rateLimitEvent({ status: "allowed_warning", rateLimitType: "five_hour" }));
    expect(events).toHaveLength(0);
  });

  it("joins the errors array on result errors instead of 'Unknown error'", () => {
    const { events, dispatch } = makeSession();
    dispatch({
      type: "result",
      subtype: "error_during_execution",
      errors: ["Usage limit exceeded", "second detail"],
      session_id: "sess-1",
    });

    const err = events.find((e) => e.kind === "error");
    expect(err?.content).toContain("Usage limit exceeded");
    expect(err?.content).toContain("second detail");
  });

  it("falls back to the subtype when a result error carries no message", () => {
    const { events, dispatch } = makeSession();
    dispatch({ type: "result", subtype: "error_max_turns", errors: [], session_id: "sess-1" });
    const err = events.find((e) => e.kind === "error");
    expect(err?.content).toContain("error_max_turns");
  });
});

describe("setProviderEnv", () => {
  it("updates the session config without disturbing an unstarted session", () => {
    const session = new ClaudeSession({ cwd: "/tmp" });
    session.setProviderEnv({ CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-x" });
    expect(session.config.providerEnv?.CLAUDE_CODE_OAUTH_TOKEN).toBe("sk-ant-oat01-x");
    session.setProviderEnv(undefined);
    expect(session.config.providerEnv).toBeUndefined();
  });
});

describe("CLI banners and activity", () => {
  const sys = (subtype: string, over: Record<string, unknown> = {}) => ({
    type: "system",
    subtype,
    session_id: "sess-1",
    ...over,
  });

  function makeSessionWithChannels() {
    const base = makeSession();
    const session = new ClaudeSession({ cwd: "/tmp" });
    const events: StreamEvent[] = [];
    const activity: Array<string | null> = [];
    const unhandled: unknown[] = [];
    session.on("event", (e: StreamEvent) => events.push(e));
    session.on("activity", (a: string | null) => activity.push(a));
    session.on("unhandled", (m: unknown) => unhandled.push(m));
    const dispatch = (msg: unknown) =>
      (session as unknown as { handleSDKMessage(m: unknown): void }).handleSDKMessage(msg);
    void base;
    return { events, activity, unhandled, dispatch };
  }

  it("renders slash-command output as reply text", () => {
    const { events, dispatch } = makeSessionWithChannels();
    dispatch(sys("local_command_output", { content: "Total cost: $0.12" }));
    expect(events).toEqual([{ kind: "text_delta", content: "Total cost: $0.12" }]);
  });

  it("maps informational/notification banners to notice events with a level", () => {
    const { events, dispatch } = makeSessionWithChannels();
    dispatch(sys("informational", { content: "hook said no", level: "warning" }));
    dispatch(
      sys("informational", { content: "stopping", level: "info", prevent_continuation: true }),
    );
    dispatch(sys("notification", { text: "heads up", priority: "immediate", key: "k" }));
    dispatch(sys("notification", { text: "fyi", priority: "low", key: "k2" }));
    dispatch(sys("informational", { content: "   ", level: "info" }));
    expect(events.map((e) => [e.kind, e.level, e.content])).toEqual([
      ["notice", "warning", "hook said no"],
      ["notice", "warning", "stopping"],
      ["notice", "warning", "heads up"],
      ["notice", "notice", "fyi"],
    ]);
  });

  it("surfaces API retries as a retry event and an activity label", () => {
    const { events, activity, dispatch } = makeSessionWithChannels();
    dispatch(
      sys("api_retry", {
        attempt: 2,
        max_retries: 10,
        retry_delay_ms: 5000,
        error_status: 529,
        error: "overloaded",
      }),
    );
    expect(events[0].kind).toBe("retry");
    expect(events[0].content).toContain("2/10");
    expect(events[0].content).toContain("529");
    expect(events[0].content).toContain("overloaded");
    expect(activity).toEqual(["retrying (2/10)"]);
  });

  it("drops a retry's label once the model answers, and a long call's once it returns", () => {
    const { activity, dispatch } = makeSessionWithChannels();
    dispatch(sys("api_retry", { attempt: 1, max_retries: 10, retry_delay_ms: 1000 }));
    // A subagent's output is not the main agent's retry succeeding.
    dispatch({
      type: "stream_event",
      parent_tool_use_id: "toolu_task",
      session_id: "sess-1",
      event: { type: "message_start", message: {} },
    });
    expect(activity).toEqual(["retrying (1/10)"]);
    dispatch({
      type: "stream_event",
      parent_tool_use_id: null,
      session_id: "sess-1",
      event: { type: "message_start", message: {} },
    });
    expect(activity).toEqual(["retrying (1/10)", null]);
    dispatch({
      type: "tool_progress",
      tool_use_id: "t1",
      tool_name: "Bash",
      parent_tool_use_id: null,
      elapsed_time_seconds: 42,
      session_id: "sess-1",
    });
    dispatch({
      type: "user",
      parent_tool_use_id: null,
      session_id: "sess-1",
      message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "done" }] },
    });
    expect(activity).toEqual(["retrying (1/10)", null, "Bash · 42s", null]);
  });

  it("tracks compaction as activity and reports a failed compact", () => {
    const { events, activity, dispatch } = makeSessionWithChannels();
    dispatch(sys("status", { status: "compacting" }));
    dispatch(sys("status", { status: null, compact_result: "failed", compact_error: "too big" }));
    expect(activity).toEqual(["compacting context", null]);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ kind: "notice", level: "warning" });
    expect(events[0].content).toContain("too big");
  });

  it("reports permission denials with the tool name and reason", () => {
    const { events, dispatch } = makeSessionWithChannels();
    dispatch(
      sys("permission_denied", {
        tool_name: "Bash",
        tool_use_id: "toolu_9",
        decision_reason_type: "rule",
        decision_reason: "rm -rf is blocked",
      }),
    );
    expect(events[0]).toMatchObject({ kind: "notice", level: "warning", toolUseId: "toolu_9" });
    expect(events[0].content).toContain("Bash");
    expect(events[0].content).toContain("rm -rf is blocked");
  });

  it("shows hooks as activity and only reports failed ones", () => {
    const { events, activity, dispatch } = makeSessionWithChannels();
    dispatch(sys("hook_started", { hook_id: "h1", hook_name: "lint", hook_event: "PostToolUse" }));
    dispatch(
      sys("hook_response", {
        hook_id: "h1",
        hook_name: "lint",
        hook_event: "PostToolUse",
        outcome: "success",
        output: "",
        stdout: "",
        stderr: "",
      }),
    );
    dispatch(sys("hook_started", { hook_id: "h2", hook_name: "fmt", hook_event: "Stop" }));
    dispatch(
      sys("hook_response", {
        hook_id: "h2",
        hook_name: "fmt",
        hook_event: "Stop",
        outcome: "error",
        output: "",
        stdout: "",
        stderr: "prettier not found",
      }),
    );
    expect(activity).toEqual(["hook: lint", null, "hook: fmt", null]);
    expect(events).toHaveLength(1);
    expect(events[0].content).toContain("fmt");
    expect(events[0].content).toContain("prettier not found");
  });

  it("turns long tool calls into an activity label, ignoring subagent progress", () => {
    const { activity, dispatch } = makeSessionWithChannels();
    dispatch({
      type: "tool_progress",
      tool_use_id: "t1",
      tool_name: "Bash",
      parent_tool_use_id: null,
      elapsed_time_seconds: 42.4,
      session_id: "sess-1",
    });
    dispatch({
      type: "tool_progress",
      tool_use_id: "t2",
      tool_name: "Read",
      parent_tool_use_id: "toolu_task",
      elapsed_time_seconds: 3,
      session_id: "sess-1",
    });
    expect(activity).toEqual(["Bash · 42s"]);
  });

  it("clears activity when the turn ends", () => {
    const { activity, dispatch } = makeSessionWithChannels();
    dispatch(sys("status", { status: "compacting" }));
    dispatch({ type: "result", subtype: "success", result: "", session_id: "sess-1" });
    expect(activity).toEqual(["compacting context", null]);
  });

  it("reports auth problems and conversation resets", () => {
    const { events, dispatch } = makeSessionWithChannels();
    dispatch({ type: "auth_status", isAuthenticating: false, output: [], error: "token expired" });
    dispatch({ type: "conversation_reset", new_conversation_id: "new-id", session_id: "old" });
    // Non-fatal: the CLI re-authenticates and continues, so a banner.
    expect(events[0]).toMatchObject({ kind: "notice", level: "error" });
    expect(events[0].content).toContain("token expired");
    expect(events[1]).toMatchObject({ kind: "notice" });
  });

  it("routes unknown messages to the unhandled channel, and stays quiet on housekeeping", () => {
    const { events, unhandled, dispatch } = makeSessionWithChannels();
    dispatch({ type: "keep_alive" });
    dispatch(sys("background_tasks_changed", { tasks: [] }));
    dispatch(sys("some_future_subtype", { foo: 1 }));
    dispatch({ type: "brand_new_type", session_id: "sess-1" });
    expect(events).toHaveLength(0);
    expect(
      unhandled.map(
        (m) => (m as { type: string; subtype?: string }).subtype ?? (m as { type: string }).type,
      ),
    ).toEqual(["some_future_subtype", "brand_new_type"]);
  });
});

describe("subagent output arriving before task_started", () => {
  it("parks nested blocks and replays them once the task registers", () => {
    const { events, dispatch } = makeSession();
    // The Task tool's inner assistant turn shows up first...
    dispatch({
      type: "assistant",
      session_id: "sess-1",
      parent_tool_use_id: "toolu_1",
      message: {
        content: [
          { type: "text", text: "looking around" },
          { type: "tool_use", id: "inner_1", name: "Read", input: { file_path: "/x" } },
        ],
      },
    });
    dispatch({
      type: "user",
      session_id: "sess-1",
      parent_tool_use_id: "toolu_1",
      message: { content: [{ type: "tool_result", tool_use_id: "inner_1", content: "file body" }] },
    });
    expect(events).toHaveLength(0);

    // ...then the task announces itself.
    dispatch(taskStarted({ task_type: "local_agent", subagent_type: "Explore" }));

    expect(events.map((e) => e.kind)).toEqual([
      "subagent_start",
      "subagent_progress",
      "subagent_progress",
      "subagent_progress",
    ]);
    const inner = events.slice(1).map((e) => e.subagent?._innerEvent);
    expect(inner.map((i) => i?.kind)).toEqual(["text", "tool_use", "tool_result"]);
    expect(inner[1]).toMatchObject({ toolName: "Read", toolUseId: "inner_1" });
    expect(events.every((e) => e.subagent?.taskId === "task-1")).toBe(true);
  });

  it("nests the background shell of a parked tool call in its card", () => {
    const { events, dispatch } = makeSession();
    dispatch(frame.toolUse("toolu_bash", "Bash", { command: "sleep 5" }, "toolu_1"));
    dispatch(taskStarted({ task_type: "local_agent", subagent_type: "Explore" }));
    dispatch(
      taskStarted({
        task_id: "bsh",
        tool_use_id: "toolu_bash",
        task_type: "local_bash",
        is_backgrounded: true,
      }),
    );
    const shell = events.at(-1)!;
    expect(shell).toMatchObject({ kind: "subagent_progress", subagent: { taskId: "task-1" } });
    expect(shell.subagent!._innerEvent).toMatchObject({
      kind: "subagent_start",
      subagent: { taskId: "bsh" },
    });
  });

  it("drops parked output when the turn ends without a matching task", () => {
    const { events, dispatch } = makeSession();
    dispatch({
      type: "assistant",
      session_id: "sess-1",
      parent_tool_use_id: "toolu_orphan",
      message: { content: [{ type: "text", text: "lost" }] },
    });
    dispatch({ type: "result", subtype: "success", result: "", session_id: "sess-1" });
    dispatch(taskStarted({ task_type: "local_agent", tool_use_id: "toolu_orphan" }));
    expect(events.map((e) => e.kind)).toEqual(["result", "subagent_start"]);
  });
});

// A finished agent sent a message is announced again with the SendMessage
// call's id; its own frames keep the Agent call's (fixture
// claude/resumed-agent-bg).
describe("agents resumed by SendMessage", () => {
  const agent = (over: Record<string, unknown>) =>
    taskStarted({
      task_type: "local_agent",
      subagent_type: "general-purpose",
      task_id: "T",
      ...over,
    });
  const text = (t: string, parent: string) => ({
    type: "assistant",
    session_id: "sess-1",
    parent_tool_use_id: parent,
    message: { content: [{ type: "text", text: t }] },
  });
  const inner = (e?: StreamEvent) => e?.subagent?._innerEvent;

  it("replays frames parked under the Agent call's id once the resumed run is announced", () => {
    const { events, dispatch } = makeSession();
    dispatch(agent({ tool_use_id: "toolu_A" }));
    dispatch(taskNotification({ task_id: "T", tool_use_id: "toolu_A" }));
    events.length = 0;
    dispatch(text("resumed early", "toolu_A"));
    expect(events).toHaveLength(0);
    dispatch(agent({ tool_use_id: "toolu_S" }));
    expect(events.map((e) => e.kind)).toEqual(["subagent_start", "subagent_progress"]);
    expect(events[0].toolUseId).toBe("toolu_S");
    expect(inner(events[1])).toMatchObject({ kind: "text", content: "resumed early" });
  });

  it("nests the shell of a tool call that came before the resumed run was announced", () => {
    const { events, dispatch } = makeSession();
    dispatch(agent({ tool_use_id: "toolu_A" }));
    dispatch(taskNotification({ task_id: "T", tool_use_id: "toolu_A" }));
    events.length = 0;
    dispatch(frame.toolUse("toolu_bash", "Bash", { command: "sleep 5" }, "toolu_A"));
    dispatch(agent({ tool_use_id: "toolu_S" }));
    dispatch(
      taskStarted({
        task_id: "bsh",
        tool_use_id: "toolu_bash",
        task_type: "local_bash",
        is_backgrounded: true,
      }),
    );
    const shell = events.at(-1)!;
    expect(shell).toMatchObject({ kind: "subagent_progress", subagent: { taskId: "T" } });
    expect(inner(shell)?.subagent?.taskId).toBe("bsh");
  });

  it("routes an agent resumed twice and forgets both of its ids at each end", () => {
    const { events, dispatch } = makeSession();
    dispatch(agent({ tool_use_id: "toolu_A" }));
    dispatch(taskNotification({ task_id: "T", tool_use_id: "toolu_A" }));
    for (const send of ["toolu_S1", "toolu_S2"]) {
      events.length = 0;
      dispatch(agent({ tool_use_id: send }));
      dispatch(text(`run ${send}`, "toolu_A"));
      dispatch(taskNotification({ task_id: "T", tool_use_id: send }));
      expect(events.map((e) => e.kind)).toEqual([
        "subagent_start",
        "subagent_progress",
        "subagent_done",
      ]);
      expect(inner(events[1])?.content).toBe(`run ${send}`);
    }
    events.length = 0;
    dispatch(text("after the end", "toolu_A"));
    expect(events).toHaveLength(0);
  });

  it("wraps a depth-2 agent resumed by its parent under both cards", () => {
    const { events, dispatch } = makeSession();
    dispatch(agent({ task_id: "P", tool_use_id: "toolu_P" }));
    dispatch(frame.toolUse("toolu_C", "Agent", { prompt: "child" }, "toolu_P"));
    dispatch(agent({ task_id: "C", tool_use_id: "toolu_C" }));
    dispatch(taskNotification({ task_id: "C", tool_use_id: "toolu_C" }));
    dispatch(frame.toolUse("toolu_S", "SendMessage", { to: "C" }, "toolu_P"));
    events.length = 0;
    dispatch(agent({ task_id: "C", tool_use_id: "toolu_S" }));
    dispatch(frame.toolUse("toolu_bash", "Bash", { command: "sleep 5" }, "toolu_C"));
    dispatch(
      taskStarted({
        task_id: "bsh",
        tool_use_id: "toolu_bash",
        task_type: "local_bash",
        is_backgrounded: true,
      }),
    );
    expect(events.every((e) => e.kind === "subagent_progress" && e.subagent?.taskId === "P")).toBe(
      true,
    );
    expect(events.map((e) => inner(e)?.subagent?.taskId)).toEqual(["C", "C", "C"]);
    expect(inner(inner(events[1]))?.kind).toBe("tool_use");
    expect(inner(inner(events[2]))).toMatchObject({
      kind: "subagent_start",
      subagent: { taskId: "bsh" },
    });
  });
});

describe("context usage and wake-ups", () => {
  it("reports context occupancy on the result event from the last call + modelUsage", () => {
    const session = new ClaudeSession({ cwd: "/tmp", model: "claude-fable-5-1[1m]" });
    const events: StreamEvent[] = [];
    session.on("event", (e: StreamEvent) => events.push(e));
    const dispatch = (m: unknown) =>
      (session as unknown as { handleSDKMessage(m: unknown): void }).handleSDKMessage(m);
    dispatch({
      type: "assistant",
      parent_tool_use_id: null,
      message: {
        role: "assistant",
        content: [],
        usage: {
          input_tokens: 4000,
          cache_read_input_tokens: 80000,
          cache_creation_input_tokens: 0,
        },
      },
    });
    dispatch({
      type: "result",
      subtype: "success",
      result: "ok",
      session_id: "s",
      // Turn total across calls: larger than any single request.
      usage: {
        input_tokens: 9000,
        cache_read_input_tokens: 200000,
        cache_creation_input_tokens: 0,
      },
      modelUsage: {
        "claude-fable-5-1": { contextWindow: 1000000, inputTokens: 1, outputTokens: 1 },
      },
    });
    expect(events.find((e) => e.kind === "result")).toMatchObject({
      kind: "result",
      context: { tokens: 84000, window: 1000000 },
    });
  });

  it("omits context when the window is unknown", () => {
    const { events, dispatch } = makeSession();
    dispatch({
      type: "result",
      subtype: "success",
      result: "",
      session_id: "s",
      usage: { input_tokens: 5 },
    });
    expect(events[0].context).toBeUndefined();
  });

  it("emits live context after each main-loop call and ignores subagent calls", () => {
    const session = new ClaudeSession({ cwd: "/tmp", model: "claude-opus-5-5" });
    const contexts: Array<{ tokens: number; window: number }> = [];
    session.on("context", (c: { tokens: number; window: number }) => contexts.push(c));
    const dispatch = (m: unknown) =>
      (session as unknown as { handleSDKMessage(m: unknown): void }).handleSDKMessage(m);

    // Step 1 starts: message_start emits live context immediately.
    dispatch({
      type: "stream_event",
      parent_tool_use_id: null,
      event: {
        type: "message_start",
        message: {
          model: "claude-opus-5-5",
          usage: {
            input_tokens: 100,
            cache_read_input_tokens: 20_000,
            cache_creation_input_tokens: 4_900,
          },
        },
      },
    });
    // Subagent calls must not overwrite the main loop's context.
    dispatch({
      type: "stream_event",
      parent_tool_use_id: "toolu_sub",
      event: {
        type: "message_start",
        message: { usage: { input_tokens: 999_999 } },
      },
    });
    // Step 2 starts: context grew after tool result.
    dispatch({
      type: "stream_event",
      parent_tool_use_id: null,
      event: {
        type: "message_start",
        message: {
          model: "claude-opus-5-5",
          usage: {
            input_tokens: 200,
            cache_read_input_tokens: 25_000,
            cache_creation_input_tokens: 1_800,
          },
        },
      },
    });
    expect(contexts).toEqual([
      { tokens: 25_000, window: 1_000_000 },
      { tokens: 27_000, window: 1_000_000 },
    ]);
  });

  it("learns contextWindow from modelUsage for models outside presets on later turns", () => {
    const session = new ClaudeSession({ cwd: "/tmp", model: "claude-sonnet-5" });
    const contexts: Array<{ tokens: number; window: number }> = [];
    session.on("context", (c: { tokens: number; window: number }) => contexts.push(c));
    const dispatch = (m: unknown) =>
      (session as unknown as { handleSDKMessage(m: unknown): void }).handleSDKMessage(m);

    dispatch({
      type: "assistant",
      parent_tool_use_id: null,
      message: { role: "assistant", content: [], usage: { input_tokens: 12_000 } },
    });
    expect(contexts).toEqual([]);
    dispatch({
      type: "result",
      subtype: "success",
      result: "ok",
      session_id: "s",
      modelUsage: { "claude-sonnet-5": { contextWindow: 1_000_000 } },
    });
    // Turn 2 streams live using the cached window.
    dispatch({
      type: "stream_event",
      parent_tool_use_id: null,
      event: {
        type: "message_start",
        message: { usage: { input_tokens: 15_500 } },
      },
    });
    expect(contexts).toEqual([{ tokens: 15_500, window: 1_000_000 }]);

    // Switching models clears the cached window.
    session.setModel("claude-unknown-future", undefined, false);
    dispatch({
      type: "stream_event",
      parent_tool_use_id: null,
      event: { type: "message_start", message: { usage: { input_tokens: 18_000 } } },
    });
    expect(contexts).toHaveLength(1);
  });

  it("renders a CLI-originated user turn (wake-up) as a wakeup notice, not our own echo", () => {
    const session = new ClaudeSession({ cwd: "/tmp" });
    const events: StreamEvent[] = [];
    session.on("event", (e: StreamEvent) => events.push(e));
    const s = session as unknown as {
      handleSDKMessage(m: unknown): void;
      lastPushed: string | null;
    };
    s.lastPushed = "watch CI";
    s.handleSDKMessage({
      type: "user",
      session_id: "s",
      parent_tool_use_id: null,
      message: { role: "user", content: "watch CI" },
    });
    s.handleSDKMessage({
      type: "user",
      session_id: "s",
      parent_tool_use_id: null,
      message: {
        role: "user",
        content: [{ type: "text", text: "Scheduled wake-up: check the deploy" }],
      },
    });
    s.handleSDKMessage({
      type: "user",
      session_id: "s",
      parent_tool_use_id: null,
      isReplay: true,
      message: { role: "user", content: "replayed" },
    });
    expect(events).toEqual([
      { kind: "notice", level: "wakeup", content: "Scheduled wake-up: check the deploy" },
    ]);
    expect(session.isRunning).toBe(true);
  });

  it("formats ScheduleWakeup calls as a readable schedule line", () => {
    const { events, dispatch } = makeSession();
    const call = (input: Record<string, unknown>, id: string) =>
      dispatch({
        type: "assistant",
        session_id: "s",
        parent_tool_use_id: null,
        message: { content: [{ type: "tool_use", id, name: "ScheduleWakeup", input }] },
      });
    call({ delaySeconds: 480, reason: "watching CI", prompt: "check CI\nfix if red" }, "t1");
    dispatch(scheduled("t1", 480));
    call({ delaySeconds: 5400, noop: true, reason: "quiet" }, "t2");
    dispatch(scheduled("t2", 5400));
    call({ stop: true }, "t3");
    dispatch(frame.toolResult("t3", "Loop stopped."));
    const calls = events.filter((e) => e.kind === "tool_use");
    expect(calls[0].toolName).toBe("ScheduleWakeup");
    expect(calls[0].content).toBe(
      "**ScheduleWakeup** in 8m — watching CI\n\n> check CI\n> fix if red",
    );
    expect(calls[1].content).toBe("**ScheduleWakeup** in 1.5h (no change) — quiet");
    expect(calls[2].content).toBe("**ScheduleWakeup** stop — loop ended");
    // Each call is also announced as a schedule banner.
    expect(events.filter((e) => e.level === "schedule")).toHaveLength(3);
  });

  it("formats the panel's own tools by what they do", () => {
    const { events, dispatch } = makeSession();
    const call = (name: string, input: Record<string, unknown>, id: string) =>
      dispatch({
        type: "assistant",
        session_id: "s",
        parent_tool_use_id: null,
        message: { content: [{ type: "tool_use", id, name: `mcp__panel__${name}`, input }] },
      });
    call("start_session", { title: "modules", cwd: "wt", task: "do it\nthen test" }, "t1");
    call("update_objective", { id: "obj-001", status: "done" }, "t2");
    call("project_status", {}, "t3");
    const calls = events.filter((e) => e.kind === "tool_use");
    expect(calls[0].toolName).toBe("mcp__panel__start_session");
    expect(calls.map((e) => e.content)).toEqual([
      "**start_session** modules in `wt`\n\n> do it\n> then test",
      "**update_objective** obj-001 → done",
      "**project_status**",
    ]);
  });
});

describe("self-initiated turns", () => {
  const assistantText = (text: string) => ({
    type: "assistant",
    session_id: "s",
    parent_tool_use_id: null,
    message: { content: [{ type: "text", text }] },
  });

  it("shows a slash command the CLI expanded as a skill notice, not a wake-up", () => {
    const session = new ClaudeSession({ cwd: "/tmp" });
    const events: StreamEvent[] = [];
    session.on("event", (e: StreamEvent) => events.push(e));
    const s = session as unknown as {
      handleSDKMessage(m: unknown): void;
      lastPushed: string | null;
      expectingTurn: boolean;
      processing: boolean;
      awaitingFirstOutput: boolean;
    };
    // As after pushMessage(): our prompt is out, processing, nothing back yet.
    s.lastPushed = "/codex review the diff";
    s.expectingTurn = true;
    s.processing = true;
    s.awaitingFirstOutput = true;
    s.handleSDKMessage({
      type: "user",
      session_id: "s",
      parent_tool_use_id: null,
      message: {
        role: "user",
        content: [{ type: "text", text: "Base directory for this skill: /x\n# Codex Delegation" }],
      },
    });
    expect(events).toEqual([
      {
        kind: "notice",
        level: "skill",
        content: "Base directory for this skill: /x\n# Codex Delegation",
      },
    ]);
  });

  it("does not double-flag when the CLI also emits the injected prompt text", () => {
    const session = new ClaudeSession({ cwd: "/tmp" });
    const events: StreamEvent[] = [];
    session.on("event", (e: StreamEvent) => events.push(e));
    const s = session as unknown as { handleSDKMessage(m: unknown): void };
    s.handleSDKMessage({
      type: "user",
      session_id: "s",
      parent_tool_use_id: null,
      message: { role: "user", content: "wake-up text" },
    });
    s.handleSDKMessage(assistantText("AWAKE"));
    expect(events.filter((e) => e.level === "wakeup")).toHaveLength(1);
    expect(events[0].content).toBe("wake-up text");
  });
});

describe("scheduled wake-up banner and sleeping label", () => {
  it("announces the schedule as a banner and sleeps after the turn until the next one starts", () => {
    const { events, dispatch } = makeSession();
    dispatch({
      type: "assistant",
      session_id: "s",
      parent_tool_use_id: null,
      message: {
        content: [
          {
            type: "tool_use",
            id: "t1",
            name: "ScheduleWakeup",
            input: { delaySeconds: 480, reason: "watching CI", prompt: "check CI" },
          },
        ],
      },
    });
    expect(events.map((e) => e.kind)).toEqual(["tool_use"]);
    dispatch(scheduled("t1", 480));
    const banner = events.find((e) => e.level === "schedule")!;
    expect(banner.kind).toBe("notice");
    expect(banner.content).toMatch(/^Wake up in 8m \(\d{2}:\d{2}.*\) — watching CI\n\n> check CI$/);
    expect(events.map((e) => e.kind)).toEqual(["tool_use", "tool_result", "notice"]);
  });

  it("marks a tool result the tool reported as failed, in the session and in a subagent", () => {
    const { events, dispatch } = makeSession();
    const result = (id: string, isError: boolean, parent: string | null = null) => ({
      type: "user",
      parent_tool_use_id: parent,
      session_id: "s",
      message: {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: id, content: "No session ws-x", is_error: isError },
        ],
      },
    });
    dispatch(result("t1", true));
    dispatch(result("t2", false));
    const results = events.filter((e) => e.kind === "tool_result");
    expect(results.map((e) => e.isError)).toEqual([true, undefined]);
  });

  it("sets a sleeping activity after the result and clears it when the wake-up turn starts", () => {
    const session = new ClaudeSession({ cwd: "/tmp" });
    const s = session as unknown as { handleSDKMessage(m: unknown): void; expectingTurn: boolean };
    s.expectingTurn = true;
    const activity: Array<string | null> = [];
    session.on("activity", (a: string | null) => activity.push(a));
    s.handleSDKMessage({
      type: "assistant",
      session_id: "s",
      parent_tool_use_id: null,
      message: {
        content: [
          {
            type: "tool_use",
            id: "t1",
            name: "ScheduleWakeup",
            input: { delaySeconds: 60, reason: "r" },
          },
        ],
      },
    });
    s.handleSDKMessage(scheduled("t1"));
    s.handleSDKMessage({ type: "result", subtype: "success", result: "", session_id: "s" });
    expect(activity).toHaveLength(1);
    // Time only; the reason lives in the SCHEDULED banner.
    expect(activity[0]).toMatch(/^sleeping until \d{2}:\d{2}( [AP]M)?$/);
    // the wake-up turn
    s.handleSDKMessage({
      type: "assistant",
      session_id: "s",
      parent_tool_use_id: null,
      message: { content: [{ type: "text", text: "AWAKE" }] },
    });
    expect(activity[activity.length - 1]).toBeNull();
  });

  it("does not sleep after a stop", () => {
    const session = new ClaudeSession({ cwd: "/tmp" });
    const s = session as unknown as { handleSDKMessage(m: unknown): void; expectingTurn: boolean };
    s.expectingTurn = true;
    const events: StreamEvent[] = [];
    const activity: Array<string | null> = [];
    session.on("event", (e: StreamEvent) => events.push(e));
    session.on("activity", (a: string | null) => activity.push(a));
    s.handleSDKMessage({
      type: "assistant",
      session_id: "s",
      parent_tool_use_id: null,
      message: {
        content: [{ type: "tool_use", id: "t1", name: "ScheduleWakeup", input: { stop: true } }],
      },
    });
    s.handleSDKMessage(frame.toolResult("t1", "Loop stopped."));
    s.handleSDKMessage({ type: "result", subtype: "success", result: "", session_id: "s" });
    expect(events.find((e) => e.level === "schedule")!.content).toContain("Loop ended");
    expect(activity).toEqual([]);
  });

  it("keeps sleeping, with its label, after a turn the user starts while a wake-up is pending", async () => {
    const queries = fakeClaude();
    const session = new ClaudeSession({ cwd: "/tmp" });
    const activity: Array<string | null> = [];
    session.on("activity", (a: string | null) => activity.push(a));
    await session.send("loop");
    sleepingTurn(queries[0]);
    await flush();
    expect(session.runState).toBe("sleeping");
    const label = activity.at(-1);
    expect(label).toMatch(/^sleeping until /);

    await session.send("quick question");
    expect(session.runState).toBe("working");
    expect(activity.at(-1)).toBeNull();
    queries[0].frames.push(frame.delta("answer"));
    queries[0].frames.push(frame.result());
    await flush();
    expect(session.runState).toBe("sleeping");
    expect(activity.at(-1)).toBe(label);
  });
});

describe("run state", () => {
  const bg = (tasks: Array<{ id: string; desc?: string; ambient?: boolean }>) => ({
    type: "system",
    subtype: "background_tasks_changed",
    session_id: "s",
    tasks: tasks.map((t) => ({
      task_id: t.id,
      task_type: "local_agent",
      description: t.desc ?? "",
      ambient: t.ambient,
    })),
  });
  const text = (t: string) => ({
    type: "assistant",
    session_id: "s",
    parent_tool_use_id: null,
    message: { content: [{ type: "text", text: t }] },
  });
  const result = { type: "result", subtype: "success", result: "", session_id: "s" };

  function harness() {
    const session = new ClaudeSession({ cwd: "/tmp" });
    const states: string[] = [];
    const activity: Array<string | null> = [];
    session.on("runState", (s: string) => states.push(s));
    session.on("activity", (a: string | null) => activity.push(a));
    const s = session as unknown as {
      handleSDKMessage(m: unknown): void;
      expectingTurn: boolean;
      processing: boolean;
    };
    return { session, s, states, activity };
  }

  it("goes working → waiting while background tasks are live → idle when they finish", () => {
    const { session, s, states, activity } = harness();
    s.expectingTurn = true;
    s.handleSDKMessage(text("spawning"));
    s.handleSDKMessage(
      bg([
        { id: "t1", desc: "search the repo" },
        { id: "amb", ambient: true },
      ]),
    );
    s.handleSDKMessage(result);
    expect(session.runState).toBe("waiting");
    expect(activity.at(-1)).toBe("waiting on search the repo");
    expect(session.isRunning).toBe(false);
    // the subagent reports back and re-invokes the main agent
    s.handleSDKMessage(bg([]));
    expect(session.runState).toBe("idle");
    expect(activity.at(-1)).toBeNull();
    expect(states).toEqual(["working", "waiting", "idle"]);
  });

  it("prefers working over waiting, and sleeping only when nothing else is pending", () => {
    const { session, s } = harness();
    s.expectingTurn = true;
    s.handleSDKMessage({
      type: "assistant",
      session_id: "s",
      parent_tool_use_id: null,
      message: {
        content: [
          {
            type: "tool_use",
            id: "w",
            name: "ScheduleWakeup",
            input: { delaySeconds: 60, reason: "r" },
          },
        ],
      },
    });
    s.handleSDKMessage(scheduled("w"));
    s.handleSDKMessage(bg([{ id: "t1", desc: "bg" }]));
    expect(session.runState).toBe("working");
    s.handleSDKMessage(result);
    expect(session.runState).toBe("waiting");
    s.handleSDKMessage(bg([]));
    expect(session.runState).toBe("sleeping");
    s.handleSDKMessage(text("AWAKE"));
    expect(session.runState).toBe("working");
  });

  it("summarises several background tasks", () => {
    const { s, activity } = harness();
    s.expectingTurn = true;
    s.handleSDKMessage(text("go"));
    s.handleSDKMessage(
      bg([
        { id: "a", desc: "first" },
        { id: "b", desc: "second" },
      ]),
    );
    s.handleSDKMessage(result);
    expect(activity.at(-1)).toBe("waiting on 2 background tasks: first…");
  });
});

describe("per-turn status: context size and effort", () => {
  const assistant = (usage: Record<string, number>, parent: string | null = null) => ({
    type: "assistant",
    parent_tool_use_id: parent,
    message: { role: "assistant", content: [{ type: "text", text: "…" }], usage },
  });
  const result = (usage: Record<string, number>) => ({
    type: "result",
    subtype: "success",
    result: "done",
    usage,
    modelUsage: { "claude-fable-5-1": { contextWindow: 1_000_000 } },
  });

  it("carries the effort the CLI says it runs at when none was chosen", () => {
    const { events, dispatch } = makeSession();
    dispatch({
      type: "system",
      subtype: "init",
      session_id: "s",
      model: "claude-fable-5-1",
      effort: "high",
    });
    dispatch(
      assistant({ input_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }),
    );
    dispatch(result({ input_tokens: 10, output_tokens: 1 }));
    expect(events.find((e) => e.kind === "result")!.effort).toBe("high");
  });

  it("omits the context when no main-loop call carried usage", () => {
    const { events, dispatch } = makeSession();
    dispatch(result({ input_tokens: 10, output_tokens: 1 }));
    const res = events.find((e) => e.kind === "result")!;
    expect(res.context).toBeUndefined();
    expect(res.effort).toBeUndefined();
  });
});

describe("tool bodies", () => {
  it("fences a command holding its own ``` with a longer fence", () => {
    const { events, dispatch } = makeSession();
    const command = "cat > README.md <<'EOF'\n```sh\nmake\n```\nEOF";
    dispatch({
      type: "assistant",
      parent_tool_use_id: null,
      message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command } }] },
    });
    expect(events[0].content).toBe(`**Bash**\n\`\`\`\`bash\n${command}\n\`\`\`\``);
  });
});

describe("thinking: live view, block time, turn totals", () => {
  const partial = (event: Record<string, unknown>) => ({
    type: "stream_event",
    parent_tool_use_id: null,
    event,
  });
  const thinkingBlock = (text: string) => ({
    type: "assistant",
    parent_tool_use_id: null,
    message: { role: "assistant", content: [{ type: "thinking", thinking: text }] },
  });
  const messageDelta = (thinking: number) =>
    partial({
      type: "message_delta",
      usage: { output_tokens_details: { thinking_tokens: thinking } },
    });

  afterEach(() => vi.useRealTimers());

  it("opens the live view at block start, then times the finished block", () => {
    vi.useFakeTimers();
    const { events, dispatch } = makeSession();
    dispatch(partial({ type: "content_block_start", content_block: { type: "thinking" } }));
    expect(events).toEqual([{ kind: "thinking_delta", content: "" }]);
    vi.advanceTimersByTime(1500);
    dispatch(
      partial({ type: "content_block_delta", delta: { type: "thinking_delta", thinking: "Hm" } }),
    );
    vi.advanceTimersByTime(2500);
    dispatch(thinkingBlock("Hm"));
    expect(events.map((e) => e.kind)).toEqual(["thinking_delta", "thinking_delta", "thinking"]);
    expect(events[2]).toMatchObject({ content: "Hm", durationMs: 4000 });
  });

  it("sums thinking tokens and time over the turn's calls into the result", () => {
    vi.useFakeTimers();
    const { events, dispatch } = makeSession();
    for (const [ms, tokens] of [
      [1000, 9],
      [3000, 4],
    ]) {
      dispatch(partial({ type: "content_block_start", content_block: { type: "thinking" } }));
      vi.advanceTimersByTime(ms);
      dispatch(thinkingBlock("…"));
      dispatch(messageDelta(tokens));
    }
    dispatch(partial({ type: "message_delta", usage: { output_tokens: 3 } }));
    dispatch({ type: "result", subtype: "success", result: "done", usage: {} });
    expect(events.find((e) => e.kind === "result")!.thinking).toEqual({
      tokens: 13,
      durationMs: 4000,
    });
  });

  it("ends the live view of a block whose text is not returned, keeping nothing", () => {
    vi.useFakeTimers();
    const { events, dispatch } = makeSession();
    dispatch(partial({ type: "content_block_start", content_block: { type: "thinking" } }));
    vi.advanceTimersByTime(700);
    dispatch(thinkingBlock(""));
    expect(events).toEqual([
      { kind: "thinking_delta", content: "" },
      { kind: "thinking_delta", content: "", durationMs: 700 },
    ]);
  });

  it("reports a shown block's tokens when its call ends", () => {
    const { events, dispatch } = makeSession();
    dispatch(partial({ type: "message_start" }));
    dispatch(partial({ type: "content_block_start", content_block: { type: "thinking" } }));
    dispatch(thinkingBlock("Hm"));
    dispatch(messageDelta(42));
    // A call whose block text was not returned: nothing to attach to.
    dispatch(partial({ type: "message_start" }));
    dispatch(partial({ type: "content_block_start", content_block: { type: "thinking" } }));
    dispatch(thinkingBlock(""));
    dispatch(messageDelta(7));
    expect(events.filter((e) => e.kind === "thinking_tokens")).toEqual([
      { kind: "thinking_tokens", content: "", tokens: 42 },
    ]);
  });

  it("ignores subagent thinking and reports nothing for a turn without any", () => {
    const { events, dispatch } = makeSession();
    dispatch({ ...messageDelta(50), parent_tool_use_id: "toolu_sub" });
    dispatch({ type: "result", subtype: "success", result: "done", usage: {} });
    expect(events.find((e) => e.kind === "result")!.thinking).toBeUndefined();
  });
});

describe("background task list", () => {
  it("exposes live tasks with kind and start time and announces changes", () => {
    const session = new ClaudeSession({ cwd: "/tmp" });
    const changes: unknown[] = [];
    session.on("backgroundTasks", (l: unknown) => changes.push(l));
    const s = session as unknown as { handleSDKMessage(m: unknown): void };
    const before = Date.now();
    s.handleSDKMessage({
      type: "system",
      subtype: "background_tasks_changed",
      session_id: "s",
      tasks: [
        { task_id: "b1", task_type: "local_bash", description: "codex exec" },
        { task_id: "amb", task_type: "local_bash", description: "watcher", ambient: true },
      ],
    });
    expect(session.backgroundTaskList).toMatchObject([
      { id: "b1", type: "local_bash", description: "codex exec" },
    ]);
    expect(session.backgroundTaskList[0].since).toBeGreaterThanOrEqual(before);
    expect(session.runState).toBe("waiting");
    // Same membership again: no announcement, start time kept.
    const since = session.backgroundTaskList[0].since;
    s.handleSDKMessage({
      type: "system",
      subtype: "background_tasks_changed",
      session_id: "s",
      tasks: [{ task_id: "b1", task_type: "local_bash", description: "codex exec" }],
    });
    expect(changes).toHaveLength(1);
    expect(session.backgroundTaskList[0].since).toBe(since);
    s.handleSDKMessage({
      type: "system",
      subtype: "background_tasks_changed",
      session_id: "s",
      tasks: [],
    });
    expect(changes).toHaveLength(2);
    expect(session.backgroundTaskList).toEqual([]);
    expect(session.runState).toBe("idle");
  });

  it("backgroundTaskCheck marks main shell/monitor tasks checkable and skips agents and subagent-owned tasks", () => {
    const session = new ClaudeSession({ cwd: "/tmp" });
    const dispatch = (m: unknown) =>
      (session as unknown as { handleSDKMessage(msg: unknown): void }).handleSDKMessage(m);
    dispatch({
      type: "assistant",
      message: {
        content: [
          {
            type: "tool_use",
            id: "tu-bash",
            name: "Bash",
            input: {
              command: "while ! test -f /tmp/ok; do sleep 5; done",
              run_in_background: true,
            },
          },
        ],
      },
    });
    dispatch({
      type: "system",
      subtype: "background_tasks_changed",
      session_id: "s",
      tasks: [
        { task_id: "b1", task_type: "local_bash", description: "wait ok" },
        { task_id: "m1", task_type: "local_monitor", description: "watch logs" },
        { task_id: "a1", task_type: "local_agent", description: "researcher" },
        {
          task_id: "sb1",
          task_type: "local_bash",
          description: "child shell",
          owned_by_subagent: true,
        },
      ],
    });
    dispatch({
      type: "system",
      subtype: "task_started",
      task_id: "b1",
      tool_use_id: "tu-bash",
      task_type: "local_bash",
      description: "wait ok",
      is_backgrounded: true,
    });

    expect(session.backgroundTaskCheck("b1")).toEqual({
      checkable: true,
      command: "while ! test -f /tmp/ok; do sleep 5; done",
    });
    expect(session.backgroundTaskCheck("m1")).toEqual({ checkable: true });
    expect(session.backgroundTaskCheck("a1")).toEqual({ checkable: false });
    expect(session.backgroundTaskCheck("sb1")).toEqual({ checkable: false });
    expect(session.backgroundTaskCheck("unknown")).toBeNull();
  });
});

describe("other frames", () => {
  it("does not finalize the turn on a model fallback", () => {
    const { events, dispatch } = makeSession();
    dispatch({
      type: "system",
      subtype: "model_refusal_fallback",
      session_id: "s",
      original_model: "a",
      fallback_model: "b",
    });
    expect(events[0]).toMatchObject({ kind: "notice", level: "warning" });
    expect(events[0].content).toContain("a → b");
  });

  it("pairs tool_result blocks that arrive inside assistant messages", () => {
    const { events, dispatch } = makeSession();
    dispatch({
      type: "assistant",
      session_id: "s",
      parent_tool_use_id: null,
      message: {
        content: [
          {
            type: "tool_result",
            tool_use_id: "toolu_x",
            content: [
              { type: "text", text: "line 1" },
              { type: "text", text: "line 2" },
            ],
          },
        ],
      },
    });
    expect(events[0]).toMatchObject({ kind: "tool_result", toolUseId: "toolu_x" });
    expect(events[0].content).toBe("line 1\nline 2");
  });

  it("closes a tool call whose result is only an image (fixture claude/image)", () => {
    const { events, dispatch } = makeSession();
    dispatch({
      type: "user",
      session_id: "s",
      parent_tool_use_id: null,
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "toolu_img",
            content: [{ type: "image", source: { type: "base64", data: "AAAA" } }],
          },
        ],
      },
    });
    expect(events).toEqual([{ kind: "tool_result", content: "[image]", toolUseId: "toolu_img" }]);
  });

  it("ignores frames the CLI appends without a turn (shouldQuery=false)", () => {
    const session = new ClaudeSession({ cwd: "/tmp" });
    const events: StreamEvent[] = [];
    session.on("event", (e: StreamEvent) => events.push(e));
    (session as unknown as { handleSDKMessage(m: unknown): void }).handleSDKMessage({
      type: "user",
      session_id: "s",
      parent_tool_use_id: null,
      shouldQuery: false,
      message: { role: "user", content: "queued note" },
    });
    expect(events).toEqual([]);
    expect(session.isRunning).toBe(false);
  });
});

describe("per-session bookkeeping", () => {
  type Internals = {
    handleSDKMessage(m: unknown): void;
    expectingTurn: boolean;
    toolCommands: Map<string, string>;
    taskInfo: Map<string, unknown>;
    agentToolUseIds: Set<string>;
  };

  it("forgets commands, agent calls and finished foreground tasks once they are answered", () => {
    const s = new ClaudeSession({ cwd: "/tmp" }) as unknown as Internals;
    for (let i = 0; i < 50; i++) {
      s.expectingTurn = true;
      // A long foreground command, in the order of fixture claude/bash-long.
      s.handleSDKMessage(frame.toolUse(`b${i}`, "Bash", { command: `make build-${i}` }));
      s.handleSDKMessage(
        taskStarted({
          task_id: `k${i}`,
          tool_use_id: `b${i}`,
          task_type: "local_bash",
          is_backgrounded: false,
        }),
      );
      s.handleSDKMessage(taskNotification({ task_id: `k${i}`, tool_use_id: `b${i}` }));
      s.handleSDKMessage(frame.toolResult(`b${i}`, "ok"));
      s.handleSDKMessage(frame.toolUse(`q${i}`, "Bash", { command: "true" }));
      s.handleSDKMessage(frame.toolResult(`q${i}`, "(Bash completed with no output)"));
      s.handleSDKMessage(frame.toolUse(`a${i}`, "Agent", { prompt: "look" }));
      s.handleSDKMessage(frame.toolResult(`a${i}`, "report"));
      s.handleSDKMessage(frame.result());
    }
    expect(s.toolCommands.size).toBe(0);
    expect(s.taskInfo.size).toBe(0);
    expect(s.agentToolUseIds.size).toBe(0);
  });

  it("keeps a running command's text until its task ends, for a card opened late", () => {
    const { events, dispatch } = makeSession();
    dispatch(frame.toolUse("toolu_b", "Bash", { command: "npm run watch" }));
    dispatch(
      taskStarted({
        task_id: "k",
        tool_use_id: "toolu_b",
        task_type: "local_bash",
        is_backgrounded: false,
      }),
    );
    dispatch(frame.toolResult("toolu_b", "Command was moved to the background"));
    dispatch({
      type: "system",
      subtype: "task_updated",
      session_id: "s",
      task_id: "k",
      patch: { is_backgrounded: true },
    });
    const start = events.find((e) => e.kind === "subagent_start")!;
    expect(start.subagent?.prompt).toBe("```bash\nnpm run watch\n```");
  });
});

describe("what a deferred option change shows", () => {
  it("/effort while waiting labels the next reply with the effort its process runs", async () => {
    const queries = fakeClaude();
    const { ws, reply } = claudeWorkspace();
    await ws.sendMessage("start a background shell");
    backgroundShellTurn(queries[0]);
    await settle();

    await ws.sendMessage("/effort low");
    expect(reply("Effort for").content).toContain("Applies once **A** has no background work");
    await ws.sendMessage("status?");
    expect(queries).toHaveLength(1);
    const next = ws.messages.filter((m) => m.kind === "agent").at(-1)!;
    expect(next.effort).not.toBe("low");
  });

  it("/fast while sleeping does not flag the next reply fast", async () => {
    const queries = fakeClaude();
    const { ws } = claudeWorkspace();
    await ws.sendMessage("sleep");
    sleepingTurn(queries[0]);
    await settle();
    await ws.sendMessage("/fast on");
    await ws.sendMessage("still there?");
    expect(queries).toHaveLength(1);
    expect(ws.messages.filter((m) => m.kind === "agent").at(-1)!.fast).toBeUndefined();
  });
});

describe("Stop and removal around the CLI process", () => {
  it("Stop while the SDK is still loading spawns nothing", async () => {
    const queries = fakeClaude();
    const session = new ClaudeSession({ cwd: "/tmp" });
    const sent = session.send("do something destructive");
    expect(session.isRunning).toBe(true);
    session.abort();
    expect(session.isRunning).toBe(false);
    await sent;
    await settle();
    expect(queries).toHaveLength(0);
  });

  it("removing an agent closes its running background cards", async () => {
    const queries = fakeClaude();
    const { ws, agentId, card } = claudeWorkspace();
    await ws.sendMessage("start a background shell");
    backgroundShellTurn(queries[0]);
    await settle();
    expect(card("bt1")?.status).toBe("running");
    ws.removeAgent(agentId);
    expect(card("bt1")?.status).toBe("stopped");
  });
});

describe("launch options changed on a live query", () => {
  it("/effort during a turn lets the turn finish and applies from the next message", async () => {
    const queries = fakeClaude();
    const { ws, entry, reply } = claudeWorkspace();
    await ws.sendMessage("long task");
    queries[0].frames.push(frame.delta("working"));
    await flush();
    await ws.sendMessage("follow-up");
    await ws.sendMessage("/effort high");
    await flush();
    expect(reply("Effort for").content).toContain("Applies from the next message");
    expect(queries[0].closed).toBe(false);
    expect(entry.session.isRunning).toBe(true);

    queries[0].frames.push(frame.delta(" done"));
    queries[0].frames.push(frame.result());
    await settle();
    expect(reply("working").content).toBe("working done");
    expect(reply("working").status).toBe("done");
    expect(ws.messages.find((m) => m.content === "follow-up")!.status).toBe("done");
    expect(queries[0].closed).toBe(true);
    expect(queries).toHaveLength(2);
    expect(queries[1].options).toMatchObject({ effort: "high", resume: "sess-1" });
    expect(queries[1].prompts).toEqual(["follow-up"]);
  });

  it("waits for background work to end before replacing the process", async () => {
    const queries = fakeClaude();
    const { ws, entry } = claudeWorkspace();
    await ws.sendMessage("start a background shell");
    backgroundShellTurn(queries[0]);
    await settle();
    expect(entry.session.runState).toBe("waiting");

    await ws.sendMessage("/effort high");
    entry.session.setProviderEnv!({ CLAUDE_CODE_OAUTH_TOKEN: "other" });
    expect(queries[0].closed).toBe(false);
    expect(queries[0].options.abortController!.signal.aborted).toBe(false);
    // Still waiting: a message goes to the process that runs the shell.
    await ws.sendMessage("status?");
    expect(queries).toHaveLength(1);
    expect(queries[0].prompts).toEqual(["start a background shell", "status?"]);
    queries[0].frames.push(frame.delta("still running"));
    queries[0].frames.push(frame.result());

    queries[0].frames.push(frame.background([]));
    queries[0].frames.push(taskNotification({ task_id: "bt1", tool_use_id: "toolu_bg" }));
    await settle();
    expect(entry.session.runState).toBe("idle");
    await ws.sendMessage("next");
    expect(queries[0].closed).toBe(true);
    expect(queries).toHaveLength(2);
    expect(queries[1].options.effort).toBe("high");
    expect(queries[1].options.env?.CLAUDE_CODE_OAUTH_TOKEN).toBe("other");
  });

  it("an account switch keeps the process a scheduled wake-up lives in", async () => {
    const queries = fakeClaude();
    const { ws, entry } = claudeWorkspace();
    await ws.sendMessage("loop");
    sleepingTurn(queries[0]);
    await settle();
    expect(entry.session.runState).toBe("sleeping");
    entry.session.setProviderEnv!({ CLAUDE_CODE_OAUTH_TOKEN: "other" });
    expect(queries[0].options.abortController!.signal.aborted).toBe(false);
    expect(entry.session.runState).toBe("sleeping");
  });

  it("an account switch while idle replaces the process before the next send", async () => {
    const queries = fakeClaude();
    const { ws, entry, reply } = claudeWorkspace();
    await ws.sendMessage("one");
    queries[0].frames.push(frame.delta("one"));
    queries[0].frames.push(frame.result());
    await settle();
    entry.session.setProviderEnv!({ CLAUDE_CODE_OAUTH_TOKEN: "other" });
    expect(queries[0].closed).toBe(true);
    // Output the dying process had already written is not a new turn.
    queries[0].frames.push(frame.delta("stale"));
    await flush();
    expect(entry.session.isRunning).toBe(false);
    expect(ws.messages.some((m) => m.content.includes("stale"))).toBe(false);

    await ws.sendMessage("two");
    expect(queries).toHaveLength(2);
    expect(queries[1].options.env?.CLAUDE_CODE_OAUTH_TOKEN).toBe("other");
    queries[1].frames.push(frame.delta("two"));
    queries[1].frames.push(frame.result());
    await settle();
    expect(reply("two").status).toBe("done");
    expect(ws.messages.some((m) => m.status === "error")).toBe(false);
  });

  it("two sends while the SDK is still loading start one process", async () => {
    const queries = fakeClaude();
    const session = new ClaudeSession({ cwd: "/tmp" });
    // Production loads the SDK with a dynamic import, which yields before
    // the query exists; model that yield on top of the fake.
    const inner = session as unknown as { startQuery(m: string): Promise<void> };
    const startQuery = inner.startQuery.bind(session);
    inner.startQuery = async (m: string) => {
      await Promise.resolve();
      return startQuery(m);
    };
    const first = session.send("a");
    expect(session.isRunning).toBe(true);
    await Promise.all([first, session.send("b")]);
    await flush();
    expect(queries).toHaveLength(1);
    expect(queries[0].prompts).toEqual(["a", "b"]);
  });
});

describe("background cards when the CLI process goes away", () => {
  it("Stop closes running cards, and the resumed CLI's stopped report is not an orphan", async () => {
    const queries = fakeClaude();
    const { ws, agentId, card } = claudeWorkspace();
    await ws.sendMessage("start a background shell");
    backgroundShellTurn(queries[0]);
    await settle();
    expect(card("bt1")?.status).toBe("running");

    ws.abortAgent(agentId);
    expect(card("bt1")?.status).toBe("stopped");
    await settle();

    // Resuming: the CLI reports the task stopped before its first turn
    // (fixture claude/resume-orphan-bg).
    await ws.sendMessage("two");
    const q = queries[1];
    q.frames.push(taskNotification({ task_id: "bt1", tool_use_id: "toolu_bg", status: "stopped" }));
    q.frames.push({ type: "system", subtype: "init", session_id: "sess-1" });
    q.frames.push(frame.result({ num_turns: 0, origin: { kind: "task-notification" } }));
    q.frames.push({ type: "system", subtype: "init", session_id: "sess-1" });
    q.frames.push(frame.delta("two"));
    q.frames.push(frame.result());
    await settle();
    const notices = ws.messages.flatMap((m) => m.events ?? []).filter((e) => e.kind === "notice");
    expect(notices).toEqual([]);
    expect(card("bt1")?.status).toBe("stopped");
  });

  it("keeps a background subagent's nested card inside it when the main turn ends first", async () => {
    const queries = fakeClaude();
    const { ws, card } = claudeWorkspace();
    await ws.sendMessage("spawn a background agent");
    const q = queries[0];
    q.frames.push(frame.toolUse("toolu_A", "Agent", { prompt: "go" }));
    q.frames.push(frame.background(["A"], "local_agent"));
    q.frames.push(
      taskStarted({
        task_id: "A",
        tool_use_id: "toolu_A",
        task_type: "local_agent",
        subagent_type: "general-purpose",
        is_backgrounded: true,
      }),
    );
    q.frames.push(frame.toolResult("toolu_A", "Async agent launched successfully."));
    // The subagent's first call races the main agent's closing reply.
    q.frames.push(frame.toolUse("toolu_inner", "Agent", { prompt: "nested" }, "toolu_A"));
    q.frames.push(frame.delta("started"));
    q.frames.push(frame.result());
    q.frames.push(
      taskStarted({
        task_id: "B",
        tool_use_id: "toolu_inner",
        task_type: "local_agent",
        subagent_type: "Explore",
      }),
    );
    await settle();

    const agentMsgs = ws.messages.filter((m) => m.kind === "agent");
    expect(agentMsgs).toHaveLength(1);
    expect(card("B")).toBeUndefined();
    const nested = card("A")!.events!.find((e) => e.kind === "subagent_start");
    expect(nested?.subagent?.taskId).toBe("B");
  });
});

describe("stopping a turn, not the session", () => {
  type Internals = {
    queryInstance: unknown;
    processing: boolean;
    scheduled: { at: number; reason: string; prompt: string } | null;
    buildOptions(sdk: unknown): Record<string, unknown>;
  };

  it("interrupts only a running turn and shows its end as the user's stop", async () => {
    const { events, dispatch, session } = (() => {
      const s = new ClaudeSession({ cwd: "/tmp" });
      const evs: StreamEvent[] = [];
      s.on("event", (e: StreamEvent) => evs.push(e));
      const d = (msg: unknown) =>
        (s as unknown as { handleSDKMessage(m: unknown): void }).handleSDKMessage(msg);
      return { events: evs, dispatch: d, session: s };
    })();
    const inner = session as unknown as Internals;
    const interrupt = vi.fn(() => Promise.resolve({ still_queued: [] }));
    inner.queryInstance = { interrupt, close: () => {} };
    expect(await session.interrupt()).toBe(false);
    expect(interrupt).not.toHaveBeenCalled();

    inner.processing = true;
    expect(await session.interrupt()).toBe(true);
    expect(interrupt).toHaveBeenCalledTimes(1);
    dispatch({
      type: "result",
      subtype: "error_during_execution",
      session_id: "s",
      errors: ["[ede_diagnostic] result_type=user"],
    });
    expect(events.at(-1)).toMatchObject({ kind: "result", interrupted: true });
    expect(events.some((e) => e.kind === "error")).toBe(false);

    // The next failure is a failure again.
    inner.processing = true;
    dispatch({ type: "result", subtype: "error_during_execution", session_id: "s", errors: ["x"] });
    expect(events.at(-1)).toMatchObject({ kind: "error", content: "x" });
  });

  it("cancels a pending wake-up by closing the process, never mid-turn", () => {
    const session = new ClaudeSession({ cwd: "/tmp" });
    const inner = session as unknown as Internals;
    const close = vi.fn();
    inner.queryInstance = { close, interrupt: () => Promise.resolve() };
    expect(session.cancelWake()).toBe("No wake-up to cancel");
    inner.scheduled = { at: Date.now() + 60_000, reason: "", prompt: "p" };
    expect(session.wake).toEqual({ at: inner.scheduled.at, reason: "" });
    inner.processing = true;
    expect(session.cancelWake()).toBe("Stop the running turn first");
    inner.processing = false;
    expect(session.cancelWake()).toBeNull();
    expect(close).toHaveBeenCalled();
    expect(session.wake).toBeNull();
  });

  it("forgets an unanswered interrupt when the process goes away", async () => {
    const session = new ClaudeSession({ cwd: "/tmp" });
    const events: StreamEvent[] = [];
    session.on("event", (e: StreamEvent) => events.push(e));
    const inner = session as unknown as Internals & { handleSDKMessage(m: unknown): void };
    inner.queryInstance = { interrupt: () => Promise.resolve(), close: () => {} };
    inner.processing = true;
    await session.interrupt();
    expect(session.interruptPending).toBe(true);
    session.abort();
    expect(session.interruptPending).toBe(false);
    inner.queryInstance = { interrupt: () => Promise.resolve(), close: () => {} };
    inner.processing = true;
    inner.handleSDKMessage({
      type: "result",
      subtype: "error_during_execution",
      session_id: "s",
      errors: ["boom"],
    });
    expect(events.at(-1)).toMatchObject({ kind: "error", content: "boom" });
  });

  it("will not cancel a wake-up by ending the process background tasks run in", () => {
    const session = new ClaudeSession({ cwd: "/tmp" });
    const inner = session as unknown as Internals & { backgroundTasks: Map<string, string> };
    const close = vi.fn();
    inner.queryInstance = { close, interrupt: () => Promise.resolve() };
    inner.scheduled = { at: Date.now() + 60_000, reason: "", prompt: "p" };
    inner.backgroundTasks.set("b1", "sleep 100");
    expect(session.cancelWake()).toMatch(/background task/);
    expect(close).not.toHaveBeenCalled();
    expect(session.wake).not.toBeNull();
  });

  it("wakes when the CLI scheduled it, and not at all when the call failed", () => {
    const scheduleTurn = (result: string, isError = false) => {
      const session = new ClaudeSession({ cwd: "/tmp" });
      const events: StreamEvent[] = [];
      session.on("event", (e: StreamEvent) => events.push(e));
      const inner = session as unknown as Internals & { handleSDKMessage(m: unknown): void };
      inner.processing = true;
      inner.handleSDKMessage({
        type: "assistant",
        parent_tool_use_id: null,
        message: {
          content: [
            {
              type: "tool_use",
              id: "t1",
              name: "ScheduleWakeup",
              input: { delaySeconds: 60, reason: "check", prompt: "go" },
            },
          ],
        },
      });
      inner.handleSDKMessage({
        type: "user",
        parent_tool_use_id: null,
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "t1", content: result, is_error: isError }],
        },
      });
      inner.handleSDKMessage({ type: "result", subtype: "success", session_id: "s", result: "" });
      return { session, notices: events.filter((e) => e.kind === "notice") };
    };

    const before = Date.now();
    const { session, notices } = scheduleTurn(
      "Next wakeup scheduled for 12:51:00 (in 93s). Nothing more to do this turn — the harness re-invokes you when the wakeup fires or a task-notification arrives.",
    );
    // The CLI rounds up to a minute boundary: its own delay, not the one asked for.
    expect(session.wake!.at - before).toBeGreaterThanOrEqual(93_000);
    expect(session.wake!.at - Date.now()).toBeLessThanOrEqual(93_000);
    expect(notices.map((n) => n.content)).toEqual([
      expect.stringMatching(/^Wake up in 2m \(.*\) — check/) as string,
    ]);
    expect(session.runState).toBe("sleeping");

    const rejected = scheduleTurn("[Request interrupted by user for tool use]", true);
    expect(rejected.session.wake).toBeNull();
    expect(rejected.session.runState).toBe("idle");
    expect(rejected.notices).toEqual([]);
  });

  it("declares per-task stops so an interrupt spares background work", () => {
    const session = new ClaudeSession({ cwd: "/tmp" });
    const opts = (session as unknown as Internals).buildOptions({ query: () => null });
    expect(opts.perTaskStopAffordance).toBe(true);
  });
});

describe("scheduled wake-ups", () => {
  type Inner = { queryInstance: unknown; processing: boolean; handleSDKMessage(m: unknown): void };
  const SCHEDULED = "Next wakeup scheduled for 12:51:00 (in 60s). Nothing more to do this turn.";

  function sleeping(result = SCHEDULED) {
    const session = new ClaudeSession({ cwd: "/tmp" });
    const events: StreamEvent[] = [];
    session.on("event", (e: StreamEvent) => events.push(e));
    const inner = session as unknown as Inner;
    inner.queryInstance = { close: () => {}, interrupt: () => Promise.resolve() };
    const dispatch = (m: unknown) => inner.handleSDKMessage(m);
    // The time itself rides in the frame's tool_use_result, on a minute
    // boundary (snap fixture claude/wakeup-bg).
    const schedule = (text: string, input: Record<string, unknown>) => {
      const delay = Number(input.delaySeconds ?? 0);
      const scheduledFor = Math.ceil((Date.now() + delay * 1000) / 60_000) * 60_000;
      inner.processing = true;
      dispatch({
        type: "assistant",
        parent_tool_use_id: null,
        message: { content: [{ type: "tool_use", id: "t1", name: "ScheduleWakeup", input }] },
      });
      dispatch({
        type: "user",
        parent_tool_use_id: null,
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "t1", content: text }],
        },
        tool_use_result: input.stop ? { stopped: true } : { scheduledFor },
      });
      dispatch({ type: "result", subtype: "success", session_id: "s", result: "" });
      return scheduledFor;
    };
    schedule(result, { delaySeconds: 60, reason: "check the runs", prompt: "Check the runs." });
    const output = () =>
      dispatch({
        type: "assistant",
        parent_tool_use_id: null,
        message: { content: [{ type: "text", text: "ok" }] },
      });
    const result_ = () =>
      dispatch({ type: "result", subtype: "success", session_id: "s", result: "" });
    // The CLI's command for a fired wake-up, naming the time it was for.
    const fire = (scheduledFor: number) =>
      dispatch({
        type: "command_lifecycle",
        command_uuid: "c1",
        state: "started",
        wakeup_source: "loop_wakeup",
        scheduled_for: scheduledFor,
      });
    return { session, inner, events, dispatch, schedule, output, result: result_, fire };
  }
  const banners = (events: StreamEvent[]) =>
    events.filter((e) => e.kind === "notice" && e.level === "wakeup").map((e) => e.content);

  it("stays pending through a background task's report; the CLI's own command fires it", () => {
    const { session, events, dispatch, output, result, fire } = sleeping();
    expect(session.runState).toBe("sleeping");
    dispatch({ type: "system", subtype: "task_notification", task_id: "b1", status: "completed" });
    output();
    expect(banners(events)).toEqual([expect.stringContaining("Resumed on its own") as string]);
    expect(session.wake).toMatchObject({ reason: "check the runs" });
    result();
    expect(session.runState).toBe("sleeping");

    // A message sent from here on waits for this turn.
    fire(session.wake!.at);
    expect(session.isRunning).toBe(true);
    expect(session.wake).toBeNull();
    expect(banners(events).at(-1)).toBe("Scheduled wake-up fired.");
    output();
    result();
    expect(session.runState).toBe("idle");
  });

  it("is not fired by a turn the CLI starts without a command of its own, even at its time", () => {
    const { session, events, output } = sleeping();
    vi.useFakeTimers({ now: session.wake!.at, toFake: ["Date"] });
    try {
      output();
    } finally {
      vi.useRealTimers();
    }
    expect(banners(events)).not.toContain("Scheduled wake-up fired.");
    expect(session.wake).not.toBeNull();
  });

  it("is replaced by the next one, and ends with a stop or a loop the CLI ended", () => {
    const { session, schedule } = sleeping();
    const first = session.wake!.at;
    schedule(SCHEDULED.replace("60s", "600s"), { delaySeconds: 600, reason: "later", prompt: "p" });
    expect(session.wake!.at - first).toBeGreaterThanOrEqual(540_000);
    schedule("Loop stopped — cancelled 1 pending wakeup(s).", { stop: true });
    expect(session.wake).toBeNull();
    schedule(SCHEDULED, { delaySeconds: 60, reason: "again", prompt: "p" });
    schedule(
      "Wakeup not scheduled. The loop reached its maximum duration — the loop has ended; do not re-issue.",
      { delaySeconds: 60, reason: "again", prompt: "p" },
    );
    expect(session.wake).toBeNull();
    expect(session.runState).toBe("idle");
  });

  it("is the live process's to fire, and given up five minutes after it was free past its time", () => {
    vi.useFakeTimers();
    try {
      const { session, events } = sleeping();
      const due = vi.fn();
      session.on("wakeDue", due);
      vi.advanceTimersByTime(session.wake!.at + 4 * 60_000 - Date.now());
      expect(session.wake).not.toBeNull();
      expect(session.wakeDue).toBe(false);
      vi.advanceTimersByTime(60_000);
      expect(session.wake).toBeNull();
      expect(due).not.toHaveBeenCalled();
      expect(events.at(-1)).toMatchObject({ kind: "notice", level: "warning" });
      expect(events.at(-1)!.content).toMatch(/did not fire/);
      expect(session.runState).toBe("idle");
    } finally {
      vi.useRealTimers();
    }
  });

  it("is the panel's once the process that held it is gone, or another took its place", () => {
    vi.useFakeTimers();
    try {
      const { session, inner } = sleeping();
      // A process the next message started after a crash holds none.
      inner.queryInstance = { close: () => {}, interrupt: () => Promise.resolve() };
      vi.advanceTimersByTime(session.wake!.at - Date.now());
      expect(session.wakeDue).toBe(true);
      // Not while a turn runs.
      inner.processing = true;
      expect(session.wakeDue).toBe(false);
      inner.processing = false;
      expect(session.takeWake()).toEqual({ prompt: "Check the runs.", reason: "check the runs" });
      expect(session.wake).toBeNull();
      expect(session.runState).toBe("idle");
    } finally {
      vi.useRealTimers();
    }
  });

  it("outlives the CLI process, and is due at its time once none holds it", () => {
    vi.useFakeTimers();
    try {
      const { session, inner } = sleeping();
      const at = session.wake!.at;
      // The process went away on its own (the session's loop ended).
      (session as unknown as { detachQuery(): void; clearTrackingState(): void }).detachQuery();
      (session as unknown as { clearTrackingState(): void }).clearTrackingState();
      expect(inner.queryInstance).toBeNull();
      expect(session.runState).toBe("sleeping");
      expect(session.wake?.at).toBe(at);
      vi.setSystemTime(at);
      expect(session.wakeDue).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("goes with an abort", () => {
    const { session } = sleeping();
    session.abort();
    expect(session.wake).toBeNull();
    expect(session.wakeDue).toBe(false);
  });

  // Our prompt went in: what pushMessage sets.
  const ourTurn = (inner: Inner) => {
    const s = inner as Inner & { expectingTurn: boolean; awaitingFirstOutput: boolean };
    s.processing = true;
    s.expectingTurn = true;
    s.awaitingFirstOutput = true;
  };

  it("stays pending through a task's report turn whose notification came during our turn", () => {
    const { session, inner, events, dispatch, output, result } = sleeping();
    // Fixture claude/resumed-agent-bg: the agent's task_notification arrives
    // while our turn runs, and its report turn follows our result at once.
    ourTurn(inner);
    dispatch({ type: "system", subtype: "task_notification", task_id: "a1", status: "completed" });
    output();
    result();
    output();
    dispatch({
      type: "result",
      subtype: "success",
      session_id: "s",
      result: "",
      origin: { kind: "task-notification" },
    });
    expect(banners(events)).not.toContain("Scheduled wake-up fired.");
    expect(session.wake).toMatchObject({ reason: "check the runs" });
    expect(session.runState).toBe("sleeping");
  });

  // Our prompt went in just as the CLI took its fire: the CLI runs the fire
  // first and our prompt in a turn of its own (old snap claude/wakeup-interrupt:
  // a message sent before the fire's first output answered after it).
  it("fired just as our prompt went in: the wake-up's turn, then ours", () => {
    const { session, inner, events, dispatch, output, result, fire } = sleeping();
    ourTurn(inner);
    fire(session.wake!.at);
    expect(session.wake).toBeNull();
    expect(banners(events)).toEqual(["Scheduled wake-up fired."]);
    output();
    result();
    dispatch({ type: "command_lifecycle", command_uuid: "c1", state: "completed" });
    // Our prompt's own turn: no banner of a turn the CLI started.
    output();
    result();
    expect(banners(events)).toEqual(["Scheduled wake-up fired."]);
    expect(session.runState).toBe("idle");
    expect(session.wakeDue).toBe(false);
  });

  it("is kept when an older fire that waited behind a turn runs", () => {
    const { session, inner, schedule, output, result, fire } = sleeping();
    const first = session.wake!.at;
    // Our turn runs past the first one's time and schedules a second.
    ourTurn(inner);
    output();
    const second = schedule(SCHEDULED.replace("60s", "600s"), {
      delaySeconds: 600,
      reason: "later",
      prompt: "Later.",
    });
    expect(session.wake?.at).toBe(second);
    fire(first);
    output();
    result();
    expect(session.wake).toMatchObject({ reason: "later" });
    expect(session.runState).toBe("sleeping");
  });

  it("is not fired by a command of the CLI's own that is no wake-up", () => {
    const { session, events, dispatch, output, result } = sleeping();
    dispatch({ type: "command_lifecycle", command_uuid: "c1", state: "started" });
    output();
    result();
    expect(banners(events)).not.toContain("Scheduled wake-up fired.");
    expect(session.wake).toMatchObject({ reason: "check the runs" });
  });

  it("takes its time from the result's scheduledFor", () => {
    const { session } = sleeping();
    expect(session.wake!.at % 60_000).toBe(0);
  });

  it("keeps its label when the CLI process exits or fails, and falls due at its time", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      const queries = fakeClaude();
      const session = new ClaudeSession({ cwd: "/tmp" });
      const activity: Array<string | null> = [];
      session.on("activity", (a: string | null) => activity.push(a));
      const due = vi.fn();
      session.on("wakeDue", due);
      await session.send("loop");
      queries[0].frames.push(
        frame.toolUse("w", "ScheduleWakeup", { delaySeconds: 60, prompt: "Check." }),
      );
      queries[0].frames.push(scheduled("w", 60));
      queries[0].frames.push(frame.result());
      await flush();
      const label = activity.at(-1);
      expect(label).toMatch(/^sleeping until /);

      // A turn of the user's whose process dies under it.
      await session.send("go on");
      queries[0].frames.push(frame.delta("working"));
      await flush();
      expect(session.runState).toBe("working");
      queries[0].frames.fail(new Error("Claude Code process exited with code 1"));
      await flush();
      expect(session.runState).toBe("sleeping");
      expect(activity.at(-1)).toBe(label);
      expect(session.wakeDue).toBe(false);
      vi.advanceTimersByTime(60_000);
      expect(due).toHaveBeenCalledTimes(1);
      expect(session.wakeDue).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("a wake-up fired just as a message went in", () => {
  it("answers the message after the wake-up's turn, and holds the queue till then", async () => {
    const all = fakeClaude();
    const { ws, entry } = claudeWorkspace();
    await ws.sendMessage("loop");
    await flush();
    all[0].frames.push(frame.toolUse("w", "ScheduleWakeup", { delaySeconds: 60, prompt: "W?" }));
    all[0].frames.push(scheduled("w", 60));
    all[0].frames.push(frame.result());
    await flush();
    expect(entry.session.runState).toBe("sleeping");
    // M1 reaches the CLI, which takes its fire first (claude/wakeup-queued).
    await ws.sendMessage("M1");
    await flush();
    all[0].frames.push({
      type: "command_lifecycle",
      command_uuid: "c1",
      state: "started",
      wakeup_source: "loop_wakeup",
      scheduled_for: entry.session.wake!.at,
    });
    await flush();
    await ws.sendMessage("M2");
    all[0].frames.push(frame.delta("W"));
    all[0].frames.push(frame.result());
    await new Promise((r) => setTimeout(r, 5));
    await flush();
    expect(all[0].prompts).toEqual(["loop", "M1"]);
    expect(entry.session.isRunning).toBe(true);
    all[0].frames.push(frame.delta("answer to M1"));
    all[0].frames.push(frame.result());
    await new Promise((r) => setTimeout(r, 5));
    await flush();
    expect(all[0].prompts).toEqual(["loop", "M1", "M2"]);
    const replies = ws.messages.filter((m) => m.kind === "agent");
    const wake = replies.find((m) => m.content === "W")!;
    expect(wake.events?.[0]).toMatchObject({ kind: "notice", level: "wakeup" });
    const answer = replies.find((m) => m.content === "answer to M1")!;
    expect(answer.events?.some((e) => e.kind === "notice")).toBe(false);
  });
});

describe("lost transcript writes", () => {
  it("say a resume may miss part of the conversation", () => {
    const session = new ClaudeSession({ cwd: "/tmp" });
    const events: StreamEvent[] = [];
    session.on("event", (e: StreamEvent) => events.push(e));
    const unhandled = vi.fn();
    session.on("unhandled", unhandled);
    (session as unknown as { handleSDKMessage(m: unknown): void }).handleSDKMessage({
      type: "system",
      subtype: "session_writes_lost",
      error_code: "ENOSPC",
      lost: ["transcript"],
      transcript_session_ids: ["s"],
      session_id: "s",
    });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ kind: "notice", level: "warning" });
    expect(events[0].content).toContain("ENOSPC");
    expect(unhandled).not.toHaveBeenCalled();
  });
});

describe("a wake-up the CLI let pass, in the workspace", () => {
  async function sleepingThenGone() {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const queries = fakeClaude();
    const w = claudeWorkspace();
    await w.ws.sendMessage("loop");
    await flush();
    queries[0].frames.push(
      frame.toolUse("w", "ScheduleWakeup", { delaySeconds: 60, prompt: "Check the runs." }),
    );
    queries[0].frames.push(scheduled("w", 60));
    queries[0].frames.push(frame.result());
    await flush();
    expect(w.entry.session.runState).toBe("sleeping");
    queries[0].frames.end();
    await flush();
    return { ...w, queries };
  }
  const tick = async (ms: number) => {
    vi.advanceTimersByTime(ms);
    await flush();
  };

  it("goes out under a wakeup banner through a new process at its time", async () => {
    try {
      const { ws, queries } = await sleepingThenGone();
      await tick(59_000);
      expect(queries).toHaveLength(1);
      await tick(1_000);
      expect(queries).toHaveLength(2);
      expect(queries[1].prompts).toEqual(["Check the runs."]);
      queries[1].frames.push(frame.delta("checked"));
      queries[1].frames.push(frame.result());
      await tick(10);
      const reply = ws.messages.filter((m) => m.kind === "agent").at(-1)!;
      expect(reply.content).toBe("checked");
      const wakeups = reply.events!.filter((e) => e.kind === "notice" && e.level === "wakeup");
      expect(wakeups.map((e) => e.content)).toEqual([expect.stringContaining("sent by the panel")]);
      expect(ws.messages.filter((m) => m.kind === "user").map((m) => m.content)).toEqual(["loop"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("goes out after the turn of a process a message started since", async () => {
    try {
      const { ws, entry, queries } = await sleepingThenGone();
      // Before its time, the user writes: a new process, holding no wake-up.
      await ws.sendMessage("hello");
      await flush();
      expect(queries).toHaveLength(2);
      queries[1].frames.push(frame.delta("hi"));
      queries[1].frames.push(frame.result());
      await tick(10);
      expect(entry.session.runState).toBe("sleeping");
      await tick(60_000);
      expect(queries[1].prompts).toEqual(["hello", "Check the runs."]);
      expect(entry.session.wake).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("is dropped by clearing the context", async () => {
    try {
      const { ws, entry, agentId, queries } = await sleepingThenGone();
      expect(ws.clearContext(agentId)).toBe(true);
      expect(entry.session.wake).toBeNull();
      expect(entry.session.runState).toBe("idle");
      await tick(10 * 60_000);
      expect(queries).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("switching models", () => {
  it("resumes the same session on the new model once the process is idle", () => {
    const session = new ClaudeSession({ cwd: "/tmp", model: "claude-opus-5-5", effort: "xhigh" });
    const inner = session as unknown as {
      queryInstance: unknown;
      processing: boolean;
      sessionId: string | null;
      buildOptions(sdk: unknown): Record<string, unknown>;
    };
    const close = vi.fn();
    inner.sessionId = "sess-1";
    inner.queryInstance = { close, interrupt: () => Promise.resolve() };
    Object.assign(inner, { launched: { model: "claude-opus-5-5", effort: "xhigh" } });
    inner.processing = true;
    (session as unknown as { runState: string }).runState = "working";
    session.setModel("claude-fable-5-1", "high", false);
    // A running turn keeps its process; the swap waits.
    expect(close).not.toHaveBeenCalled();
    expect(session.optionsPending).toBe(true);
    expect(session.nextTurnOptions.model).toBe("claude-opus-5-5");
    inner.processing = false;
    (session as unknown as { runState: string }).runState = "idle";
    expect(session.nextTurnOptions).toMatchObject({ model: "claude-fable-5-1", effort: "high" });
    const opts = inner.buildOptions({ query: () => null });
    expect(opts).toMatchObject({ model: "claude-fable-5-1", resume: "sess-1", effort: "high" });
  });

  it("keeps the running model's context window during a deferred switch, then uses the new model's", () => {
    const session = new ClaudeSession({ cwd: "/tmp", model: "claude-opus-5-5", effort: "xhigh" });
    const contexts: Array<{ tokens: number; window: number }> = [];
    session.on("context", (c: { tokens: number; window: number }) => contexts.push(c));
    const inner = session as unknown as {
      queryInstance: unknown;
      launched: { model?: string; effort?: string; fast?: boolean } | null;
      processing: boolean;
      runState: string;
      handleSDKMessage(m: unknown): void;
      closeQuery(): void;
    };
    inner.queryInstance = { close: vi.fn(), interrupt: () => Promise.resolve() };
    inner.launched = { model: "claude-opus-5-5", effort: "xhigh" };
    inner.processing = true;
    inner.runState = "working";

    // Switch to 200K Opus 4.6 while the 1M Opus 5.5 process is still running.
    session.setModel("claude-opus-4-6", "high", false);
    inner.handleSDKMessage({
      type: "stream_event",
      parent_tool_use_id: null,
      event: {
        type: "message_start",
        message: { model: "claude-opus-5-5", usage: { input_tokens: 150_000 } },
      },
    });
    inner.handleSDKMessage({
      type: "result",
      subtype: "success",
      result: "done",
      session_id: "s",
      modelUsage: { "claude-opus-5-5": { contextWindow: 1_000_000 } },
    });

    // Old process is replaced for the next turn on Opus 4.6.
    inner.closeQuery();
    inner.launched = { model: "claude-opus-4-6", effort: "high" };
    inner.handleSDKMessage({
      type: "stream_event",
      parent_tool_use_id: null,
      event: {
        type: "message_start",
        message: { model: "claude-opus-4-6", usage: { input_tokens: 160_000 } },
      },
    });

    expect(contexts).toEqual([
      { tokens: 150_000, window: 1_000_000 },
      { tokens: 160_000, window: 200_000 },
    ]);
  });
});

describe("panel tools a subagent may not call", () => {
  const project = { id: "p1", name: "x", root: "/r", leadWorkspaceId: null, createdAt: 0 };
  const api = new Proxy({} as PanelApi, { get: () => () => "ok" });
  const options = (tools: PanelToolset) => {
    const session = new ClaudeSession({ cwd: "/tmp", permissionMode: "bypassPermissions" });
    session.setPanelTools(tools);
    const inner = session as unknown as { buildOptions(sdk: unknown): Options };
    return inner.buildOptions({ query: () => null });
  };
  const preToolUse = (tool_name: string, agent_id?: string): HookInput => ({
    hook_event_name: "PreToolUse",
    tool_name,
    tool_input: {},
    tool_use_id: "toolu_1",
    session_id: "s",
    transcript_path: "/t",
    cwd: "/tmp",
    ...(agent_id && { agent_id, agent_type: "general-purpose" }),
  });

  it("refuses a worker's reports to its subagents and lets the worker itself through", async () => {
    const [matcher] = options(workerToolset(api, "ws-1", project, "/notes")).hooks!.PreToolUse!;
    expect(matcher.matcher).toBe("mcp__panel__report_progress|mcp__panel__finish_task");
    const hook = (input: HookInput) =>
      matcher.hooks[0](input, "toolu_1", { signal: new AbortController().signal });
    for (const tool of ["mcp__panel__finish_task", "mcp__panel__report_progress"]) {
      expect(await hook(preToolUse(tool, "a1"))).toEqual({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: expect.stringContaining("final reply") as string,
        },
      });
      expect(await hook(preToolUse(tool))).toEqual({});
    }
    expect(await hook(preToolUse("mcp__panel__current_task", "a1"))).toEqual({});
  });

  it("adds no hook for a lead, whose tools any of its agents may call", () => {
    expect(options(leadToolset(api, project, "/n", ["m"])).hooks).toBeUndefined();
  });

  it("tells every agent a wake-up needs no /loop, on top of Claude Code's own prompt", () => {
    expect(options(leadToolset(api, project, "/n", ["m"])).systemPrompt).toEqual({
      type: "preset",
      preset: "claude_code",
      append: expect.stringContaining("ScheduleWakeup is not only for /loop") as string,
    });
  });
});
