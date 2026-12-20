import { EventEmitter } from "events";
import { claudeContextWindow, supportsAdaptiveThinking, type Backend } from "../config/presets";
import type { PanelToolset } from "../project/tools";
import type { TaskEnd } from "./agy-tasks";
import type {
  Query,
  SDKMessage,
  SDKUserMessage,
  SDKAssistantMessage,
  SDKPartialAssistantMessage,
  SDKResultMessage,
  Options,
  EffortLevel,
  HookCallback,
  PermissionMode,
} from "@anthropic-ai/claude-agent-sdk";

export interface CommandInfo {
  name: string;
  description: string;
  argumentHint: string;
  aliases?: string[];
}

export interface ToolInput {
  tool: string;
  file_path?: string;
  old_string?: string;
  new_string?: string;
}

export type StreamEventKind =
  | "thinking"
  | "thinking_delta"
  // Thinking tokens of the API call whose thinking block was the last
  // "thinking" event; applied to that event, never listed itself.
  | "thinking_tokens"
  | "text"
  | "text_delta"
  | "tool_use"
  | "tool_result"
  | "result"
  | "error"
  | "subagent_start"
  | "subagent_progress"
  | "subagent_done"
  | "compact"
  // One-line banner from the CLI loop: hook feedback, notifications,
  // permission denials, compact failures, auth prompts.
  | "notice"
  // API retry in progress; replaces the previous retry event of the turn.
  | "retry";

// "schedule": the agent scheduled its own wake-up (what it will do, when).
// "wakeup": that wake-up (or a background task) fired and started a turn.
// "skill": the CLI expanded a slash command we sent (a skill's instructions)
// into the user turn; shown collapsed so the reply has its context.
// The CLI describes ScheduleWakeup for /loop alone, and agents took that to
// mean they may not use it otherwise; it fires the same either way (snap
// fixture claude/wakeup-bg).
export const WAKEUP_NOTE =
  "ScheduleWakeup is not only for /loop: to come back to something later (a CI run, a long job, a check at a set time), call it with delaySeconds, a short reason and, as prompt, what you will do then; that prompt starts your turn when it fires. A command you run in the background wakes you by itself when it ends: it needs no watcher.";

export type NoticeLevel = "info" | "notice" | "warning" | "error" | "schedule" | "wakeup" | "skill";

export interface StreamEvent {
  kind: StreamEventKind;
  content: string;
  // Tool name for tool_use events (the content is the formatted markdown).
  toolName?: string;
  level?: NoticeLevel;
  // On result events: size of the context sent on the turn's last request
  // and the model's window, for the per-message usage row.
  context?: ContextUsage;
  // On result events: the effort the turn actually ran at.
  effort?: string;
  // On result events: thinking tokens and time of the turn's main loop.
  thinking?: ThinkingStats;
  // On result events: the user stopped the turn (interrupt); the process and
  // its background work go on.
  interrupted?: boolean;
  // On thinking events: how long the block took to think, and (patched in
  // by a later thinking_tokens event) how many tokens it spent. On a tool
  // call (its result, then the call it merges into): from call to result.
  durationMs?: number;
  // On a tool call: when it started (ms since the epoch), so one still
  // running shows how long it has been.
  startedAt?: number;
  tokens?: number;
  toolInput?: ToolInput;
  step?: number;
  contentOffset?: number;
  toolUseId?: string;
  isMarkdown?: boolean;
  // A tool_result the tool reported as failed.
  isError?: boolean;
  toolResult?: string;
  toolResultIsMarkdown?: boolean;
  toolResultIsError?: boolean;
  subagent?: SubAgentInfo;
  // Summary-page fields (see summary.ts): sizes of bodies not included.
  contentLength?: number;
  bodyLength?: number;
  resultLength?: number;
}

// What an agent is doing from the user's point of view. "waiting" = the
// turn ended but background work (subagents, tasks) will re-invoke it;
// "sleeping" = a scheduled wake-up is pending. Messages can be sent in every
// state but "working" (where they queue).
export type RunState = "idle" | "working" | "waiting" | "sleeping";

export interface ContextUsage {
  tokens: number;
  window: number;
}

export interface ThinkingStats {
  tokens: number;
  durationMs: number;
}

export interface SubAgentInfo {
  taskId: string;
  description: string;
  prompt?: string;
  agentType?: string;
  status?: "running" | "completed" | "failed" | "stopped";
  lastTool?: string;
  usage?: { totalTokens: number; toolUses: number; durationMs: number };
  // From the task's start to its end, by our clock: every kind of task.
  durationMs?: number;
  summary?: string;
  eventCount?: number;
  events?: StreamEvent[];
  hasPrompt?: boolean;
  summaryLength?: number;
  // SDK task type ("local_agent", "local_bash", "local_monitor"...). Absent
  // on older records, which were all agents.
  taskType?: string;
  _innerEvent?: StreamEvent;
}

export interface UsageStats {
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_creation_tokens: number;
  turns: number;
  duration_ms: number;
}

export interface SessionConfig {
  cwd: string;
  backend?: Backend;
  model?: string;
  effort?: string;
  // Fast mode (Claude: SDK fastMode; codex: the model's fast service tier).
  fast?: boolean;
  // Codex goal objective in force for this thread (see /goal).
  goal?: string;
  permissionMode?: string;
  systemPrompt?: string;
  // Cursor: the agent and a hash of the panel instructions its conversation
  // was last given, so a restart does not give them again.
  panelInstructions?: string;
  providerEnv?: Record<string, string>;
}

export interface PendingTaskNote {
  id: string;
  command: string;
  end: TaskEnd;
}

export interface SessionState {
  sessionId: string | null;
  config: SessionConfig;
  usage: UsageStats;
  // agy: panel task ends not yet delivered to agy (including tasks stopped
  // by a panel restart), sent ahead of the next message.
  pendingTaskNotes?: PendingTaskNote[];
  // agy: cumulative size/count of media files read in the main conversation
  // since the last compaction (used to warn before huge base64 re-uploads).
  mediaContext?: { bytes: number; files: number };
}

// AskUserQuestion needs an answer round-trip the panel does not implement;
// cron jobs would run invisibly (only ScheduleWakeup is modelled). The
// background-task tools (Monitor, TaskOutput, TaskStop) are allowed: the
// session tracks background work as the "waiting" state and surfaces the
// task list, so the agent may start, read and stop such tasks itself.
const DISALLOWED_TOOLS = ["AskUserQuestion", "CronCreate", "CronDelete", "CronList"];

// A process that is free past a wake-up's time fires it within a second; one
// still pending this long after is given up (the CLI can drop a fire it
// could not prepare).
const WAKE_EXPIRY_MS = 5 * 60_000;

interface Wake {
  at: number;
  reason: string;
  prompt: string;
  holder: Query | null;
}

// A live background task of the CLI (background Bash, subagent, Monitor).
export interface BackgroundTask {
  id: string;
  type: string;
  description: string;
  // Epoch ms when the panel first saw it.
  since: number;
}

export interface BackgroundTaskCheck {
  checkable: boolean;
  command?: string;
  log?: string;
  lastOutputAt?: number;
  outputTail?: string;
}

type InputController = {
  push(msg: SDKUserMessage): void;
  end(): void;
};

function createInputStream(): {
  iterable: AsyncIterable<SDKUserMessage>;
  controller: InputController;
} {
  let resolve: ((value: IteratorResult<SDKUserMessage>) => void) | null = null;
  const buffer: SDKUserMessage[] = [];
  let done = false;

  const iterable: AsyncIterable<SDKUserMessage> = {
    [Symbol.asyncIterator]() {
      return {
        next(): Promise<IteratorResult<SDKUserMessage>> {
          if (buffer.length > 0) {
            return Promise.resolve({ value: buffer.shift()!, done: false });
          }
          if (done) {
            return Promise.resolve({ value: undefined as unknown as SDKUserMessage, done: true });
          }
          return new Promise((r) => {
            resolve = r;
          });
        },
      };
    },
  };

  const controller: InputController = {
    push(msg) {
      if (done) return;
      if (resolve) {
        const r = resolve;
        resolve = null;
        r({ value: msg, done: false });
      } else {
        buffer.push(msg);
      }
    },
    end() {
      done = true;
      if (resolve) {
        const r = resolve;
        resolve = null;
        r({ value: undefined, done: true });
      }
    },
  };

  return { iterable, controller };
}

export class ClaudeSession extends EventEmitter {
  sessionId: string | null = null;
  config: SessionConfig;
  usage: UsageStats = {
    input_tokens: 0,
    output_tokens: 0,
    cache_read_tokens: 0,
    cache_creation_tokens: 0,
    turns: 0,
    duration_ms: 0,
  };
  // Effort the CLI reports it will send (init frame), for display when no
  // explicit level was chosen.
  effectiveEffort: string | null = null;
  // Usage of the main loop's latest API call this turn: the context size is
  // this request's prompt, not the turn total (which sums every call).
  private lastCallUsage: Record<string, number> | null = null;
  // Authoritative context windows learned from result.modelUsage, keyed by
  // model id so deferred or back-and-forth switches never mix windows.
  private contextWindows = new Map<string, number>();
  private initModel: string | undefined;

  private queryInstance: Query | null = null;
  private inputController: InputController | null = null;
  private abortController: AbortController | null = null;
  // Set synchronously by send() while the SDK loads and the query spawns, so
  // a second send cannot start another CLI process for the same session.
  private starting: Promise<void> | null = null;
  // An option baked into the running CLI process changed (effort, fast
  // mode, credentials); the process is replaced on the next send that finds
  // the session idle.
  private restartPending = false;
  // Model, effort and fast mode the live CLI process was launched with.
  private launched: { model?: string; effort?: string; fast?: boolean } | null = null;
  // Bumped by abort(): a start still loading the SDK must not spawn.
  private generation = 0;
  private iterating = false;
  private processing = false;
  // Set by pushMessage, cleared by the turn's first main-agent frame. In
  // that window a user text frame is the CLI expanding our prompt (/skill).
  private awaitingFirstOutput = false;
  private turnStartTime = 0;
  private stepCounter = 0;
  private thinkingStartedAt = 0;
  // A thinking event was emitted for the API call in flight: its
  // message_delta then reports that block's tokens.
  private thinkingInCall = false;
  private turnThinking: ThinkingStats = { tokens: 0, durationMs: 0 };
  // Subagent parent-child tracking: SDK only gives us flat task events, so we
  // reconstruct the hierarchy from tool_use IDs to route nested events correctly.
  private subagentToolMap = new Map<string, string>(); // toolUseId → taskId
  private nestedToolUseToParent = new Map<string, string>(); // inner toolUseId → parentTaskId
  private nestedTaskToParent = new Map<string, string>(); // nested taskId → parentTaskId
  private taskToToolUse = new Map<string, string>(); // taskId → toolUseId (reverse lookup)
  // The Agent call that first started an agent task. A run resumed by
  // SendMessage announces itself with the SendMessage call's id, but its own
  // frames still carry this one as parent_tool_use_id (snap fixture
  // claude/resumed-agent-bg). Kept past the task's end, for that resume.
  private agentSpawnToolUse = new Map<string, string>();
  private agentTaskIds = new Set<string>();
  // Subagent output can arrive before its task_started (the CLI forwards
  // assistant blocks with parent_tool_use_id as soon as the Task tool runs).
  // Park those until the task registers, instead of dropping them.
  private pendingNested = new Map<string, StreamEvent[]>();
  // The usage limit standing, from the CLI's last rate_limit_event.
  private rejection: Record<string, unknown> | null = null;
  private activity: string | null = null;
  private unhandledSeen = new Set<string>();
  // Last prompt we pushed, to tell a CLI-originated user turn (scheduled
  // wake-up, injected context) from an echo of our own input.
  private lastPushed: string | null = null;
  // True between pushing a prompt and that turn starting. A turn that starts
  // without it is CLI-initiated: a scheduled wake-up, a /loop tick, a
  // background-task notification.
  private expectingTurn = false;
  // ScheduleWakeup calls of this turn awaiting their result: a call the
  // interrupt rejected, or that failed, schedules nothing.
  private scheduleCalls = new Map<string, Record<string, unknown>>();
  // The wake-up the agent scheduled and nothing has fired yet, and the CLI
  // process that holds it. Turns the user or a background task's report
  // starts in the meantime leave it pending, as the CLI does.
  private scheduled: Wake | null = null;
  private wakeTimer: ReturnType<typeof setTimeout> | null = null;
  // When the last turn ended.
  private idleSince = 0;
  // Since the last result: the turn is a wake-up the CLI fired. Our prompt
  // sent before that turn's first output waits behind it.
  private wakeTurn = false;
  private promptBehindWake = false;
  // An interrupt we asked for: the error result it produces is a stop.
  private interruptRequested = false;
  // Live, non-ambient background tasks as reported by background_tasks_changed
  // (id → description). Level signal: replaced wholesale on every message.
  // Bash commands by tool_use id, so a background shell card can show what
  // it is running (task_started only carries the description).
  private toolCommands = new Map<string, string>();
  // When each tool call was issued and each task started, for their run
  // times: our clock, as the CLI reports one only for some tools and agents.
  private toolStartedAt = new Map<string, number>();
  // The call a "Bash · 42s" activity label is about, cleared with its result.
  private longCall: string | null = null;
  private taskStartedAt = new Map<string, number>();
  // Agent tool calls this turn: their results are the subagent's markdown
  // report, and a foreground task is cleaned up before its result arrives.
  private agentToolUseIds = new Set<string>();
  // Every non-agent task the CLI announced, card or not, so a foreground
  // command moved to the background later can still get its card.
  private taskInfo = new Map<
    string,
    { toolUseId?: string; type: string; description: string; parent?: string }
  >();
  private backgroundTasks = new Map<string, string>();
  private bgTaskMeta = new Map<
    string,
    { type: string; since: number; ownedBySubagent?: boolean }
  >();
  private bgDrainedAt = 0;
  // Tasks whose cards were closed when their CLI process went away. The
  // resumed CLI reports them stopped before its first turn; that is not an
  // orphan from a previous server run.
  private closedTasks = new Set<string>();
  runState: RunState = "idle";

  constructor(config: SessionConfig) {
    super();
    this.config = config;
  }

  get isRunning(): boolean {
    return this.processing || this.starting !== null;
  }

  get backgroundTaskList(): BackgroundTask[] {
    return [...this.backgroundTasks].map(([id, description]) => {
      const meta = this.bgTaskMeta.get(id);
      return { id, type: meta?.type ?? "", description, since: meta?.since ?? 0 };
    });
  }

  backgroundTaskCheck(taskId: string): BackgroundTaskCheck | null {
    if (!this.backgroundTasks.has(taskId)) return null;
    const meta = this.bgTaskMeta.get(taskId);
    const info = this.taskInfo.get(taskId);
    const type = meta?.type || info?.type || "";
    const checkable =
      !meta?.ownedBySubagent &&
      !info?.parent &&
      (type === "local_bash" || type === "local_monitor" || type === "monitor");
    if (!checkable) return { checkable: false };
    const command = info?.toolUseId ? this.toolCommands.get(info.toolUseId) : undefined;
    return { checkable: true, ...(command ? { command } : {}) };
  }

  // Replace the live set (the SDK sends the full membership each time);
  // true when it changed. Callers announce after updating the run state so
  // the snapshot listeners take carries the matching activity label.
  private setBackgroundTasks(
    tasks: Array<{ id: string; type: string; description: string; ownedBySubagent?: boolean }>,
  ): boolean {
    const before = [...this.backgroundTasks.keys()].join("\u0000");
    this.backgroundTasks = new Map();
    const now = Date.now();
    for (const t of tasks) {
      this.backgroundTasks.set(t.id, t.description);
      const prev = this.bgTaskMeta.get(t.id);
      if (!prev) {
        this.bgTaskMeta.set(t.id, {
          type: t.type,
          since: now,
          ...(t.ownedBySubagent ? { ownedBySubagent: true } : {}),
        });
      } else if (t.ownedBySubagent) {
        prev.ownedBySubagent = true;
      }
    }
    for (const id of [...this.bgTaskMeta.keys()]) {
      if (!this.backgroundTasks.has(id)) this.bgTaskMeta.delete(id);
    }
    return before !== [...this.backgroundTasks.keys()].join("\u0000");
  }

  private updateRunState(): void {
    const next: RunState = this.processing
      ? "working"
      : this.backgroundTasks.size > 0
        ? "waiting"
        : this.scheduled !== null
          ? "sleeping"
          : "idle";
    if (next === this.runState) return;
    const prev = this.runState;
    this.runState = next;
    if (next === "waiting") {
      const descs = [...this.backgroundTasks.values()].filter(Boolean);
      const label =
        descs.length === 1
          ? descs[0]
          : `${this.backgroundTasks.size} background tasks${descs[0] ? `: ${descs[0]}…` : ""}`;
      this.setActivity(`waiting on ${label}`);
    } else if (next === "sleeping") {
      // Time only: the reason is already in the SCHEDULED banner, and the
      // label must fit an agent pill and a message header on a phone.
      this.setActivity(`sleeping until ${formatClock(this.scheduled!.at)}`);
    } else if (prev === "waiting" || prev === "sleeping") {
      this.setActivity(null);
    }
    this.emit("runState", next);
  }

  async send(message: string): Promise<void> {
    if (this.starting) await this.starting.catch(() => {});
    if (this.restartPending && this.runState === "idle") this.closeQuery();
    if (this.queryInstance) {
      this.pushMessage(message);
      return;
    }
    const start = this.startQuery(message);
    this.starting = start;
    try {
      await start;
    } finally {
      if (this.starting === start) this.starting = null;
    }
  }

  // Replaced by the snap tests with a player of recorded frames.
  static sdk: SdkModule | null = null;

  private static async loadSdk(): Promise<SdkModule> {
    return ClaudeSession.sdk ?? (await import("@anthropic-ai/claude-agent-sdk"));
  }

  // Tools the panel serves this session in-process (a project's lead, or a
  // worker it started). Runtime only: the server sets them again on restore.
  private panelTools: PanelToolset | null = null;

  setPanelTools(tools: PanelToolset | null): void {
    this.panelTools = tools;
    this.restartForOptions();
  }

  private async startQuery(message: string): Promise<void> {
    const generation = this.generation;
    const sdk = await ClaudeSession.loadSdk();
    const { query } = sdk;
    if (generation !== this.generation) return;

    const { iterable, controller } = createInputStream();
    this.inputController = controller;
    this.abortController = new AbortController();
    if (this.setBackgroundTasks([])) this.emit("backgroundTasks", []);

    const options = this.buildOptions(sdk);
    this.launched = {
      model: this.config.model,
      effort: this.config.effort,
      fast: this.config.fast,
    };

    this.queryInstance = query({
      prompt: iterable,
      options,
    });

    this.startIterating();
    this.pushMessage(message);

    this.queryInstance
      .supportedCommands()
      .then((cmds) => {
        const commands: CommandInfo[] = cmds.map((c) => ({
          name: c.name,
          description: c.description,
          argumentHint: c.argumentHint,
          aliases: c.aliases,
        }));
        this.emit("commands", commands);
      })
      .catch(() => {});
  }

  private pushMessage(message: string): void {
    this.lastPushed = message;
    this.expectingTurn = true;
    const userMsg: SDKUserMessage = {
      type: "user",
      message: { role: "user", content: message },
      parent_tool_use_id: null,
    };
    this.inputController!.push(userMsg);
    this.processing = true;
    this.awaitingFirstOutput = true;
    this.turnStartTime = Date.now();
    this.stepCounter = 0;
    this.turnThinking = { tokens: 0, durationMs: 0 };
    this.updateRunState();
  }

  private startIterating(): void {
    if (this.iterating) return;
    this.iterating = true;

    const thisQuery = this.queryInstance;

    void (async () => {
      try {
        for await (const msg of thisQuery!) {
          if (this.queryInstance !== thisQuery) continue;
          this.handleSDKMessage(msg);
        }
      } catch (err) {
        // Aborts WE initiate (user Stop, option and credential swaps) detach
        // the query first, so only a failure of the live query gets here.
        // Never match /abort/i instead: network failures throw "This
        // operation was aborted" and every one rendered as a silent reply.
        if (this.queryInstance !== thisQuery) return;
        const errMsg = err instanceof Error ? err.message : String(err);
        this.emit("event", { kind: "error", content: `[Claude error] ${errMsg}` });
      } finally {
        if (this.queryInstance === thisQuery) {
          const wasProcessing = this.processing;
          this.detachQuery();
          if (wasProcessing) this.emit("event", { kind: "result", content: "" });
          this.clearTrackingState();
        }
      }
    })();
  }

  private setProcessing(): void {
    if (this.processing) return;
    this.processing = true;
    this.turnStartTime = Date.now();
    this.stepCounter = 0;
    this.updateRunState();
    if (!this.expectingTurn) {
      const why = this.wakeTurn
        ? "Scheduled wake-up fired."
        : this.backgroundTasks.size > 0 || Date.now() - this.bgDrainedAt < 15_000
          ? "A background task reported back — resumed to handle its result."
          : "Resumed on its own — a wake-up or background task notification started this turn.";
      this.emit("event", { kind: "notice", level: "wakeup", content: why });
    }
  }

  private setScheduled(wake: Wake | null): void {
    const had = this.scheduled;
    this.scheduled = wake;
    this.armWake();
    this.updateRunState();
    if (had || wake) this.emit("wake", this.wake);
  }

  // The process that scheduled a wake-up fires it, even while background
  // tasks run (snap fixture claude/wakeup-bg); sending it as well would run
  // it twice. A process started since, after that one went away, does not
  // hold it (the CLI re-arms wake-ups on resume only for background jobs):
  // it is the panel's at its time.
  private wakeHeld(): boolean {
    return this.scheduled !== null && this.scheduled.holder === this.queryInstance;
  }

  private armWake(): void {
    if (this.wakeTimer) clearTimeout(this.wakeTimer);
    this.wakeTimer = null;
    const w = this.scheduled;
    if (!w || this.isRunning) return;
    const held = this.wakeHeld();
    const at = held ? Math.max(w.at, this.idleSince) + WAKE_EXPIRY_MS : w.at;
    this.wakeTimer = setTimeout(
      () => {
        this.wakeTimer = null;
        if (this.scheduled !== w || this.isRunning) return;
        if (!held) {
          this.emit("wakeDue");
          return;
        }
        this.setScheduled(null);
        this.emit("event", {
          kind: "notice",
          level: "warning",
          content: `The wake-up scheduled for ${formatClock(w.at)} did not fire.`,
        });
      },
      Math.max(0, at - Date.now()),
    );
    this.wakeTimer.unref?.();
  }

  // A wake-up no process holds. Whoever drives the session sends its prompt
  // (takeWake) once the agent is free; "wakeDue" says when to look.
  get wakeDue(): boolean {
    const w = this.scheduled;
    return !!w && !this.isRunning && !this.wakeHeld() && Date.now() >= w.at;
  }

  takeWake(): { prompt: string; reason: string } | null {
    const wake = this.scheduled;
    if (!wake) return null;
    this.setScheduled(null);
    // An empty prompt, or the /loop sentinel only the CLI's own fire expands.
    const prompt = /^(<<autonomous-loop(-dynamic)?>>)?$/.test(wake.prompt)
      ? `Your scheduled wake-up is due${wake.reason ? `: ${wake.reason}` : "."}`
      : wake.prompt;
    return { prompt, reason: wake.reason };
  }

  // Swap credentials/env for this session. The env is baked into the SDK
  // child process at query start; the next send() starts a fresh query that
  // resumes the same session id (session transcripts are local files, valid
  // across accounts).
  setProviderEnv(env: Record<string, string> | undefined): void {
    this.config.providerEnv = env;
    this.restartForOptions();
  }

  // Replace the CLI process so a changed launch option applies. Only an idle
  // one: a running turn, background work and a pending wake-up all live in
  // that process, so otherwise the swap waits for a send that finds it idle.
  private restartForOptions(): void {
    if (!this.queryInstance) return;
    if (this.runState === "idle") this.closeQuery();
    else this.restartPending = true;
  }

  // A changed option waits for the process to be idle (see above).
  get optionsPending(): boolean {
    return this.restartPending;
  }

  // Model, effort and fast mode the next turn will actually run with: the
  // live process's, unless the next send replaces it first.
  get nextTurnOptions(): { model?: string; effort?: string; fast?: boolean } {
    const replaced = !this.queryInstance || (this.restartPending && this.runState === "idle");
    return replaced || !this.launched
      ? { model: this.config.model, effort: this.config.effort, fast: this.config.fast }
      : this.launched;
  }

  private handleRateLimitInfo(info: Record<string, unknown>): void {
    this.rejection = info.status === "rejected" ? info : null;
  }

  // A turn the API refused with a 429: the CLI ends it with an API-error
  // message, one per refused turn (snap fixture claude/usage-limit). Its
  // rate_limit_event comes first but not on every turn, so it only tells
  // whether a usage limit stands; any other 429 (load, throttling) is a
  // plain error.
  private refused(text: string, info = this.rejection): void {
    if (!info) {
      this.emit("event", { kind: "error", content: text || "The API refused the request (429)." });
      return;
    }
    this.emit("rateLimit", {
      rateLimitType: info.rateLimitType as string | undefined,
      resetsAt: info.resetsAt as number | undefined,
    });
    const kind = (info.rateLimitType as string) ?? "usage";
    const label = kind.replace(/_/g, "-");
    const resetsAt = info.resetsAt as number | undefined;
    const resetStr = resetsAt ? ` Resets at ${new Date(resetsAt * 1000).toLocaleString()}.` : "";
    this.emit("event", { kind: "error", content: `Usage limit reached (${label}).${resetStr}` });
  }

  // Debug-only (gated behind AGENT_TEAM_DEBUG on the server): inject the
  // exact rejection the SDK would emit, to exercise the recovery pipeline
  // end-to-end without burning a real quota window.
  simulateRateLimit(info: { rateLimitType?: string; resetsAt?: number }): void {
    this.refused("", { status: "rejected", ...info });
  }

  // Stop a running subagent task. The SDK emits a task_notification with
  // status "stopped", which flows back through the normal event pipeline.
  async stopTask(taskId: string): Promise<void> {
    if (!this.queryInstance) throw new Error("No active session");
    await this.queryInstance.stopTask(taskId);
  }

  private cleanupTask(taskId: string): void {
    this.taskStartedAt.delete(taskId);
    const commandToolUseId = this.taskInfo.get(taskId)?.toolUseId;
    if (commandToolUseId) this.toolCommands.delete(commandToolUseId);
    this.agentTaskIds.delete(taskId);
    this.taskInfo.delete(taskId);
    this.nestedTaskToParent.delete(taskId);
    const toolUseId = this.taskToToolUse.get(taskId);
    if (toolUseId) {
      this.taskToToolUse.delete(taskId);
      this.subagentToolMap.delete(toolUseId);
      this.nestedToolUseToParent.delete(toolUseId);
    }
    const spawn = this.agentSpawnToolUse.get(taskId);
    if (spawn && this.subagentToolMap.get(spawn) === taskId) this.subagentToolMap.delete(spawn);
  }

  // A tool call is answered: forget what was kept to render it, unless a
  // task started by it is still running (it may yet become a card showing
  // the command).
  // How long since the call or task started, once: its result or end.
  private elapsed(started: Map<string, number>, id: string | undefined): number | undefined {
    const at = id ? started.get(id) : undefined;
    if (at == null) return undefined;
    started.delete(id!);
    return Date.now() - at;
  }

  private forgetToolUse(toolUseId: string | undefined): void {
    if (!toolUseId) return;
    this.agentToolUseIds.delete(toolUseId);
    for (const info of this.taskInfo.values()) if (info.toolUseId === toolUseId) return;
    this.toolCommands.delete(toolUseId);
  }

  private clearTrackingState(): void {
    this.subagentToolMap.clear();
    this.nestedToolUseToParent.clear();
    this.nestedTaskToParent.clear();
    this.taskToToolUse.clear();
    this.agentSpawnToolUse.clear();
    this.agentTaskIds.clear();
    this.taskInfo.clear();
    this.toolCommands.clear();
    this.toolStartedAt.clear();
    this.taskStartedAt.clear();
    this.agentToolUseIds.clear();
    this.pendingNested.clear();
    // A pending wake-up outlives the process: its label stays.
    if (this.runState !== "sleeping") this.setActivity(null);
    this.wakeTurn = false;
    this.promptBehindWake = false;
    this.scheduleCalls.clear();
    if (this.setBackgroundTasks([])) this.emit("backgroundTasks", []);
    this.updateRunState();
    this.armWake();
  }

  // Forget the query; its loop then sees it is no longer current and stays
  // silent. Everything the CLI process was running in the background died
  // with it, so the cards still open are closed as stopped.
  private detachQuery(): void {
    this.queryInstance = null;
    this.inputController = null;
    this.abortController = null;
    this.launched = null;
    this.initModel = undefined;
    this.iterating = false;
    this.processing = false;
    this.restartPending = false;
    this.interruptRequested = false;
    this.rejection = null;
    for (const taskId of this.taskInfo.keys()) this.closedTasks.add(taskId);
    for (const taskId of this.agentTaskIds) {
      this.closedTasks.add(taskId);
      const done: StreamEvent = {
        kind: "subagent_done",
        content: "",
        toolUseId: this.taskToToolUse.get(taskId),
        subagent: {
          taskId,
          description: "",
          status: "stopped",
          ...withDuration(this.elapsed(this.taskStartedAt, taskId)),
        },
      };
      const parent = this.nestedTaskToParent.get(taskId);
      if (parent) this.emitNestedEvent(parent, done);
      else this.emit("event", done);
    }
  }

  private closeQuery(): void {
    this.abortController?.abort();
    this.queryInstance?.close();
    this.inputController?.end();
    this.detachQuery();
    this.clearTrackingState();
  }

  // Transient "what is the agent doing right now" label (compacting, a long
  // tool call, a hook...). Null clears it. Emitted only on change.
  private setActivity(activity: string | null): void {
    if (activity === this.activity) return;
    this.longCall = null;
    this.activity = activity;
    this.emit("activity", activity);
  }

  // The model answered: a retry's label is over (it stayed up for the rest
  // of the turn, tools running under it).
  private retried(): void {
    if (this.activity?.startsWith("retrying (")) this.setActivity(null);
  }

  // Messages we deliberately do not render. Everything else that falls
  // through is reported on the "unhandled" channel so it shows up in the
  // logs instead of vanishing.
  private static readonly SILENT_TYPES = new Set([
    "keep_alive",
    "tool_use_summary",
    "prompt_suggestion",
    "control_request",
    "control_response",
    "control_cancel_request",
  ]);
  private static readonly SILENT_SYSTEM_SUBTYPES = new Set([
    "init",
    "task_updated",
    "hook_progress",
    "thinking_tokens",
  ]);

  private reportUnhandled(msg: SDKMessage): void {
    const m = msg as unknown as Record<string, unknown>;
    const key = `${String(m.type)}${typeof m.subtype === "string" && m.subtype ? "/" + m.subtype : ""}`;
    if (!this.unhandledSeen.has(key)) {
      this.unhandledSeen.add(key);
      console.warn(`[session] unhandled SDK message: ${key}`);
    }
    this.emit("unhandled", msg);
  }

  private noteCommand(toolUseId: string, block: Record<string, unknown>): void {
    if (block.name === "Agent" || block.name === "Task") this.agentToolUseIds.add(toolUseId);
    if (block.name !== "Bash") return;
    const command = (block.input as Record<string, unknown> | undefined)?.command;
    if (typeof command === "string") this.toolCommands.set(toolUseId, command);
  }

  // Open a card for a non-agent task the CLI announced (background shell,
  // Monitor...). Idempotent: nothing happens for unknown or carded tasks.
  private startTaskCard(taskId: string): void {
    const info = this.taskInfo.get(taskId);
    if (!info || this.agentTaskIds.has(taskId)) return;
    const { toolUseId, type, description, parent } = info;
    if (toolUseId) {
      this.subagentToolMap.set(toolUseId, taskId);
      this.taskToToolUse.set(taskId, toolUseId);
    }
    this.agentTaskIds.add(taskId);
    if (parent) this.nestedTaskToParent.set(taskId, parent);
    const command = toolUseId ? this.toolCommands.get(toolUseId) : undefined;
    const startEvent = {
      kind: "subagent_start",
      content: description,
      toolUseId,
      subagent: {
        taskId,
        description,
        // The card must stand on its own: the command it is running.
        ...(command && { prompt: fenced(command, "bash") }),
        agentType: backgroundTaskLabel(type),
        taskType: type,
        status: "running",
        events: [],
      },
    } as StreamEvent;
    if (parent) this.emitNestedEvent(parent, startEvent);
    else this.emit("event", startEvent);
  }

  // Wrap an inner event once per ancestor so the outermost carrier always
  // names a task that has a top-level subagent_start. A grandchild's events
  // addressed to the grandchild alone found no owner in the message and
  // became a phantom, permanently running card.
  private wrapToRoot(taskId: string, inner: StreamEvent): StreamEvent {
    let ev = inner;
    let id: string | undefined = taskId;
    while (id) {
      ev = {
        kind: "subagent_progress",
        content: "",
        toolUseId: this.taskToToolUse.get(id),
        subagent: { taskId: id, description: "", _innerEvent: ev },
      };
      id = this.nestedTaskToParent.get(id);
    }
    return ev;
  }

  private emitNestedEvent(parentTaskId: string, innerEvent: StreamEvent): void {
    this.emit("event", this.wrapToRoot(parentTaskId, innerEvent));
  }

  private emitInner(_parentToolUseId: string, taskId: string, inner: StreamEvent): void {
    this.emit("event", this.wrapToRoot(taskId, inner));
  }

  private static readonly MAX_PARKED = 200;
  private parkNested(parentToolUseId: string, inner: StreamEvent): void {
    const list = this.pendingNested.get(parentToolUseId) ?? [];
    if (list.length < ClaudeSession.MAX_PARKED) list.push(inner);
    this.pendingNested.set(parentToolUseId, list);
  }

  private handleSDKMessage(msg: SDKMessage): void {
    if ("session_id" in msg && msg.session_id) {
      this.sessionId = msg.session_id;
    }

    const raw = msg as unknown as Record<string, unknown>;
    if (raw.type === "command_lifecycle") {
      // A command of the CLI's own starts a turn: ours carry no uuid and get
      // no lifecycle. A fired wake-up's names its source and time (snap
      // fixture claude/wakeup-bg); taken as the turn's start, a message sent
      // meanwhile queues behind it (claude/wakeup-queued).
      if (raw.state === "started") {
        this.wakeTurn = raw.wakeup_source === "loop_wakeup";
        // One the model scheduled while this fire waited stays pending.
        const at = typeof raw.scheduled_for === "number" ? raw.scheduled_for : null;
        // Wake-ups fall on minute boundaries: half a minute tells them apart.
        const fired =
          this.wakeTurn &&
          this.scheduled !== null &&
          (at === null || Math.abs(at - this.scheduled.at) < 30_000);
        // Working before the wake-up goes: no idle in between to move the
        // queue.
        if (!this.processing) this.setProcessing();
        else if (this.wakeTurn && this.expectingTurn && this.awaitingFirstOutput) {
          // The CLI took its fire before our prompt: the output that
          // follows is the wake-up's, our prompt's turn comes after.
          this.promptBehindWake = true;
          this.emit("event", {
            kind: "notice",
            level: "wakeup",
            content: "Scheduled wake-up fired.",
          });
        }
        if (fired) this.setScheduled(null);
      }
      return;
    }

    switch (msg.type) {
      case "assistant":
        // Subagent output (parent_tool_use_id set) streams while the main
        // agent may be idle-but-waiting; only the main agent's own blocks
        // mean a turn is in progress.
        if (!msg.parent_tool_use_id) {
          this.awaitingFirstOutput = false;
          this.setProcessing();
          this.retried();
          const usage = msg.message?.usage as unknown as Record<string, number> | undefined;
          const model = (msg.message as unknown as { model?: string } | undefined)?.model;
          this.noteCallUsage(usage, model);
        }
        this.handleAssistantMessage(msg);
        break;

      case "user":
        this.handleUserMessage(msg);
        break;

      case "stream_event":
        if (!msg.parent_tool_use_id) {
          this.awaitingFirstOutput = false;
          this.setProcessing();
          this.retried();
        }
        this.handlePartialMessage(msg);
        break;

      case "result":
        this.handleResult(msg);
        break;

      // Subscription rate-limit info (claude.ai plans). The CLI emits these
      // routinely with status "allowed"; a "rejected" one says a usage limit
      // stands, which the refused turn's API-error message reports (refused).
      case "rate_limit_event": {
        const info = (msg as unknown as Record<string, unknown>).rate_limit_info as
          Record<string, unknown> | undefined;
        if (info) this.handleRateLimitInfo(info);
        break;
      }

      case "tool_progress": {
        const tp = msg as unknown as Record<string, unknown>;
        // Subagent tool progress is covered by task_progress.
        if (tp.parent_tool_use_id || tp.task_id) break;
        const secs = Math.round((tp.elapsed_time_seconds as number) ?? 0);
        this.setActivity(`${tp.tool_name as string} · ${secs}s`);
        this.longCall = tp.tool_use_id as string;
        break;
      }

      case "auth_status": {
        const a = msg as unknown as Record<string, unknown>;
        if (a.error) {
          // The CLI reports this and keeps going (re-auth, retry); the
          // reply must not be finalized mid-turn.
          this.emit("event", {
            kind: "notice",
            level: "error",
            content: `Authentication failed: ${a.error as string}`,
          });
        } else if (a.isAuthenticating) {
          this.emit("event", {
            kind: "notice",
            level: "warning",
            content: `Authenticating… ${((a.output as string[]) ?? []).join(" ")}`.trim(),
          });
        }
        break;
      }

      case "conversation_reset": {
        const r = msg as unknown as Record<string, unknown>;
        if (r.new_conversation_id) this.sessionId = r.new_conversation_id as string;
        this.lastCallUsage = null;
        this.emit("event", {
          kind: "notice",
          level: "notice",
          content: "Conversation reset — the next message starts a fresh context.",
        });
        break;
      }

      case "system": {
        const sys = msg as Record<string, unknown>;
        if (sys.subtype === "task_updated") {
          const patch = sys.patch as Record<string, unknown> | undefined;
          if (patch?.is_backgrounded === true) this.startTaskCard(sys.task_id as string);
          break;
        }
        if (sys.subtype === "background_tasks_changed") {
          const had = this.backgroundTasks.size > 0;
          const changed = this.setBackgroundTasks(
            ((sys.tasks as Array<Record<string, unknown>>) ?? [])
              .filter((t) => !t.ambient)
              .map((t) => ({
                id: t.task_id as string,
                type: (t.task_type as string) ?? "",
                description: (t.description as string) ?? "",
                ownedBySubagent: t.owned_by_subagent === true,
              })),
          );
          if (had && this.backgroundTasks.size === 0) this.bgDrainedAt = Date.now();
          // Whatever is live in the background has a card (a command moved
          // there after it started included).
          for (const id of this.backgroundTasks.keys()) this.startTaskCard(id);
          this.updateRunState();
          if (changed) this.emit("backgroundTasks", this.backgroundTaskList);
          break;
        }
        if (this.handleSystemBanner(sys)) break;
        if (sys.subtype === "init" && typeof sys.model === "string") {
          this.initModel = sys.model;
        }
        if (sys.subtype === "init" && "effort" in sys) {
          this.effectiveEffort = (sys.effort as string | null) ?? null;
        }
        if (sys.subtype === "init" && this.config.fast && sys.fast_mode_state !== "on") {
          // Asked for fast mode but the CLI is not running it; say why
          // rather than silently billing at standard speed.
          const reason = (sys.fast_mode_disabled_reason as string | undefined) ?? "unavailable";
          const state = (sys.fast_mode_state as string | undefined) ?? "off";
          this.emit("event", {
            kind: "notice",
            level: "warning",
            content: `Fast mode is ${state} for this session (${reason}).`,
          });
        }
        if (sys.subtype === "commands_changed" && Array.isArray(sys.commands)) {
          const commands: CommandInfo[] = (sys.commands as Array<Record<string, unknown>>).map(
            (c) => ({
              name: c.name as string,
              description: c.description as string,
              argumentHint: c.argumentHint as string,
              aliases: c.aliases as string[] | undefined,
            }),
          );
          this.emit("commands", commands);
        } else if (sys.subtype === "task_started") {
          // task_started fires for every SDK task type: Task-tool subagents
          // (local_agent), background Bash commands (local_bash), Monitor
          // watches (local_monitor), workflow runs... Every one gets a card
          // in the transcript with a Cancel button — background work is
          // what the agent is waiting on. The card's label is the subagent
          // type for agents and the task kind ("shell", "monitor") otherwise.
          // Housekeeping tasks (skip_transcript) stay out of the transcript.
          if (sys.skip_transcript || sys.ambient) break;
          // From the call that started it: a foreground command is announced
          // only once it has run a few seconds, and may be moved to the
          // background later (snap fixture claude/bash-long).
          const call = this.toolStartedAt.get(sys.tool_use_id as string);
          this.taskStartedAt.set(sys.task_id as string, call ?? Date.now());
          const taskType = sys.task_type as string | undefined;
          const isAgentTask = taskType ? taskType === "local_agent" : sys.subagent_type != null;
          const taskId = sys.task_id as string;
          const toolUseId = sys.tool_use_id as string | undefined;
          const parentTaskId = toolUseId ? this.nestedToolUseToParent.get(toolUseId) : undefined;
          if (!isAgentTask) {
            // A foreground command is an ordinary tool call, already shown
            // with its command and output; only work the agent left running
            // in the background (or a watcher) is a card.
            this.taskInfo.set(taskId, {
              toolUseId,
              type: taskType ?? "",
              description: (sys.description as string) ?? "",
              parent: parentTaskId,
            });
            const background =
              sys.is_backgrounded === true ||
              taskType === "local_monitor" ||
              taskType === "local_workflow";
            if (!background) break;
            this.startTaskCard(taskId);
            break;
          }
          if (toolUseId) {
            this.subagentToolMap.set(toolUseId, taskId);
            this.taskToToolUse.set(taskId, toolUseId);
            if (!this.agentSpawnToolUse.has(taskId)) this.agentSpawnToolUse.set(taskId, toolUseId);
          }
          const spawn = this.agentSpawnToolUse.get(taskId);
          if (spawn && spawn !== toolUseId) this.subagentToolMap.set(spawn, taskId);
          this.agentTaskIds.add(taskId);
          if (parentTaskId) this.nestedTaskToParent.set(taskId, parentTaskId);
          const parked: StreamEvent[] = [];
          for (const id of new Set([spawn, toolUseId])) {
            if (!id) continue;
            parked.push(...(this.pendingNested.get(id) ?? []));
            this.pendingNested.delete(id);
          }
          const startEvent = {
            kind: "subagent_start",
            content: (sys.description as string) ?? "",
            toolUseId,
            subagent: {
              taskId,
              description: (sys.description as string) ?? "",
              prompt: sys.prompt as string | undefined,
              agentType: sys.subagent_type as string | undefined,
              taskType: taskType ?? "local_agent",
              status: "running",
              events: [],
            },
          } as StreamEvent;
          if (parentTaskId) {
            this.emitNestedEvent(parentTaskId, startEvent);
          } else {
            this.emit("event", startEvent);
          }
          for (const inner of parked) {
            if (inner.kind === "tool_use" && inner.toolUseId) {
              this.nestedToolUseToParent.set(inner.toolUseId, taskId);
            }
            this.emitNestedEvent(taskId, inner);
          }
        } else if (sys.subtype === "task_progress") {
          const taskId = sys.task_id as string;
          if (!this.agentTaskIds.has(taskId)) break;
          const parentTaskId = this.nestedTaskToParent.get(taskId);
          const progressEvent = {
            kind: "subagent_progress",
            content: (sys.summary as string) ?? "",
            toolUseId: sys.tool_use_id as string | undefined,
            subagent: {
              taskId,
              description: (sys.description as string) ?? "",
              agentType: sys.subagent_type as string | undefined,
              status: "running",
              lastTool: sys.last_tool_name as string | undefined,
              usage: sys.usage
                ? {
                    totalTokens: (sys.usage as Record<string, number>).total_tokens ?? 0,
                    toolUses: (sys.usage as Record<string, number>).tool_uses ?? 0,
                    durationMs: (sys.usage as Record<string, number>).duration_ms ?? 0,
                  }
                : undefined,
              summary: sys.summary as string | undefined,
            },
          } as StreamEvent;
          if (parentTaskId) {
            this.emitNestedEvent(parentTaskId, progressEvent);
          } else {
            this.emit("event", progressEvent);
          }
        } else if (sys.subtype === "task_notification") {
          const taskId = sys.task_id as string;
          if (!this.agentTaskIds.has(taskId)) {
            const known = this.taskInfo.has(taskId) || this.closedTasks.delete(taskId);
            this.cleanupTask(taskId);
            if (sys.status === "stopped" && !known) {
              this.emit("event", {
                kind: "notice",
                level: "warning",
                content:
                  "A background task from the previous session was found stopped (the process that ran it is gone); its result was not delivered.",
              });
            }
            break;
          }
          const parentTaskId = this.nestedTaskToParent.get(taskId);
          const doneEvent = {
            kind: "subagent_done",
            content: (sys.summary as string) ?? "",
            toolUseId: sys.tool_use_id as string | undefined,
            subagent: {
              taskId,
              description: "",
              status: sys.status as SubAgentInfo["status"],
              ...withDuration(this.elapsed(this.taskStartedAt, taskId)),
              usage: sys.usage
                ? {
                    totalTokens: (sys.usage as Record<string, number>).total_tokens ?? 0,
                    toolUses: (sys.usage as Record<string, number>).tool_uses ?? 0,
                    durationMs: (sys.usage as Record<string, number>).duration_ms ?? 0,
                  }
                : undefined,
              summary: sys.summary as string | undefined,
            },
          } as StreamEvent;
          if (parentTaskId) {
            this.emitNestedEvent(parentTaskId, doneEvent);
          } else {
            this.emit("event", doneEvent);
          }
          this.cleanupTask(taskId);
        } else if (sys.subtype === "model_refusal_fallback") {
          const from = (sys.original_model as string) ?? "unknown";
          const to = (sys.fallback_model as string) ?? "unknown";
          // The turn continues on the fallback model: a banner, not an error
          // that would finalize the reply and split it into two bubbles.
          this.emit("event", {
            kind: "notice",
            level: "warning",
            content: `Model refused and fell back: ${from} → ${to}`,
          });
        } else if (sys.subtype === "model_refusal_no_fallback") {
          const category = (sys.category as string) ?? "";
          this.emit("event", {
            kind: "error",
            content: `Model refused${category ? ` (${category})` : ""} — no fallback configured`,
          });
        } else if (sys.subtype === "compact_boundary") {
          const meta = sys.compact_metadata as Record<string, unknown> | undefined;
          const pre = (meta?.pre_tokens as number) ?? 0;
          const post = (meta?.post_tokens as number) ?? 0;
          const dur = (meta?.duration_ms as number) ?? 0;
          const trigger = (meta?.trigger as string) ?? "auto";
          this.emit("event", {
            kind: "compact",
            content: `Context compacted (${trigger}): ${pre} → ${post} tokens, ${(dur / 1000).toFixed(1)}s`,
          });
        } else if (!ClaudeSession.SILENT_SYSTEM_SUBTYPES.has(sys.subtype as string)) {
          this.reportUnhandled(msg);
        }
        break;
      }

      default:
        if (!ClaudeSession.SILENT_TYPES.has((msg as { type: string }).type)) {
          this.reportUnhandled(msg);
        }
        break;
    }
  }

  // System messages that map to a banner/activity rather than to the task
  // machinery. Returns true when handled.
  private handleSystemBanner(sys: Record<string, unknown>): boolean {
    const notice = (content: string, level: NoticeLevel, extra: Partial<StreamEvent> = {}) =>
      this.emit("event", { kind: "notice", level, content, ...extra });

    switch (sys.subtype) {
      case "local_command_output": {
        // Output of a slash command run by the CLI (/compact, /cost...) —
        // shown as the reply text, exactly like the terminal does.
        const content = (sys.content as string) ?? "";
        if (content.trim()) this.emit("event", { kind: "text_delta", content });
        return true;
      }
      case "informational": {
        const content = (sys.content as string) ?? "";
        if (!content.trim()) return true;
        const level = sys.prevent_continuation
          ? "warning"
          : ((sys.level as NoticeLevel | undefined) ?? "notice");
        notice(content, level, { toolUseId: sys.tool_use_id as string | undefined });
        return true;
      }
      case "notification": {
        const text = (sys.text as string) ?? "";
        if (!text.trim()) return true;
        const priority = sys.priority as string;
        notice(text, priority === "high" || priority === "immediate" ? "warning" : "notice");
        return true;
      }
      case "api_retry": {
        const attempt = sys.attempt as number;
        const max = sys.max_retries as number;
        const delay = Math.round(((sys.retry_delay_ms as number) ?? 0) / 1000);
        const status = sys.error_status != null ? ` HTTP ${sys.error_status as number}` : "";
        const reason =
          sys.error && sys.error !== "unknown" ? ` (${str(sys.error).replace(/_/g, " ")})` : "";
        this.emit("event", {
          kind: "retry",
          level: "warning",
          content: `API retry ${attempt}/${max} in ${delay}s —${status}${reason}`,
        });
        this.setActivity(`retrying (${attempt}/${max})`);
        return true;
      }
      case "status": {
        const status = sys.status as string | null;
        if (sys.compact_result === "failed") {
          notice(
            `Context compaction failed: ${(sys.compact_error as string) ?? "unknown error"}`,
            "warning",
          );
        }
        if (status === "compacting") this.setActivity("compacting context");
        else if (this.activity === "compacting context") this.setActivity(null);
        return true;
      }
      case "permission_denied": {
        const reason = sys.decision_reason ? `: ${sys.decision_reason as string}` : "";
        const by = sys.decision_reason_type ? ` (${sys.decision_reason_type as string})` : "";
        notice(`Permission denied for ${sys.tool_name as string}${by}${reason}`, "warning", {
          toolUseId: sys.tool_use_id as string | undefined,
        });
        return true;
      }
      case "hook_started":
        this.setActivity(`hook: ${sys.hook_name as string}`);
        return true;
      case "hook_response": {
        if (this.activity?.startsWith("hook:")) this.setActivity(null);
        if (sys.outcome === "error") {
          const detail = ((sys.stderr as string) || (sys.output as string) || "").trim();
          notice(
            `Hook ${sys.hook_name as string} (${sys.hook_event as string}) failed${detail ? `: ${detail.slice(0, 400)}` : ""}`,
            "warning",
          );
        }
        return true;
      }
      // Disk full or over quota: the transcript lost lines, which a resume
      // will miss.
      case "session_writes_lost": {
        const lost = (sys.lost as string[] | undefined) ?? [];
        if (lost.includes("transcript")) {
          notice(
            `The session's transcript could not be saved (${(sys.error_code as string) ?? "disk error"}): resuming it may miss part of the conversation.`,
            "warning",
          );
        }
        return true;
      }
      case "session_state_changed": {
        const state = sys.state as string;
        if (state === "requires_action") this.setActivity("waiting for input");
        else if (state === "idle") this.setActivity(null);
        return true;
      }
      default:
        return false;
    }
  }

  private handleAssistantMessage(msg: SDKAssistantMessage): void {
    const content = msg.message?.content;
    if (!content || !Array.isArray(content)) return;

    const parentToolUseId = msg.parent_tool_use_id ?? undefined;

    if (parentToolUseId) {
      const taskId = this.subagentToolMap.get(parentToolUseId);
      for (const block of content) {
        const b = block as unknown as Record<string, unknown>;
        const blockType = b.type as string;
        let ev: StreamEvent | null = null;
        if (blockType === "thinking") {
          const text = b.thinking as string;
          if (text) ev = { kind: "thinking", content: text };
        } else if (blockType === "text") {
          const text = (b.text as string)?.trim();
          if (text) ev = { kind: "text", content: text };
        } else if (blockType === "tool_use") {
          const innerToolId = b.id as string;
          // Mark this tool_use as belonging to a subagent so task_started
          // for it gets routed as a nested event, not a top-level subagent.
          if (taskId) this.nestedToolUseToParent.set(innerToolId, taskId);
          this.noteCommand(innerToolId, b);
          const startedAt = Date.now();
          this.toolStartedAt.set(innerToolId, startedAt);
          ev = {
            kind: "tool_use",
            content: formatToolUse(b),
            toolName: b.name as string,
            toolUseId: innerToolId,
            toolInput: extractToolInput(b),
            startedAt,
          };
        } else if (blockType === "tool_result") {
          const rc = toolResultText(b.content);
          const durationMs = this.elapsed(this.toolStartedAt, b.tool_use_id as string | undefined);
          if (rc) {
            ev = {
              kind: "tool_result",
              content: rc,
              toolUseId: b.tool_use_id as string | undefined,
              ...withDuration(durationMs),
            };
          }
          this.forgetToolUse(b.tool_use_id as string | undefined);
        }
        if (!ev) continue;
        if (taskId) this.emitInner(parentToolUseId, taskId, ev);
        else this.parkNested(parentToolUseId, ev);
      }
      return;
    }

    if ((msg as { error?: string }).error === "rate_limit") {
      const text = content
        .map((b) => (b.type === "text" ? b.text : ""))
        .join("")
        .trim();
      this.refused(text);
    }

    this.stepCounter++;
    const step = this.stepCounter;

    for (const block of content) {
      const b = block as unknown as Record<string, unknown>;
      const blockType = b.type as string;

      if (blockType === "thinking") {
        const text = b.thinking as string;
        const durationMs = this.thinkingStartedAt ? Date.now() - this.thinkingStartedAt : undefined;
        this.thinkingStartedAt = 0;
        if (durationMs != null) this.turnThinking.durationMs += durationMs;
        if (text) {
          this.thinkingInCall = true;
          this.emit("event", { kind: "thinking", content: text, step, durationMs });
        } else if (durationMs != null) {
          // A block whose text is not returned: nothing to keep, but the live
          // view must still end here, not when the next block lands.
          this.emit("event", { kind: "thinking_delta", content: "", durationMs });
        }
      } else if (blockType === "text") {
        const text = (b.text as string)?.trim();
        if (text) {
          this.emit("event", { kind: "text", content: text, step });
        }
      } else if (blockType === "tool_use") {
        const toolId = b.id as string;
        const toolInput = extractToolInput(b);
        this.noteCommand(toolId, b);
        const startedAt = Date.now();
        this.toolStartedAt.set(toolId, startedAt);
        this.emit("event", {
          kind: "tool_use",
          content: formatToolUse(b),
          toolName: b.name as string,
          toolInput,
          toolUseId: toolId,
          step,
          startedAt,
        });
        if (b.name === "ScheduleWakeup") {
          this.scheduleCalls.set(toolId, (b.input as Record<string, unknown>) ?? {});
        }
      } else if (blockType === "tool_result") {
        const resultContent = toolResultText(b.content);
        const durationMs = this.elapsed(this.toolStartedAt, b.tool_use_id as string | undefined);
        if (resultContent) {
          this.emit("event", {
            kind: "tool_result",
            content: resultContent,
            toolUseId: b.tool_use_id as string | undefined,
            step,
            ...withDuration(durationMs),
          });
        }
        this.forgetToolUse(b.tool_use_id as string | undefined);
      }
    }
  }

  private handleUserMessage(msg: Record<string, unknown>): void {
    const parentToolUseId = msg.parent_tool_use_id as string | undefined;
    const message = msg.message as Record<string, unknown> | undefined;
    if (!message) return;
    const content = message.content;
    if (msg.isReplay) return;

    // A user turn the CLI started on its own (scheduled wake-up, /loop) is
    // plain text rather than tool results, and it arrives between turns.
    // Show it so the reply that follows has a visible cause. Our own prompt
    // is not echoed, but guard anyway. Text the CLI injects mid-turn — a
    // skill's instructions after a Skill call, the "[Image: ...]" note next
    // to an image tool_result, reminders — is part of the running turn, not
    // a wake-up.
    const hasToolResult =
      Array.isArray(content) &&
      (content as Array<Record<string, unknown>>).some((c) => c.type === "tool_result");
    // shouldQuery=false frames are appended to the transcript without a turn.
    const startsTurn = msg.shouldQuery !== false && !msg.isSynthetic;
    const expansion = this.expectingTurn && this.awaitingFirstOutput;
    if (!parentToolUseId && (!this.processing || expansion) && !hasToolResult && startsTurn) {
      const text =
        typeof content === "string"
          ? content
          : Array.isArray(content)
            ? (content as Array<Record<string, unknown>>)
                .filter((c) => c.type === "text")
                .map((c) => c.text as string)
                .join("\n")
            : "";
      const trimmed = text.trim();
      // The CLI's note of our interrupt, sent before the result when the turn
      // had no output yet (snap fixture claude/interrupt-early): the stop.
      const stopNote =
        this.interruptRequested && trimmed.startsWith("[Request interrupted by user");
      if (trimmed && trimmed !== this.lastPushed?.trim() && !stopNote) {
        // We pushed a prompt and the turn has not started: this is the CLI's
        // expansion of it (a /skill), not something that woke the session.
        const level: NoticeLevel = expansion ? "skill" : "wakeup";
        // Suppress the generic banner: the injected text is the better one.
        this.expectingTurn = true;
        this.setProcessing();
        this.emit("event", { kind: "notice", level, content: trimmed });
      }
    }
    if (!Array.isArray(content)) return;

    for (const block of content) {
      const b = block as Record<string, unknown>;
      if (b.type !== "tool_result") continue;
      const toolUseId = b.tool_use_id as string | undefined;
      const text = toolResultText(b.content);
      const durationMs = this.elapsed(this.toolStartedAt, toolUseId);
      if (toolUseId && toolUseId === this.longCall) this.setActivity(null);

      if (text && parentToolUseId) {
        const taskId = this.subagentToolMap.get(parentToolUseId);
        const inner = {
          kind: "tool_result",
          content: text,
          toolUseId,
          ...withDuration(durationMs),
          ...(b.is_error === true && { isError: true }),
        } as StreamEvent;
        if (taskId) this.emitInner(parentToolUseId, taskId, inner);
        else this.parkNested(parentToolUseId, inner);
      } else if (text) {
        const isSubagentResult = toolUseId
          ? this.subagentToolMap.has(toolUseId) || this.agentToolUseIds.has(toolUseId)
          : false;
        this.emit("event", {
          kind: "tool_result",
          content: text,
          toolUseId,
          ...withDuration(durationMs),
          ...(isSubagentResult && { isMarkdown: true }),
          ...(b.is_error === true && { isError: true }),
        });
      }
      const schedule =
        !parentToolUseId && toolUseId ? this.scheduleCalls.get(toolUseId) : undefined;
      if (schedule) {
        this.scheduleCalls.delete(toolUseId!);
        if (b.is_error !== true) this.noteSchedule(schedule, text, msg.tool_use_result);
      }
      this.forgetToolUse(toolUseId);
    }
  }

  private handlePartialMessage(msg: SDKPartialAssistantMessage): void {
    const event = msg.event;
    if (!event) return;

    if (msg.parent_tool_use_id) return;

    const eventType = (event as unknown as Record<string, unknown>).type as string;

    if (eventType === "message_start") {
      this.thinkingInCall = false;
      const m = (
        event as unknown as { message?: { model?: string; usage?: Record<string, number> } }
      ).message;
      this.noteCallUsage(m?.usage, m?.model);
    } else if (eventType === "content_block_start") {
      const block = (event as unknown as Record<string, unknown>).content_block as
        Record<string, unknown> | undefined;
      if (block?.type === "thinking") {
        this.thinkingStartedAt = Date.now();
        // Opens the live thinking view before the first words arrive, which
        // can take a while on long thinks.
        this.emit("event", { kind: "thinking_delta", content: "" });
      }
    } else if (eventType === "message_delta") {
      const usage = (event as unknown as Record<string, unknown>).usage as
        { output_tokens_details?: { thinking_tokens?: number } } | undefined;
      const tokens = usage?.output_tokens_details?.thinking_tokens ?? 0;
      this.turnThinking.tokens += tokens;
      if (tokens && this.thinkingInCall) {
        this.emit("event", { kind: "thinking_tokens", content: "", tokens });
      }
      this.thinkingInCall = false;
    } else if (eventType === "content_block_delta") {
      const delta = (event as unknown as Record<string, unknown>).delta as
        Record<string, unknown> | undefined;
      if (!delta) return;

      const deltaType = delta.type as string;
      if (deltaType === "thinking_delta") {
        const text = delta.thinking as string;
        if (text) {
          this.emit("event", { kind: "thinking_delta", content: text });
        }
      } else if (deltaType === "text_delta") {
        const text = delta.text as string;
        if (text) {
          this.emit("event", { kind: "text_delta", content: text });
        }
      }
    }
  }

  private handleResult(msg: SDKResultMessage): void {
    const result = msg as Record<string, unknown>;
    // Resuming a session whose previous process left a background task
    // behind: the CLI queues a task-notification turn ahead of our prompt
    // and closes it with an empty result (num_turns 0, origin set) before
    // the real turn starts. Finalizing on it would render our prompt as
    // "no output" and the actual reply as a wake-up.
    if (result.num_turns === 0 && result.origin && this.expectingTurn && this.awaitingFirstOutput) {
      return;
    }
    if (msg.subtype === "success") {
      const usage = result.usage as Record<string, number> | undefined;
      if (usage) {
        this.usage.input_tokens += usage.input_tokens ?? 0;
        this.usage.output_tokens += usage.output_tokens ?? 0;
        this.usage.cache_read_tokens += usage.cache_read_input_tokens ?? 0;
        this.usage.cache_creation_tokens += usage.cache_creation_input_tokens ?? 0;
      }

      const text = (result.result as string)?.trim() ?? "";
      const context = this.lastCallUsage
        ? this.contextUsageFrom(this.lastCallUsage, result.modelUsage)
        : undefined;
      this.lastCallUsage = null;
      const effort = (this.launched ?? this.config).effort ?? this.effectiveEffort ?? undefined;
      const thinking =
        this.turnThinking.tokens || this.turnThinking.durationMs
          ? { ...this.turnThinking }
          : undefined;
      this.emit("event", { kind: "result", content: text, context, effort, thinking });
    } else if (this.interruptRequested) {
      this.emit("event", { kind: "result", content: "", interrupted: true });
    } else {
      const errResult = msg as Record<string, unknown>;
      const errList = errResult.errors as string[] | undefined;
      const errMsg =
        (errList?.length ? errList.join("\n") : undefined) ??
        (errResult.error as string) ??
        `Turn failed (${(errResult.subtype as string) ?? "unknown error"})`;
      this.emit("event", { kind: "error", content: errMsg });
    }

    this.interruptRequested = false;
    this.scheduleCalls.clear();
    this.turnThinking = { tokens: 0, durationMs: 0 };
    this.thinkingStartedAt = 0;
    this.usage.turns++;
    if (this.turnStartTime) {
      this.usage.duration_ms += Date.now() - this.turnStartTime;
      this.turnStartTime = 0;
    }
    // Our prompt that waited behind a wake-up's turn runs next, in a turn of
    // its own (snap fixture claude/wakeup-queued): still working, so the
    // queue holds what was sent meanwhile.
    this.processing = this.promptBehindWake;
    this.expectingTurn = this.promptBehindWake;
    this.awaitingFirstOutput = this.promptBehindWake;
    if (this.promptBehindWake) {
      this.turnStartTime = Date.now();
      this.stepCounter = 0;
    }
    this.promptBehindWake = false;
    this.wakeTurn = false;
    this.pendingNested.clear();
    this.closedTasks.clear();
    // Tool calls of subagents that have finished; a background subagent
    // still running keeps its entries, as its nested tasks may start after
    // the main turn's result.
    for (const [toolUseId, parent] of this.nestedToolUseToParent) {
      if (!this.agentTaskIds.has(parent)) this.nestedToolUseToParent.delete(toolUseId);
    }
    this.setActivity(null);
    this.idleSince = Date.now();
    this.updateRunState();
    this.armWake();
  }

  // A scheduled wake-up is the agent announcing what it will do next and
  // when. Surface it as a banner now, and as the idle label after the turn.
  // The CLI rounds the time up to a minute boundary and says by how much in
  // its result ("… (in 93s)", snap fixture claude/wakeup-interrupt), and
  // the time itself in the frame's tool_use_result (claude/wakeup-bg). A new
  // one replaces the pending one, in the CLI as here.
  private noteSchedule(input: Record<string, unknown>, result: string, meta: unknown): void {
    if (input.stop) {
      this.setScheduled(null);
      this.emit("event", {
        kind: "notice",
        level: "schedule",
        content: "Loop ended — no further wake-ups.",
      });
      return;
    }
    // "Wakeup not scheduled. The loop reached its maximum duration": the
    // pending one is gone too.
    if (/not scheduled/i.test(result)) {
      this.setScheduled(null);
      return;
    }
    const exact = (meta as { scheduledFor?: unknown } | undefined)?.scheduledFor;
    const delay =
      typeof exact === "number" && exact > 0
        ? Math.max(0, Math.round((exact - Date.now()) / 1000))
        : Number(/\(in (\d+)s\)/.exec(result)?.[1] ?? input.delaySeconds ?? 0);
    const at = typeof exact === "number" && exact > 0 ? exact : Date.now() + delay * 1000;
    const reason = str(input.reason ?? "").trim();
    const prompt = str(input.prompt ?? "").trim();
    this.setScheduled({ at, reason, prompt, holder: this.queryInstance });
    const when = `${formatDelay(delay)} (${formatClock(at)})`;
    const what = reason ? ` — ${reason}` : "";
    const next = prompt ? `\n\n> ${prompt.replace(/\n/g, "\n> ")}` : "";
    this.emit("event", {
      kind: "notice",
      level: "schedule",
      content: `Wake up in ${when}${input.noop ? " · no change" : ""}${what}${next}`,
    });
  }

  // Record a main-loop API call's prompt usage and surface live context growth
  // mid-turn whenever the running process's model window is known.
  private noteCallUsage(usage: Record<string, number> | undefined, model?: string): void {
    if (usage?.input_tokens == null) return;
    this.lastCallUsage = usage;
    const tokens =
      (usage.input_tokens ?? 0) +
      (usage.cache_read_input_tokens ?? 0) +
      (usage.cache_creation_input_tokens ?? 0);
    const activeModel = (this.launched ?? this.config).model ?? model ?? this.initModel;
    const window =
      (activeModel ? this.contextWindows.get(activeModel) : undefined) ??
      claudeContextWindow(activeModel);
    if (tokens > 0 && window) {
      this.emit("context", { tokens, window });
    }
  }

  // Context occupancy after this turn: what the last request carried (fresh
  // input + cached prefix + newly cached) against the model's window from
  // modelUsage. Never derive this from the result's usage: that is the sum
  // over every call of the turn, so a 10-step turn reads as 10x the context.
  private contextUsageFrom(
    usage: Record<string, number>,
    modelUsage: unknown,
  ): ContextUsage | undefined {
    const tokens =
      (usage.input_tokens ?? 0) +
      (usage.cache_read_input_tokens ?? 0) +
      (usage.cache_creation_input_tokens ?? 0);
    if (!tokens) return undefined;
    const entries = Object.entries(
      (modelUsage as Record<string, { contextWindow?: number }>) ?? {},
    );
    const model = (this.launched ?? this.config).model ?? this.initModel ?? "";
    const own =
      entries.find(([k]) => k === model) ??
      entries.find(([k]) => k === model.replace(/\[1m\]$/, "")) ??
      entries.find(([, v]) => !!v?.contextWindow);
    const window = own?.[1]?.contextWindow ?? (model ? this.contextWindows.get(model) : undefined);
    if (!window) return undefined;
    if (model) this.contextWindows.set(model, window);
    return { tokens, window };
  }

  async getContextUsage(): Promise<Record<string, unknown> | null> {
    if (!this.queryInstance) return null;
    try {
      return await this.queryInstance.getContextUsage();
    } catch {
      return null;
    }
  }

  async getUsageInfo(): Promise<Record<string, unknown> | null> {
    if (!this.queryInstance) return null;
    try {
      const q = this.queryInstance as unknown as Record<string, unknown>;
      const fn = q["usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET"] as
        (() => Promise<unknown>) | undefined;
      if (!fn) return null;
      return (await fn.call(this.queryInstance)) as Record<string, unknown>;
    } catch {
      return null;
    }
  }

  // Effort is passed as a CLI flag when the query starts; the restarted
  // query resumes the conversation by session ID.
  setEffort(level: string): void {
    this.config.effort = level;
    this.restartForOptions();
  }

  // Same lifecycle as effort: fast mode is an option of the query.
  setFastMode(on: boolean): void {
    this.config.fast = on || undefined;
    this.restartForOptions();
  }

  // The conversation is a transcript the CLI resumes by session id, under
  // whichever model the new process is given; effort and fast mode are
  // carried over or reset by the caller to what that model takes.
  setModel(model: string, effort: string | undefined, fast: boolean): void {
    this.config.model = model;
    this.config.effort = effort;
    this.config.fast = fast || undefined;
    this.restartForOptions();
  }

  // Ends everything, the pending wake-up included.
  abort(): void {
    this.generation++;
    this.starting = null;
    this.setScheduled(null);
    this.closeQuery();
  }

  // Stops the running turn and nothing else: background tasks and a pending
  // wake-up live on in the process (perTaskStopAffordance is declared, see
  // snap fixture claude/interrupt-bg). False when no turn runs.
  async interrupt(): Promise<boolean> {
    if (!this.queryInstance || !this.processing) return false;
    this.interruptRequested = true;
    try {
      await this.queryInstance.interrupt();
    } catch (e) {
      this.interruptRequested = false;
      throw e;
    }
    return true;
  }

  // An interrupt sent and not yet answered by the turn's end.
  get interruptPending(): boolean {
    return this.interruptRequested;
  }

  // A pending wake-up is no task the CLI can stop, and an interrupt with no
  // turn running leaves it in place (snap fixture claude/wakeup-interrupt):
  // it goes with the process, and so would every background task. The
  // session resumes on the next message. Null once cancelled, else why not.
  cancelWake(): string | null {
    if (this.scheduled === null) return "No wake-up to cancel";
    if (this.processing) return "Stop the running turn first";
    if (this.backgroundTasks.size > 0) {
      return "Stop its background tasks first: the wake-up ends only with the process they run in";
    }
    this.abort();
    return null;
  }

  get wake(): { at: number; reason: string } | null {
    return this.scheduled && { at: this.scheduled.at, reason: this.scheduled.reason };
  }

  getState(): SessionState {
    return {
      sessionId: this.sessionId,
      config: { ...this.config },
      usage: { ...this.usage },
    };
  }

  static fromState(state: SessionState): ClaudeSession {
    const session = new ClaudeSession(state.config);
    session.sessionId = state.sessionId;
    session.usage = { ...state.usage };
    return session;
  }

  private buildOptions(sdk: SdkModule): Options {
    const opts: Options = {
      cwd: this.config.cwd,
      abortController: this.abortController ?? undefined,
      systemPrompt: {
        type: "preset" as const,
        preset: "claude_code" as const,
        append: [WAKEUP_NOTE, this.config.systemPrompt].filter(Boolean).join("\n\n"),
      },
      skills: "all",
      includePartialMessages: true,
      forwardSubagentText: true,
      settingSources: ["user", "project", "local"],
      disallowedTools: DISALLOWED_TOOLS,
      // No fallbackModel: if the model is overloaded, fail rather than
      // silently downgrading.
    };

    const claudeExecutable = process.env.AGENT_TEAM_CLAUDE_EXECUTABLE?.trim();
    if (claudeExecutable) opts.pathToClaudeCodeExecutable = claudeExecutable;

    if (this.sessionId) {
      opts.resume = this.sessionId;
    }
    if (this.config.model) {
      opts.model = this.config.model;
      // Fable 5 / Opus 4.7+ omit thinking text by default, so a long think
      // (minutes at high effort) looks like a hang. Request summarized
      // thinking so the UI can stream reasoning progress.
      if (supportsAdaptiveThinking(this.config.model)) {
        opts.thinking = { type: "adaptive", display: "summarized" };
      }
    }
    if (this.config.effort) {
      opts.effort = this.config.effort as EffortLevel;
    }
    if (this.config.fast) {
      // Fast mode is a settings key rather than a query option; the flag
      // settings layer outranks the user's settings.json.
      opts.settings = { fastMode: true };
    }
    // The panel can stop each background task, so an interrupt may spare them.
    opts.perTaskStopAffordance = true;
    if (this.config.permissionMode) {
      opts.permissionMode = this.config.permissionMode as PermissionMode;
      if (this.config.permissionMode === "bypassPermissions") {
        opts.allowDangerouslySkipPermissions = true;
      }
    }
    if (this.config.providerEnv) {
      opts.env = { ...process.env, ...this.config.providerEnv };
    }
    if (this.panelTools) {
      // The CLI cuts an MCP server's instructions, and each tool's
      // description, at this many characters (2048 unless set).
      opts.env = {
        ...(opts.env ?? process.env),
        CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH: String(MCP_TEXT_LIMIT),
      };
    }
    if (this.panelTools && sdk.createSdkMcpServer && sdk.tool) {
      const { createSdkMcpServer, tool } = sdk;
      opts.mcpServers = {
        panel: createSdkMcpServer({
          name: "panel",
          // Not in the system prompt: the CLI fixes that at a conversation's
          // first request, while it announces a server's changed, added or
          // removed instructions as the conversation goes.
          instructions: this.panelTools.instructions,
          // Always in the prompt: deferred behind tool search, a lead would
          // not know it can start sessions.
          alwaysLoad: true,
          tools: this.panelTools.tools.map((t) =>
            tool(t.name, t.description, t.shape, async (args: Record<string, unknown>) => {
              try {
                return { content: [{ type: "text" as const, text: await t.handler(args) }] };
              } catch (e) {
                const text = e instanceof Error ? e.message : String(e);
                return { content: [{ type: "text" as const, text }], isError: true };
              }
            }),
          ),
        }),
      };
    }
    const refused = new Map<string, string>();
    for (const t of this.panelTools?.tools ?? []) {
      if (t.subagentRefusal) refused.set(`mcp__panel__${t.name}`, t.subagentRefusal);
    }
    if (refused.size > 0) {
      // Workers run with permissions bypassed, so canUseTool is never asked;
      // hooks still run. agent_id is set only inside a subagent.
      const refuse: HookCallback = (input) => {
        const reason =
          input.hook_event_name === "PreToolUse" && input.agent_id
            ? refused.get(input.tool_name)
            : undefined;
        return Promise.resolve(
          reason
            ? {
                hookSpecificOutput: {
                  hookEventName: "PreToolUse" as const,
                  permissionDecision: "deny" as const,
                  permissionDecisionReason: reason,
                },
              }
            : {},
        );
      };
      opts.hooks = { PreToolUse: [{ matcher: [...refused.keys()].join("|"), hooks: [refuse] }] };
    }

    return opts;
  }
}

// What the panel's instructions and tool descriptions may take.
export const MCP_TEXT_LIMIT = 8192;

type SdkModule = {
  query: typeof import("@anthropic-ai/claude-agent-sdk").query;
  createSdkMcpServer?: typeof import("@anthropic-ai/claude-agent-sdk").createSdkMcpServer;
  tool?: typeof import("@anthropic-ai/claude-agent-sdk").tool;
};

// A measured run time as an event field: none when nothing was measured.
function withDuration(durationMs: number | undefined): { durationMs?: number } {
  return durationMs == null ? {} : { durationMs };
}

function formatDelay(seconds: number): string {
  if (seconds >= 3600) return `${(seconds / 3600).toFixed(seconds % 3600 ? 1 : 0)}h`;
  if (seconds >= 60) return `${Math.round(seconds / 60)}m`;
  return `${seconds}s`;
}

export function formatClock(at: number): string {
  return new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function extractToolInput(block: Record<string, unknown>): ToolInput | undefined {
  const name = block.name as string;
  const input = block.input as Record<string, unknown> | undefined;
  if (!input) return undefined;

  if (name === "Edit" || name === "Write") {
    return {
      tool: name,
      file_path: input.file_path as string | undefined,
      old_string: input.old_string as string | undefined,
      new_string: input.new_string as string | undefined,
    };
  }
  return undefined;
}

// tool_result content is a string or a list of blocks; text is shown, other
// blocks (an image the Read tool returned) as a placeholder, never inline.
function toolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return (content as Array<Record<string, unknown>>)
      .map((c) => (c.type === "text" ? (c.text as string) : `[${str(c.type) || "content"}]`))
      .join("\n");
  }
  return "";
}

// Card label for a non-agent background task ("local_bash" → "shell").
export function backgroundTaskLabel(taskType: string | undefined): string {
  switch (taskType) {
    case "local_bash":
      return "shell";
    case "local_monitor":
      return "monitor";
    case "local_workflow":
      return "workflow";
    default:
      return taskType?.replace(/^local_/, "") || "task";
  }
}

// Loosely typed SDK/tool-input fields: strings pass through, anything else
// is rendered as JSON rather than "[object Object]".
function str(v: unknown): string {
  if (typeof v === "string") return v;
  if (v == null) return "";
  if (typeof v === "number" || typeof v === "boolean" || typeof v === "bigint") return String(v);
  return JSON.stringify(v);
}

// A fence longer than any backtick run in the body, so a heredoc or a
// markdown file holding its own ``` cannot close it early.
export function fenced(body: string, lang = ""): string {
  let longest = 0;
  for (const run of body.match(/`+/g) ?? []) longest = Math.max(longest, run.length);
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}${lang}\n${body}\n${fence}`;
}

export function formatToolUse(block: Record<string, unknown>): string {
  const name = block.name as string;
  const input = block.input as Record<string, unknown> | undefined;

  if (!input) return `**${name}**`;

  switch (name) {
    case "Bash":
      return `**Bash**\n${fenced(str(input.command), "bash")}`;

    case "Read":
      return `**Read** \`${str(input.file_path)}\``;

    case "Write":
      return `**Write** \`${str(input.file_path)}\`\n${fenced(str(input.content))}`;

    case "Edit": {
      const old_str = str(input.old_string ?? "");
      const new_str = str(input.new_string ?? "");
      return `**Edit** \`${str(input.file_path)}\`\n\`\`\`diff\n${old_str
        .split("\n")
        .map((l) => "- " + l)
        .join("\n")}\n${new_str
        .split("\n")
        .map((l) => "+ " + l)
        .join("\n")}\n\`\`\``;
    }

    case "Grep":
      return `**Grep** \`${str(input.pattern)}\`${input.path ? ` in \`${str(input.path)}\`` : ""}`;

    case "Glob":
      return `**Glob** \`${str(input.pattern)}\``;

    case "Agent":
      return `**Agent** ${str(input.prompt ?? "")}`;

    case "ScheduleWakeup": {
      if (input.stop) return "**ScheduleWakeup** stop — loop ended";
      const delay = Number(input.delaySeconds ?? 0);
      const when = formatDelay(delay);
      const reason = input.reason ? ` — ${input.reason as string}` : "";
      const prompt = input.prompt ? `\n\n> ${str(input.prompt).replace(/\n/g, "\n> ")}` : "";
      return `**ScheduleWakeup** in ${when}${input.noop ? " (no change)" : ""}${reason}${prompt}`;
    }

    case "CronCreate":
      return `**CronCreate** \`${str(input.cron ?? "")}\`${input.prompt ? ` — ${str(input.prompt).slice(0, 120)}` : ""}`;

    default:
      if (name.startsWith("mcp__panel__")) {
        return formatPanelTool(name.slice("mcp__panel__".length), input);
      }
      return `**${name}**\n${fenced(JSON.stringify(input, null, 2), "json")}`;
  }
}

// The panel's own tools (project/tools.ts), shown by what they do.
function formatPanelTool(tool: string, input: Record<string, unknown>): string {
  const head = `**${tool}**`;
  const quote = (v: unknown) => `\n\n> ${str(v).replace(/\n/g, "\n> ")}`;
  switch (tool) {
    case "start_session":
      return `${head} ${str(input.title)} in \`${str(input.cwd)}\`${quote(input.task)}`;
    case "message_session":
      return `${head} \`${str(input.session_id)}\`${quote(input.message)}`;
    case "message_project":
      return `${head} \`${str(input.project_id)}\`${quote(input.message)}`;
    case "read_session":
    case "stop_session":
    case "archive_session":
      return `${head} \`${str(input.session_id)}\``;
    case "update_objective": {
      const what = [input.id ?? "new", input.status && `→ ${str(input.status)}`, input.title];
      const notes = input.notes ? quote(input.notes) : "";
      return `${head} ${what.filter(Boolean).map(str).join(" ")}${notes}`;
    }
    case "report_progress":
      return `${head}${quote(input.text)}`;
    case "finish_task":
      return `${head}${quote(input.summary)}`;
    default:
      return Object.keys(input).length
        ? `${head}\n${fenced(JSON.stringify(input, null, 2), "json")}`
        : head;
  }
}
