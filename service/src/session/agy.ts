import { randomBytes } from "crypto";
import { EventEmitter } from "events";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  BackgroundTask,
  BackgroundTaskCheck,
  ContextUsage,
  PendingTaskNote,
  RunState,
  SessionConfig,
  SessionState,
  StreamEvent,
  UsageStats,
  fenced,
  formatClock,
  formatToolUse,
} from "./claude";
import { AppServerClient, RpcRequestError, type Transport } from "./codex-rpc";
import {
  parseAgyRetryLog,
  processGroups,
  spawnAgy,
  type ConfigOption,
  type PromptResponse,
  type PromptUsage,
  type SessionResponse,
  type SessionUpdate,
  type ToolCall,
} from "./acp";
import {
  PanelMcpSocket,
  currentMcpCallMeta,
  type McpCallMeta,
  type StdioServer,
} from "./panel-mcp";
import { findSubagentConversation, readWebSearchSummary } from "./agy-store";
import {
  ShellTask,
  TASK_INSTRUCTIONS,
  WAIT_DEFAULT_S,
  endedText,
  finishedText,
  logStat,
  logTail,
  taskTools,
  type TaskEnd,
} from "./agy-tasks";
import type { PanelTool, PanelToolset } from "../project/tools";
import { agyModelId, defaultEffortForModel, effortLevelsForModel } from "../config/presets";

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === "object" ? (v as Obj) : {});
const str = (v: unknown): string => (typeof v === "string" ? v : "");

// agy's answer to a resume it cannot do: "Failed to read session <id>;
// retry, or load it with session/load" (-32603). Since 1.5.20, session/load
// (and foreign session/resume) rejects an unknown id with -32002 instead of
// opening an empty conversation under it.
const RESUME_FAILED = /failed to read session/i;
const SESSION_NOT_FOUND = -32002;
const isNotFound = (e: unknown): boolean =>
  e instanceof RpcRequestError && e.error.code === SESSION_NOT_FOUND;

// What every agy agent is told beside agy's own system prompt. A question
// asked with ask_question waits for an answer ACP takes only as an
// elicitation, which the panel does not offer: a prompt sent meanwhile gets
// the question back and is dropped, the next nothing (probed with /teamwork,
// whose interview asks so). A new
// agy process has no question waiting: the session restarts it to send
// the answer. Long commands run in the panel (agy-tasks.ts).
// agy re-uploads every image/audio/video/PDF read into context as base64 on
// every subsequent request until compaction; warn before payloads blow up.
export const AGY_MEDIA_WARN_BYTES = 20 * 1024 * 1024;
const MEDIA_EXT = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".bmp",
  ".tif",
  ".tiff",
  ".heic",
  ".heif",
  ".avif",
  ".mp4",
  ".mov",
  ".webm",
  ".mkv",
  ".avi",
  ".m4v",
  ".mpeg",
  ".mpg",
  ".3gp",
  ".wav",
  ".mp3",
  ".m4a",
  ".ogg",
  ".flac",
  ".aac",
  ".amr",
  ".opus",
  ".wma",
  ".pdf",
]);

const MEDIA_INSTRUCTIONS =
  "agy keeps every image, audio, video, and PDF you inspect with read_file in context and re-uploads them on every subsequent model request. In long-lived sessions, avoid reading many or large media files directly in the main conversation: delegate media inspection (videos, audio, multiple screenshots) to a short-lived subagent via invoke_subagent and have it report text findings back, or advise the user to run /compact after inspecting large media.";

export const AGY_INSTRUCTIONS =
  "You run in the agent-team panel, which cannot answer the ask_question tool: never call it. Ask the user in plain text in your reply instead and end your turn; their next message is the answer.\n\n" +
  TASK_INSTRUCTIONS +
  "\n\n" +
  MEDIA_INSTRUCTIONS;

// agy (1.5.15+) holds a prompt open while a command it sent to the
// background or a subagent runs: the panel's turn ends once a model call
// left only that work, and nothing came for `heldMs` (a call the model
// makes arrives within milliseconds of the usage_update ending its model
// call). What agy streams outside any prompt has no answer to end it: it
// ends `quietMs` after the last of it.
export const AGY_TIMINGS = { heldMs: 2_000, quietMs: 5_000 };
// How long a `run` looks for agy's call before it takes it for a
// subagent's, which agy's stream does not show. When MCP _meta confirms the
// call came from the main conversation, wait longer before giving up.
const MATCH_TRIES = 20;
const MAIN_MATCH_TRIES = 100;
const MATCH_RETRY_MS = 100;

const WORK = new Set<SessionUpdate["sessionUpdate"]>([
  "agent_message_chunk",
  "agent_thought_chunk",
  "tool_call",
  "tool_call_update",
  "plan",
]);

// A conversation as session/load replays it: one entry per stored message
// (a reply's text comes whole, not in its streamed pieces) and per tool
// call, in its latest state.
type Item = { kind: "user" | "agent" | "thought"; text: string } | { kind: "tool"; call: ToolCall };

// A subagent agy started (invoke_subagent): a card of the call's, filled
// from its conversation once agy's work is over.
interface Child {
  startedAt: number;
  description: string;
  agentType: string;
  conversation: string | null;
  calls: Map<string, { startedAt: number; done: boolean }>;
  // Its messages' text shown so far, when it last showed something new,
  // and what it reported back.
  shown: number;
  changedAt: number;
  report: string;
  done: boolean;
}

interface Call {
  startedAt: number;
  name: string;
  command?: string;
  // Path of a read_file call, kept in case the completing tool_call_update omits args.
  readPath?: string;
  // Query of a search_web call, kept in case the completing tool_call_update omits args.
  searchQuery?: string;
  // A panel call's tool and arguments, as its MCP request names them.
  key?: string;
  // The panel task a `run` call left in the background.
  task?: string;
  // agy's timer (`schedule`): when it fires, and the call shown as set.
  timer?: { at: number; prompt: string; set: boolean };
  background: boolean;
  done: boolean;
}

// A command the panel's `run` left in the background: its card is the
// call's, its process here (none in a replay), its end told to agy.
interface PanelTask {
  command: string;
  // agy's call, the card's; none for a subagent's (agy/subagent-run).
  callId: string | null;
  startedAt: number;
  log: string;
  shell: ShellTask | null;
  end: TaskEnd | null;
  daemon: boolean;
}

// What `run` left in the background, as the recorder tapes it.
export interface BackgroundRun {
  id: string;
  args: Obj;
  log: string;
}

// A task's end agy has not been told yet; `wake`: one that wakes it.
interface Note {
  id: string;
  command: string;
  end: TaskEnd;
  wake: boolean;
}

// An agy session is one long-lived `agy acp` process (ACP over stdio, see
// acp.ts) holding one conversation, started on the first message and
// resumed by id after a restart. A turn is one session/prompt; Stop is
// session/cancel. agy runs with every tool permitted, as Claude and Codex
// agents do; the panel's tools, its own long commands among them, reach
// it as an MCP server (panel-mcp.ts), and its instructions as an appended
// system prompt. The panel shows only what agy streams: it loads a
// conversation to restore one agy cannot resume, and a subagent's to fill
// its card. Every case below has a recording in tests/snap/agy.
export class AgySession extends EventEmitter {
  private _sessionId: string | null = null;
  get sessionId(): string | null {
    return this._sessionId;
  }
  set sessionId(id: string | null) {
    if (id === null) this.resetMediaTracking();
    this._sessionId = id;
  }
  config: SessionConfig;
  usage: UsageStats = {
    input_tokens: 0,
    output_tokens: 0,
    cache_read_tokens: 0,
    cache_creation_tokens: 0,
    turns: 0,
    duration_ms: 0,
  };

  // Replaced by the tests and the recorder: the connection a session opens,
  // the panel's MCP server it names, whether it runs its timers (the snap
  // replay calls checkHeld(), backgroundTask() and taskEnded() where the
  // recording did), and a call each time it ends its turn on a prompt agy
  // holds, finds a subagent's conversation, has a panel answer, leaves a
  // task in the background and sees one end.
  static hooks: {
    transport?: (
      session: AgySession,
      args: string[],
      onLogLine?: (line: string) => void,
    ) => Transport;
    mcpServer?: (session: AgySession) => StdioServer;
    timers?: boolean;
    onRelease?: (session: AgySession) => void;
    // The conversation of the subagent a call started (agy-store.ts).
    findSubagent?: (callId: string, since: number) => string | null;
    // The markdown summary agy wrote to transcript_full.jsonl for a search_web call.
    readWebSearch?: (conversationId: string, query: string, sinceMs?: number) => string | null;
    onToolAnswer?: (tool: string, args: unknown, text: string, isError: boolean) => void;
    onTaskBackground?: (run: BackgroundRun) => void;
    onTaskEnd?: (id: string, end: TaskEnd) => void;
    lazyMcp?: boolean;
    statSize?: (filePath: string) => number | null;
  } | null = null;

  private client: AppServerClient | null = null;
  private drainLog: (() => void) | null = null;
  private drainingStaleLog = false;
  private connecting: Promise<AppServerClient> | null = null;
  private mcp: PanelMcpSocket | null = null;
  private panelTools: PanelToolset | null = null;
  private agyPid: number | undefined;
  // When this agy process started: a subagent of its was created after.
  private startedAt = 0;
  // The model and thought level agy's session has now.
  private applied: { model?: string; effort?: string } = {};
  // The generation of the prompt agy still holds once the panel's turn
  // ended on it, and the commands open when a model call of the turn ended
  // (one the model went on past runs in the background).
  private heldPrompt = 0;
  private openAtCallEnd: string[] = [];
  private heldTimer: NodeJS.Timeout | null = null;
  // A wake-up turn of what agy streams outside any prompt.
  private outside = false;
  private quietTimer: NodeJS.Timeout | null = null;
  // What ended of agy's own background work before any turn showed it,
  // for the banner of the one that does.
  private endedUnshown: string[] = [];

  private busy = false;
  private generation = 0;
  private conversationEpoch = 0;
  private turnStartedAt = 0;
  private interruptRequested = false;
  private prompting = false;
  // The running turn opened with a wake-up banner; agy streamed any of it.
  private wokeInline = false;
  private streamed = false;
  // The held prompt whose stream the running wake-up turn shows.
  private wakeOf = 0;
  private textEmitted = false;
  private afterText = false;
  private thinking = "";
  private thinkingSince = 0;
  private thinkingMs = 0;
  // agy's last usage_update (1.5.8+): tokens in the context and its window.
  private context: ContextUsage | undefined;
  // Every tool call of the process, by id: a background one completes turns
  // later.
  private calls = new Map<string, Call>();
  private background = new Map<string, BackgroundTask>();
  // agy waits on an ask_question in this process.
  private questionPending = false;
  private children = new Map<string, Child>();
  // A subagent's load collects its replay here, by conversation.
  private childReplay = new Map<string, SessionUpdate[]>();
  // What the panel's MCP server answered, oldest first, by tool and
  // arguments: agy's update for the call carries no result (agy/turn).
  private answers: Array<{ key: string; text: string; isError: boolean }> = [];
  private state: RunState = "idle";
  private activity: string | null = null;
  private retryActivity: string | null = null;
  // The main conversation's load (a resume agy could not do) collects its
  // replay here; a subagents' load in flight.
  private replay: SessionUpdate[] | null = null;
  private loading: Promise<void> | null = null;

  // The panel's tasks: `run` calls still waiting on their command, the
  // tasks they left in the background, and the ends agy has not been told.
  private waiting = new Map<ShellTask, { key: string; subagent: boolean; fromMain: boolean }>();
  private tasks = new Map<string, PanelTask>();
  // Every command's process group: what one left running (`server &`)
  // ends with the session.
  private spawned: ShellTask[] = [];
  private notes: Note[] = [];
  // The ends takeWake() handed the workspace for the next prompt: back to
  // the notes, not to wake agy again, if that prompt never goes in (Stop).
  private waking: Note[] | null = null;
  // Notes attached to the current in-flight session/prompt before agy streams
  // its first update: preserved across a panel restart during that window.
  private inFlightNotes: Note[] = [];
  private compacting = false;
  private mediaBytes = 0;
  private mediaFiles = 0;
  private mediaWarnedAt = 0;
  private taskCount = 0;
  private readonly taskTag = randomBytes(2).toString("hex");
  private tasksDir: string | null = null;

  constructor(config: SessionConfig) {
    super();
    this.config = config;
  }

  get isRunning(): boolean {
    return this.busy;
  }

  get runState(): RunState {
    return this.state;
  }

  get backgroundTaskList(): BackgroundTask[] {
    const agents = [...this.children]
      .filter(([, c]) => !c.done)
      .map(([id, c]) => ({
        id,
        type: "local_agent",
        description: c.description,
        since: c.startedAt,
      }));
    return [...this.background.values(), ...agents];
  }

  backgroundTaskCheck(taskId: string, includeOutput = false): BackgroundTaskCheck | null {
    const task = this.tasks.get(taskId);
    if (task) {
      if (task.end || task.daemon || !task.callId) return { checkable: false };
      if (!includeOutput) return { checkable: true, command: task.command, log: task.log };
      const st = logStat(task.log);
      const outputTail = logTail(task.log, 25, 4_096);
      return {
        checkable: true,
        command: task.command,
        log: task.log,
        ...(st && st.size > 0 ? { lastOutputAt: st.mtimeMs } : {}),
        ...(outputTail ? { outputTail } : {}),
      };
    }
    const bg = this.background.get(taskId);
    if (bg) {
      if (bg.type !== "local_bash") return { checkable: false };
      return { checkable: true, command: bg.description };
    }
    const child = this.children.get(taskId);
    if (child && !child.done) return { checkable: false };
    return null;
  }

  private get runningChildren(): number {
    let n = 0;
    for (const c of this.children.values()) if (!c.done) n++;
    return n;
  }

  get effectiveEffort(): string | null {
    return (
      this.config.effort ?? (this.config.model ? defaultEffortForModel(this.config.model) : null)
    );
  }

  get interruptPending(): boolean {
    return this.interruptRequested;
  }

  // Model and thought level are config options of agy's session, set before
  // the next prompt.
  setEffort(level: string): void {
    this.config.effort = level;
  }

  setModel(model: string, effort: string | undefined): void {
    this.config.model = model;
    this.config.effort = effort;
  }

  // agy runs on its own Google login.
  setProviderEnv(env: Record<string, string> | undefined): void {
    this.config.providerEnv = env;
  }

  // The MCP server lists them anew on each connection; the instructions go
  // with session/new and session/resume, so the next process takes them.
  setPanelTools(tools: PanelToolset | null): void {
    this.panelTools = tools;
  }

  // Every agy session's panel tools: its tasks', and its project's.
  get toolset(): PanelToolset {
    const tasks = taskTools({
      run: (args) => this.runTask(args),
      output: (id) => this.taskOutput(id),
      stop: (id) => this.taskStop(id),
    });
    const project = this.panelTools;
    return {
      instructions: [AGY_INSTRUCTIONS, project?.instructions].filter(Boolean).join("\n\n"),
      tools: [...tasks, ...(project?.tools ?? [])],
    };
  }

  getState(): SessionState {
    const pending: PendingTaskNote[] = [
      ...(this.waking ?? []),
      ...this.inFlightNotes,
      ...this.notes,
    ].map((n) => ({
      id: n.id,
      command: n.command,
      end: { ...n.end },
    }));
    return {
      sessionId: this.sessionId,
      config: { ...this.config },
      usage: { ...this.usage },
      ...(pending.length && { pendingTaskNotes: pending }),
      ...(this.mediaBytes > 0 && {
        mediaContext: { bytes: this.mediaBytes, files: this.mediaFiles },
      }),
    };
  }

  static fromState(state: SessionState): AgySession {
    const session = new AgySession(state.config);
    session.sessionId = state.sessionId;
    session.usage = { ...state.usage };
    if (state.pendingTaskNotes?.length) {
      session.notes = state.pendingTaskNotes.map((n) => ({
        id: n.id,
        command: n.command,
        end: { ...n.end },
        wake: false,
      }));
    }
    if (state.sessionId && state.mediaContext && state.mediaContext.bytes > 0) {
      session.mediaBytes = state.mediaContext.bytes;
      session.mediaFiles = state.mediaContext.files;
      session.mediaWarnedAt =
        Math.floor(session.mediaBytes / AGY_MEDIA_WARN_BYTES) * AGY_MEDIA_WARN_BYTES;
    }
    return session;
  }

  getContextUsage(): Promise<Record<string, unknown> | null> {
    const c = this.context;
    if (!c) return Promise.resolve(null);
    return Promise.resolve({
      totalTokens: c.tokens,
      maxTokens: c.window,
      percentage: (c.tokens / c.window) * 100,
      model: this.config.model,
    });
  }

  // --- process ---------------------------------------------------------------

  private connect(): Promise<AppServerClient> {
    if (this.client && !this.client.closed && !this.connecting) {
      return Promise.resolve(this.client);
    }
    if (!this.connecting) {
      const opening = this.open();
      this.connecting = opening;
      void opening
        .finally(() => {
          if (this.connecting === opening) this.connecting = null;
        })
        .catch(() => {});
    }
    return this.connecting;
  }

  private async open(): Promise<AppServerClient> {
    const args = ["--dangerously-skip-permissions"];
    let client: AppServerClient | null = null;
    const onLogLine = (line: string) => {
      if (client && client === this.client) this.onLogLine(line);
    };
    const transport =
      AgySession.hooks?.transport?.(this, args, onLogLine) ??
      spawnAgy({ cwd: this.config.cwd, args, onLogLine });
    const rpc: AppServerClient = new AppServerClient(transport, {
      notification: (method, params) => {
        if (rpc === this.client) this.onNotification(method, params);
      },
      request: (method, params) =>
        rpc === this.client
          ? this.onRequest(method, params)
          : Promise.reject(new Error("This session's agy is shutting down.")),
      close: (reason) => this.onClose(rpc, reason),
    });
    client = rpc;
    this.client = rpc;
    this.drainLog = transport.drainLog ? () => transport.drainLog?.() : null;
    this.agyPid = transport.pid;
    this.startedAt = Date.now();
    try {
      await rpc.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: "agent-team", version: "0" },
      });
      if (rpc !== this.client) throw new Error("agy was replaced while starting.");
      const params = { cwd: this.config.cwd, ...(await this.sessionParams()) };
      if (rpc !== this.client) throw new Error("agy was replaced while starting.");
      let res: SessionResponse | null = null;
      if (this.sessionId) {
        try {
          res = await rpc.request<SessionResponse>("session/resume", {
            sessionId: this.sessionId,
            ...params,
          });
        } catch (e) {
          if (rpc !== this.client) throw new Error("agy was replaced while starting.");
          if (isNotFound(e)) {
            this.discardLostConversation();
          } else if (e instanceof RpcRequestError && RESUME_FAILED.test(e.message)) {
            res = await this.reload(rpc, params);
          } else {
            throw e;
          }
        }
      }
      if (rpc !== this.client) throw new Error("agy was replaced while starting.");
      if (!this.sessionId) {
        this.context = undefined;
        this.resetMediaTracking();
        res = await rpc.request<SessionResponse>("session/new", params);
        if (!res.sessionId) throw new Error("agy started no session");
        if (rpc !== this.client) throw new Error("agy was replaced while starting.");
        this.sessionId = res.sessionId;
      }
      this.applied = {};
      this.noteConfig(res?.configOptions);
    } catch (e) {
      if (this.client === rpc) this.closeProcess();
      else rpc.close();
      throw e;
    }
    return rpc;
  }

  // What session/new, resume and load are given: the panel's tools as an
  // MCP server and its instructions appended to agy's system prompt.
  private async sessionParams(): Promise<{ mcpServers: StdioServer[]; _meta: Obj }> {
    let server = AgySession.hooks?.mcpServer?.(this);
    if (!server) {
      if (!this.mcp) {
        const mcp: PanelMcpSocket = new PanelMcpSocket(
          () => this.toolset,
          (tool, args, text, isError) => {
            if (this.mcp !== mcp) return;
            AgySession.hooks?.onToolAnswer?.(tool, args, text, isError);
            this.noteToolAnswer(tool, args, text, isError);
          },
          (meta) => this.isSubagentCall(meta),
          AgySession.hooks?.lazyMcp !== true,
        );
        this.mcp = mcp;
        await mcp.listen();
      }
      server = this.mcp.command("panel");
    }
    return {
      mcpServers: [server],
      _meta: { antigravity: { systemPrompt: { append: this.toolset.instructions } } },
    };
  }

  private warnLostConversation(): void {
    this.emit("event", {
      kind: "notice",
      level: "warning",
      content:
        "agy no longer has this conversation; it goes on as a fresh one without the earlier messages.",
    });
  }

  private discardLostConversation(): void {
    this.conversationEpoch++;
    this.warnLostConversation();
    this.sessionId = null;
    this.context = undefined;
    this.notes = [];
    this.inFlightNotes = [];
  }

  private isSubagentCall(meta: McpCallMeta | undefined): boolean {
    if (!meta) return false;
    if (meta.parentConversationId) return true;
    return Boolean(meta.conversationId && this.sessionId && meta.conversationId !== this.sessionId);
  }

  private onLogLine(line: string): void {
    if (!this.busy || !this.prompting || this.drainingStaleLog) return;
    const retry = parseAgyRetryLog(line);
    if (!retry) return;
    this.retryActivity = `retrying (#${retry.attempt})`;
    this.setState(this.state);
    this.emit("event", {
      kind: "retry",
      level: "warning",
      content: `API retry #${retry.attempt} in ${retry.delay} — ${retry.reason}`,
    });
  }

  // The conversation loaded instead of resumed: -32002 (1.5.20+) or an empty
  // replay means agy lost it.
  private async reload(client: AppServerClient, params: Obj): Promise<SessionResponse | null> {
    const updates: SessionUpdate[] = [];
    this.replay = updates;
    let res: SessionResponse;
    try {
      res = await client.request<SessionResponse>("session/load", {
        sessionId: this.sessionId,
        ...params,
      });
    } catch (e) {
      if (client !== this.client) throw new Error("agy was replaced while starting.");
      if (isNotFound(e)) {
        this.discardLostConversation();
        return null;
      }
      throw e;
    } finally {
      if (this.replay === updates) this.replay = null;
    }
    if (client !== this.client) throw new Error("agy was replaced while starting.");
    if (!conversation(updates).some((i) => i.kind === "user")) {
      this.conversationEpoch++;
      this.warnLostConversation();
      this.resetMediaTracking();
      this.notes = [];
      this.inFlightNotes = [];
    }
    return res;
  }

  // The panel's tasks outlive the process; a `run` call waiting on its
  // command ends with agy's.
  private closeProcess(): void {
    const client = this.client;
    this.client = null;
    this.drainLog = null;
    this.connecting = null;
    this.mcp?.close();
    this.mcp = null;
    this.replay = null;
    this.loading = null;
    this.childReplay.clear();
    this.questionPending = false;
    this.heldPrompt = 0;
    this.outside = false;
    this.endedUnshown = [];
    this.cancelHeld();
    this.cancelQuiet();
    for (const shell of this.waiting.keys()) shell.stop();
    this.stopCalls();
    this.calls.clear();
    this.answers = [];
    client?.close();
  }

  private onClose(client: AppServerClient, reason: string): void {
    if (client !== this.client) return;
    const busy = this.busy;
    if (busy) {
      this.flushThought();
      this.closeOpen("(stopped)");
    }
    this.closeProcess();
    if (busy) this.endTurn({ kind: "error", content: `[agy error] ${reason}` });
  }

  // Every tool runs unasked (--dangerously-skip-permissions); a request that
  // still comes is allowed once. The client has no file system or terminal
  // of its own to lend.
  private onRequest(method: string, params: Obj): Promise<unknown> {
    if (method === "session/request_permission") {
      const options = Array.isArray(params.options) ? params.options.map(obj) : [];
      const allow = options.find((o) => o.kind === "allow_once") ?? options[0];
      return Promise.resolve(
        allow
          ? { outcome: { outcome: "selected", optionId: allow.optionId } }
          : { outcome: { outcome: "cancelled" } },
      );
    }
    return Promise.reject(new Error(`agent-team does not answer ${method}`));
  }

  noteToolAnswer(tool: string, args: unknown, text: string, isError: boolean): void {
    this.answers.push({ key: callKey(tool, args), text, isError });
  }

  private noteConfig(options: ConfigOption[] | undefined): void {
    for (const o of options ?? []) {
      if (o.id === "model") this.applied.model = o.currentValue;
      if (o.id === "thought_level") this.applied.effort = o.currentValue;
    }
  }

  private async applyConfig(client: AppServerClient): Promise<void> {
    const set = async (configId: string, value: string) => {
      const res = await client.request<SessionResponse>("session/set_config_option", {
        sessionId: this.sessionId,
        configId,
        value,
      });
      this.noteConfig(res?.configOptions);
    };
    const model = this.config.model;
    if (model && agyModelId(model) !== this.applied.model) await set("model", agyModelId(model));
    const effort = this.effectiveEffort;
    if (model && effort && effortLevelsForModel(model).includes(effort)) {
      if (effort !== this.applied.effort) await set("thought_level", effort);
    }
  }

  // --- turns -----------------------------------------------------------------

  // The ends of tasks agy has not been told go in ahead of the message.
  async send(message: string): Promise<void> {
    if (this.busy) throw new Error("Session is busy");
    this.generation++;
    const generation = this.generation;
    const convEpoch = this.conversationEpoch;
    // Ends handed out for this prompt (takeWake) and taken for it here: back
    // to the notes if it never reaches agy, not to wake it again.
    let waking = this.waking;
    this.waking = null;
    if (waking?.length) this.inFlightNotes = [...waking];
    let notes: Note[] = [];
    let sent = false;
    this.busy = true;
    this.turnStartedAt = Date.now();
    this.interruptRequested = false;
    this.wokeInline = false;
    this.outside = false;
    this.endedUnshown = [];
    this.cancelQuiet();
    this.resetTurn();
    this.setState("working");
    try {
      let client = await this.connect();
      // A subagents' load still replaying: its updates are not this turn's.
      await this.loaded();
      if (generation !== this.generation) return;
      await this.applyConfig(client);
      if (generation !== this.generation) return;
      // agy waits on a question in this process: the answer goes to a new
      // one, unless that would end work still running here (agy then only
      // asks again).
      const agyBackground = [...this.calls.values()].some((c) => c.background && !c.done);
      if (this.questionPending && !agyBackground && !this.runningChildren) {
        this.closeProcess();
        client = await this.connect();
        if (generation !== this.generation) return;
        await this.applyConfig(client);
        if (generation !== this.generation) return;
      }
      await this.loaded();
      if (generation !== this.generation) return;
      if (this.interruptRequested) {
        this.endTurn({ kind: "result", content: "", interrupted: true });
        return;
      }
      // A panel answer no call of agy's took by now is no later call's,
      // unless a subagent's card may still take it.
      if (!this.runningChildren) this.answers = [];
      if (this.conversationEpoch !== convEpoch) waking = null;
      // A slash command must lead its prompt: the ends wait for the next.
      const isSlash = message.startsWith("/");
      notes = isSlash ? [] : this.notes.splice(0);
      this.compacting = isSlash && /^\/compact(?:\s|$)/i.test(message);
      const told = notes.map((n) => endedText(n.id, n.command, n.end)).join("\n\n");
      const banner = bannerOf(notes);
      if (banner) {
        this.wokeInline = true;
        this.emit("event", { kind: "notice", level: "wakeup", content: banner });
      }
      const text = !told ? message : waking ? `${message}\n\n${told}` : `${told}\n\n${message}`;
      // Discard any unpolled log lines from an earlier turn before prompting.
      this.drainLog?.();
      // agy ends the prompt it holds as this one goes in.
      this.heldPrompt = 0;
      this.prompting = true;
      this.streamed = false;
      this.inFlightNotes = [...(waking ?? []), ...notes];
      sent = true;
      const res = await client.request<PromptResponse>("session/prompt", {
        sessionId: this.sessionId,
        prompt: [{ type: "text", text }],
      });
      // A held prompt's usage sums its wake-ups too, and it answers late:
      // when its work ended, or the next prompt went in (then no longer
      // held). A turn started since that sent no prompt is not its.
      if (client === this.client) this.countUsage(res.usage);
      if (this.heldPrompt === generation) {
        this.heldEnded(res, generation);
        return;
      }
      if (generation !== this.generation) return;
      this.inFlightNotes = [];
      this.completeTurn(res);
    } catch (e) {
      const error = `[agy error] ${e instanceof Error ? e.message : String(e)}`;
      // The prompt agy held failed: nothing holds it now.
      if (this.heldPrompt === generation) {
        this.heldPrompt = 0;
        if (this.busy && this.wakeOf === generation) this.failTurn(error);
        else if (!this.busy) this.settleState();
        return;
      }
      if (generation !== this.generation) return;
      // A prompt agy streamed nothing of (it failed, or agy exited): the
      // ends it carried go with the next.
      this.inFlightNotes = [];
      if (sent && !this.streamed) this.keepNotes([...(waking ?? []), ...notes]);
      if (this.busy) this.failTurn(error);
    } finally {
      if (!sent && generation === this.generation) {
        this.inFlightNotes = [];
        if (waking && this.conversationEpoch === convEpoch) this.keepNotes(waking);
      }
    }
  }

  private async loaded(): Promise<void> {
    while (this.loading) await this.loading;
  }

  // A background card stopped. A panel task's process group is ended; an
  // agy command's too, and agy reports it over like any command that
  // exited. agy runs each command as `bash -c <command>` leading a group of
  // its own, but bash execs a lone command (and a list's last) in place: a
  // group whose argv is not that is told by start order, when there are as
  // many as commands open.
  stopTask(taskId: string): Promise<void> {
    const task = this.tasks.get(taskId);
    if (task) {
      if (task.end || !task.shell) {
        return Promise.reject(new Error("No such command running in the background."));
      }
      task.shell.stop();
      return Promise.resolve();
    }
    // agy offers no way to stop a subagent: its card stops following it.
    const child = this.children.get(taskId);
    if (child && !child.done) {
      this.endChild(taskId, child, "stopped");
      return Promise.resolve();
    }
    const call = this.calls.get(taskId);
    if (!call?.background || call.done || !call.command) {
      return Promise.reject(new Error("No such command running in the background."));
    }
    const groups = this.agyPid ? processGroups(this.agyPid) : [];
    const open = [...this.calls.values()]
      .filter((c) => c.command && !c.done)
      .sort((a, b) => a.startedAt - b.startedAt);
    const exact = groups.filter(
      (g) => g.argv[1] === "-c" && g.argv[2] === call.command && /(^|\/)bash$/.test(g.argv[0]),
    );
    const pid =
      exact.length === 1
        ? exact[0].pid
        : groups.length === open.length
          ? groups[open.indexOf(call)]?.pid
          : undefined;
    if (!pid) return Promise.reject(new Error("The command's process could not be told apart."));
    try {
      process.kill(-pid, "SIGTERM");
    } catch {
      return Promise.reject(new Error("The command's process is gone."));
    }
    return Promise.resolve();
  }

  // Stops the running turn and a command a `run` of it waits on (not a
  // subagent's); the process and the background tasks live on. False when
  // none runs.
  interrupt(): Promise<boolean> {
    if (!this.busy) return Promise.resolve(false);
    this.interruptRequested = true;
    // Ends agy has yet to hear of wait for the next message, not wake it.
    this.notes = this.notes.map((n) => ({ ...n, wake: false }));
    const open = new Set([...this.calls.values()].filter((c) => !c.done).map((c) => c.key));
    for (const [shell, info] of this.waiting) {
      if (info.fromMain || (!info.subagent && open.has(info.key))) shell.stop();
    }
    if (this.outside) {
      this.endOutside(true);
      return Promise.resolve(true);
    }
    if (this.prompting && this.client) {
      this.client.notify("session/cancel", { sessionId: this.sessionId });
    }
    return Promise.resolve(true);
  }

  // Ends the process, the panel's tasks and the turn, which gets no
  // terminal event: the workspace closes its message itself. On a panel
  // restart, undelivered task ends (and running main tasks stopped by the
  // restart) are kept in state so the restored session tells agy on the
  // next message.
  abort(by: "user" | "restart" = "user"): void {
    this.generation++;
    this.closeProcess();
    this.stopTasks(by === "restart");
    if (this.busy) this.endTurn();
  }

  private resetTurn(): void {
    this.textEmitted = false;
    this.afterText = false;
    this.thinking = "";
    this.retryActivity = null;
  }

  // What the agent waits on shows as its activity, kept up to date while
  // the state stays.
  private setState(next: RunState): void {
    const tasks = this.backgroundTaskList;
    const at = this.nextTimer()?.at;
    const activity =
      next === "working"
        ? this.retryActivity
        : next === "waiting"
          ? `waiting on ${tasks.length === 1 ? tasks[0].description : `${tasks.length} background tasks`}`
          : next === "sleeping" && at
            ? `sleeping until ${formatClock(at)}`
            : null;
    if (activity !== this.activity && (activity || this.activity)) {
      this.activity = activity;
      this.emit("activity", activity);
    }
    if (next === this.state) return;
    this.state = next;
    this.emit("runState", next);
  }

  private settleState(): void {
    const waiting = this.background.size > 0 || this.runningChildren > 0;
    const sleeping = !!this.nextTimer();
    this.setState(this.busy ? "working" : waiting ? "waiting" : sleeping ? "sleeping" : "idle");
  }

  // agy's soonest timer the panel's turn ended on.
  private nextTimer(): { at: number } | null {
    let next: { at: number } | null = null;
    for (const c of this.calls.values()) {
      if (c.timer?.set && !c.done && (!next || c.timer.at < next.at)) next = c.timer;
    }
    return next;
  }

  private completeTurn(res: PromptResponse): void {
    this.prompting = false;
    this.drainLog?.();
    this.flushThought();
    const u = res.usage ?? {};
    const stopped = res.stopReason === "cancelled";
    const compacted = this.compacting && !stopped && res.stopReason !== "refusal";
    if (compacted) this.resetMediaTracking();
    this.compacting = false;
    if (stopped) this.closeOpen(this.interruptRequested ? "Interrupted" : "(stopped)");
    else {
      this.sendOpenToBackground();
      // Nothing else of agy's runs once it answers: a call it left open
      // will not complete.
      this.closeOpen("(no result)", false);
    }
    const notes: Record<string, string> = {
      max_tokens: "The reply hit the model's output limit.",
      max_turn_requests: "The turn hit agy's limit of model requests.",
    };
    if (stopped && !this.interruptRequested) {
      this.endTurn({ kind: "error", content: "[agy error] The turn was cancelled." });
    } else if (res.stopReason === "refusal") {
      this.endTurn({ kind: "error", content: "[agy error] The model refused to go on." });
    } else {
      if (compacted && !this.streamed) {
        this.emit("event", { kind: "compact", content: "Context compacted" });
      }
      if (notes[res.stopReason]) {
        this.emit("event", { kind: "notice", level: "warning", content: notes[res.stopReason] });
      }
      this.endTurn({
        kind: "result",
        content: "",
        ...(this.context && { context: this.context }),
        ...(this.effectiveEffort && { effort: this.effectiveEffort }),
        ...(u.thoughtTokens && {
          thinking: { tokens: u.thoughtTokens, durationMs: this.thinkingMs },
        }),
        ...(stopped && { interrupted: true }),
      });
    }
    this.workEnded(stopped);
  }

  // A prompt's inputTokens leave out the cached reads (agy/turn: input,
  // cached and output add up to totalTokens).
  private countUsage(u: PromptUsage | undefined): void {
    this.usage.input_tokens += u?.inputTokens ?? 0;
    this.usage.output_tokens += u?.outputTokens ?? 0;
    this.usage.cache_read_tokens += u?.cachedReadTokens ?? 0;
    this.usage.cache_creation_tokens += u?.cachedWriteTokens ?? 0;
  }

  // A model call of the turn ended: if commands it went on past are still
  // open, agy may hold the prompt for them alone (when no call follows in
  // heldMs).
  private callEnded(): void {
    this.cancelHeld();
    if (this.outside) {
      this.armQuiet();
      return;
    }
    this.openAtCallEnd = [...this.calls]
      .filter(([, c]) => !c.done && (c.command || c.timer))
      .map(([id]) => id);
    if (!this.openAtCallEnd.length && !this.runningChildren) return;
    if (!this.timers()) return;
    this.heldTimer = setTimeout(() => {
      this.heldTimer = null;
      this.checkHeld();
    }, AGY_TIMINGS.heldMs);
  }

  private cancelHeld(): void {
    if (this.heldTimer) clearTimeout(this.heldTimer);
    this.heldTimer = null;
  }

  // The prompt waits only on agy's background work: the panel's turn ends
  // there, and what agy does about that work shows as its own turn
  // (agy/background).
  checkHeld(): void {
    if (!this.busy || !this.prompting || this.outside || this.interruptRequested) return;
    const waitedOn = this.openAtCallEnd.filter((id) => !this.calls.get(id)?.done);
    if (!waitedOn.length && !this.runningChildren) return;
    for (const [id, c] of this.calls) {
      if (!c.done && !c.background && !this.openAtCallEnd.includes(id)) return;
    }
    AgySession.hooks?.onRelease?.(this);
    this.heldPrompt = this.generation;
    this.prompting = false;
    this.inFlightNotes = [];
    this.drainLog?.();
    this.flushThought();
    this.sendOpenToBackground();
    this.setTimers();
    this.endTurn({
      kind: "result",
      content: "",
      ...(this.context && { context: this.context }),
      ...(this.effectiveEffort && { effort: this.effectiveEffort }),
    });
  }

  // The held prompt answered: agy's work is over, and so is the wake-up
  // turn of its stream (not a turn whose prompt has yet to go in).
  private heldEnded(res: PromptResponse, generation: number): void {
    this.heldPrompt = 0;
    if (this.busy && this.wakeOf === generation) {
      this.completeTurn(res);
      return;
    }
    if (!this.busy) this.settleState();
    this.workEnded(res.stopReason === "cancelled");
  }

  // agy works on with no turn of the panel's: in the prompt it holds, or
  // outside any (agy/background). The end of a background command closes
  // its card, a timer's is over; agy's wake-up model call follows in a
  // prompt it holds. What agy does is a turn of its own, or the start of
  // the reply to a message about to go in.
  private agyWork(u: SessionUpdate): void {
    const tool = u.sessionUpdate === "tool_call" || u.sessionUpdate === "tool_call_update";
    const call = tool ? this.calls.get(u.toolCallId) : undefined;
    const over = !!call && !call.done && finished(u as ToolCall);
    const ended = over && (call.background || !!call.timer?.set);
    if (ended && call.background) {
      this.endedUnshown.push(`\`${call.command ?? call.name}\` finished`);
      this.finish(u as ToolCall, call);
    } else if (ended) {
      call.done = true;
      this.endedUnshown.push(`Timer \`${call.timer?.prompt || "schedule"}\` fired`);
    }
    if (ended && !this.heldPrompt) {
      if (!this.busy) this.settleState();
      return;
    }
    this.wakeTurn();
    if (!ended) this.onTurnUpdate(u);
    if (this.outside) this.armQuiet();
  }

  // A wake-up turn for what agy does by itself, under a banner naming why.
  private wakeTurn(): void {
    if (this.busy && this.wokeInline) return;
    const ended = this.endedUnshown.splice(0);
    const why = ended.length
      ? ended.join(", ")
      : this.runningChildren
        ? "A subagent reported back"
        : "agy carried on by itself";
    if (!this.busy) {
      this.drainLog?.();
      this.busy = true;
      this.prompting = true;
      this.outside = !this.heldPrompt;
      this.wakeOf = this.heldPrompt;
      this.wokeInline = true;
      this.turnStartedAt = Date.now();
      this.resetTurn();
      this.setState("working");
      this.emit("event", { kind: "notice", level: "wakeup", content: why });
    } else {
      this.wokeInline = true;
      this.emit("event", { kind: "notice", level: "wakeup", content: why });
    }
  }

  private armQuiet(): void {
    this.cancelQuiet();
    if (!this.timers()) return;
    this.quietTimer = setTimeout(() => {
      this.quietTimer = null;
      this.endOutside(false);
    }, AGY_TIMINGS.quietMs);
  }

  private cancelQuiet(): void {
    if (this.quietTimer) clearTimeout(this.quietTimer);
    this.quietTimer = null;
  }

  // What agy streamed outside any prompt is over (or stopped: agy has no
  // prompt to cancel).
  private endOutside(stopped: boolean): void {
    if (!this.outside || !this.busy) return;
    this.outside = false;
    this.cancelQuiet();
    this.prompting = false;
    this.flushThought();
    this.sendOpenToBackground();
    this.endTurn({
      kind: "result",
      content: "",
      ...(this.context && { context: this.context }),
      ...(stopped && { interrupted: true }),
    });
  }

  // busy clears before the terminal event: the workspace moves its queue on
  // it and checks isRunning (and wakeDue).
  private endTurn(terminal?: StreamEvent): void {
    this.cancelHeld();
    this.cancelQuiet();
    this.openAtCallEnd = [];
    this.outside = false;
    this.wakeOf = 0;
    this.busy = false;
    this.prompting = false;
    this.drainLog?.();
    this.interruptRequested = false;
    this.retryActivity = null;
    this.compacting = false;
    this.usage.turns++;
    this.usage.duration_ms += Date.now() - this.turnStartedAt;
    this.thinkingMs = 0;
    if (terminal) this.emit("event", terminal);
    this.settleState();
  }

  private failTurn(content: string): void {
    this.flushThought();
    this.closeOpen("(stopped)");
    this.endTurn({ kind: "error", content });
  }

  // agy answered its latest prompt, so nothing of its runs on (1.5.15+
  // holds the prompt while anything does): its subagents are done, and
  // their conversations fill their cards.
  private workEnded(stopped: boolean): void {
    let timers = false;
    for (const c of this.calls.values()) {
      if (!c.timer?.set || c.done) continue;
      c.done = true;
      timers = true;
    }
    if (timers && !this.busy) this.settleState();
    if (!this.runningChildren || !this.client) return;
    const client = this.client;
    const loading: Promise<void> = this.loadChildren(client, stopped ? "stopped" : "completed")
      .catch(() => {})
      .finally(() => {
        if (this.loading === loading) this.loading = null;
      });
    this.loading = loading;
  }

  // --- updates ---------------------------------------------------------------

  private onNotification(method: string, params: Obj): void {
    if (method !== "session/update") return;
    const u = params.update as SessionUpdate;
    if (this.sessionId && params.sessionId !== this.sessionId) {
      this.childReplay.get(str(params.sessionId))?.push(u);
      return;
    }
    if (u.sessionUpdate === "config_option_update") {
      this.noteConfig(u.configOptions);
      return;
    }
    // The context after each model call, also in a load's replay; the
    // prompt's usage sums the turn's calls and is no context figure.
    if (u.sessionUpdate === "usage_update") {
      // Each model call ends with one, of the context it left; a load's
      // repeats the last.
      const prev = this.context;
      const callEnd = !!u.used && u.used !== prev?.tokens;
      const changed = !!u.used && !!u.size && (u.used !== prev?.tokens || u.size !== prev?.window);
      // A sharp drop from a large context signals agy auto-compacted.
      if (!this.replay && prev && u.used && prev.tokens >= 100_000 && u.used < prev.tokens * 0.6) {
        this.resetMediaTracking();
      }
      if (u.used && u.size) this.context = { tokens: u.used, window: u.size };
      if (changed && !this.replay && this.context) this.emit("context", this.context);
      if (this.prompting && !this.replay && callEnd) this.callEnded();
      return;
    }
    if (this.replay) {
      this.replay.push(u);
      return;
    }
    if (!WORK.has(u.sessionUpdate)) return;
    if (this.prompting) {
      this.cancelHeld();
      if (this.outside) this.armQuiet();
      this.onTurnUpdate(u);
    } else this.agyWork(u);
  }

  // agy (1.5.13+) does not echo the prompt: all a prompt streams is its
  // turn's.
  private onTurnUpdate(u: SessionUpdate): void {
    if (this.prompting) {
      this.streamed = true;
      this.inFlightNotes = [];
    }
    this.drainingStaleLog = true;
    try {
      this.drainLog?.();
    } finally {
      this.drainingStaleLog = false;
    }
    if (this.retryActivity) {
      this.retryActivity = null;
      this.setState(this.state);
    }
    switch (u.sessionUpdate) {
      case "agent_message_chunk":
        this.text(str(u.content?.text));
        break;
      case "agent_thought_chunk":
        this.thought(str(u.content?.text));
        break;
      case "tool_call":
      case "tool_call_update":
        this.toolCall(u);
        break;
      case "plan": {
        const lines = u.entries.map(
          (e) => `- [${e.status === "completed" ? "x" : " "}] ${e.content}`,
        );
        if (lines.length) {
          this.emit("event", {
            kind: "notice",
            level: "info",
            content: `**Plan**\n${lines.join("\n")}`,
          });
        }
        break;
      }
      default:
        break;
    }
  }

  private text(delta: string): void {
    if (!delta) return;
    this.flushThought();
    let content = delta;
    // Text after a tool call or a thought is a new paragraph.
    if (this.textEmitted && !this.afterText) content = "\n\n" + content.trimStart();
    this.textEmitted = true;
    this.afterText = true;
    this.emit("event", { kind: "text_delta", content });
  }

  private thought(delta: string): void {
    if (!delta) return;
    if (!this.thinking) this.thinkingSince = Date.now();
    this.thinking += delta;
    this.afterText = false;
    this.emit("event", { kind: "thinking_delta", content: delta });
  }

  private flushThought(): void {
    const thought = this.thinking.trim();
    this.thinking = "";
    if (!thought) return;
    const durationMs = Date.now() - this.thinkingSince;
    this.thinkingMs += durationMs;
    this.emit("event", { kind: "thinking", content: thought, durationMs });
  }

  private toolCall(u: ToolCall): void {
    let call = this.calls.get(u.toolCallId);
    if (!call) {
      this.flushThought();
      this.afterText = false;
      const use = toolUse(u, this.panelToolNames(), this.config.cwd);
      const panel = panelCall(u);
      const args = obj(u.args ?? u.rawInput);
      const readPath = u.name === "read_file" ? str(args.Path) || undefined : undefined;
      const searchQuery = u.name === "search_web" ? str(args.query).trim() || undefined : undefined;
      call = {
        startedAt: Date.now(),
        name: use.toolName ?? "tool",
        command: commandOf(u),
        ...(readPath && { readPath }),
        ...(searchQuery && { searchQuery }),
        ...(panel && { key: callKey(panel.tool, panel.args) }),
        ...(u.name === "schedule" && { timer: timerOf(u) }),
        background: false,
        done: false,
      };
      this.calls.set(u.toolCallId, call);
      this.emit("event", { ...use, toolUseId: u.toolCallId, startedAt: call.startedAt });
      if (u.name === "invoke_subagent" && u.status !== "failed") {
        this.startChild(u, call.startedAt);
      } else if (u.name === "send_message" && u.status !== "failed") {
        this.resumeChild(u, call.startedAt);
      }
    }
    // agy waits on a question until the next prompt, which it reads as the
    // answer: the call is over for the panel once shown.
    const asked =
      u.name === "ask_question" && (u.status === "pending" || u.status === "in_progress");
    if (asked) this.questionPending = true;
    else if (u.name === "ask_question" && finished(u)) this.questionPending = false;
    if (!call.done && (asked || u.status === "completed" || u.status === "failed")) {
      this.finish(u, call);
    }
  }

  private startChild(u: ToolCall, startedAt: number): void {
    const args = obj(u.args ?? u.rawInput);
    const description = str(args.Role) || str(args.TypeName) || "subagent";
    // "self": one like the agent itself.
    const agentType = (str(args.TypeName) !== "self" && str(args.TypeName)) || "subagent";
    this.children.set(u.toolCallId, {
      startedAt,
      description,
      agentType,
      conversation: null,
      calls: new Map(),
      shown: 0,
      changedAt: startedAt,
      report: "",
      done: false,
    });
    this.emit("event", {
      kind: "subagent_start",
      content: description,
      toolUseId: u.toolCallId,
      subagent: {
        taskId: u.toolCallId,
        description,
        prompt: str(args.Prompt) || undefined,
        agentType,
        taskType: "local_agent",
        status: "running",
        events: [],
      },
    });
    this.emit("backgroundTasks", this.backgroundTaskList);
  }

  private resumeChild(u: ToolCall, startedAt: number): void {
    const args = obj(u.args ?? u.rawInput);
    const recipient = str(args.Recipient);
    if (!recipient || recipient === this.sessionId) return;
    const find = AgySession.hooks?.findSubagent ?? findSubagentConversation;
    let prev: Child | undefined;
    for (const [id, c] of this.children) {
      c.conversation ??= find(id, this.startedAt);
      if (c.conversation !== recipient) continue;
      if (!c.done) return;
      prev = c;
    }
    const description = prev?.description ?? "subagent";
    const agentType = prev?.agentType ?? "subagent";
    const calls = new Map<string, { startedAt: number; done: boolean }>();
    if (prev) {
      for (const [k, v] of prev.calls) calls.set(k, { ...v });
    }
    this.children.set(u.toolCallId, {
      startedAt,
      description,
      agentType,
      conversation: recipient,
      calls,
      shown: prev?.shown ?? 0,
      changedAt: startedAt,
      report: "",
      done: false,
    });
    this.emit("event", {
      kind: "subagent_start",
      content: description,
      toolUseId: u.toolCallId,
      subagent: {
        taskId: u.toolCallId,
        description,
        prompt: str(args.Message) || undefined,
        agentType,
        taskType: "local_agent",
        status: "running",
        events: [],
      },
    });
    this.emit("backgroundTasks", this.backgroundTaskList);
  }

  private finish(u: ToolCall, call: Call): void {
    call.done = true;
    const child = this.children.get(u.toolCallId);
    if (child && !child.done && u.status === "failed") this.endChild(u.toolCallId, child, "failed");
    // The latest: agy's update follows its call's answer, while a
    // subagent's like call waits for its card's load.
    let at = -1;
    for (let i = this.answers.length - 1; call.key && i >= 0 && at < 0; i--) {
      if (this.answers[i].key === call.key) at = i;
    }
    const answer = at >= 0 ? this.answers.splice(at, 1)[0] : undefined;
    // Stop fails the running call, its output empty (agy/interrupt).
    const stopped = this.interruptRequested && u.status === "failed";
    const result: StreamEvent & { content: string } = stopped
      ? { kind: "tool_result", content: "Interrupted", isError: true }
      : resolveToolResult(u, answer, {
          conversationId: this.sessionId,
          query: call.searchQuery,
          sinceMs: call.startedAt,
        });
    const durationMs = Date.now() - call.startedAt;
    this.emit("event", { ...result, toolUseId: u.toolCallId, durationMs });
    const readPath =
      (u.name === "read_file" ? str(obj(u.args ?? u.rawInput).Path) : "") || call.readPath;
    if (readPath && u.status === "completed" && !result.isError) {
      this.noteMediaRead(readPath);
    }
    if (!call.background) return;
    this.background.delete(u.toolCallId);
    this.emit("event", {
      kind: "subagent_done",
      content: result.content,
      toolUseId: u.toolCallId,
      subagent: {
        taskId: u.toolCallId,
        description: "",
        status: result.isError ? "failed" : "completed",
        durationMs,
        summary: tail(result.content),
      },
    });
    this.emit("backgroundTasks", this.backgroundTaskList);
  }

  // Commands of agy's still open when the turn ended run on in its
  // background: each gets a card, as Claude's do, and the session waits on
  // them. Another call left open stays so until agy reports it.
  private sendOpenToBackground(): void {
    let added = false;
    for (const [id, call] of this.calls) {
      if (call.done || call.background || !call.command) continue;
      call.background = true;
      added = true;
      const description = call.command ?? call.name;
      this.background.set(id, { id, type: "local_bash", description, since: call.startedAt });
      this.emit("event", {
        kind: "tool_result",
        content: "Running in the background.",
        toolUseId: id,
        durationMs: Date.now() - call.startedAt,
      });
      this.emit("event", {
        kind: "subagent_start",
        content: description,
        toolUseId: id,
        subagent: {
          taskId: id,
          description,
          ...(call.command && { prompt: fenced(call.command, "bash") }),
          agentType: "shell",
          taskType: "local_bash",
          status: "running",
          events: [],
        },
      });
    }
    if (added) this.emit("backgroundTasks", this.backgroundTaskList);
  }

  // agy's timers still to fire when the turn ended on its prompt: set, for
  // the panel; their firing wakes agy (agy/subagent).
  private setTimers(): void {
    for (const [id, call] of this.calls) {
      if (!call.timer || call.timer.set || call.done) continue;
      call.timer.set = true;
      const s = Math.max(0, Math.round((call.timer.at - Date.now()) / 1000));
      this.emit("event", {
        kind: "tool_result",
        content: `Wakes agy in ${s} s.`,
        toolUseId: id,
        durationMs: Date.now() - call.startedAt,
      });
    }
  }

  // The turn's open calls end with it. Stopped, a panel answer for one of
  // them is no later call's; at agy's answer, one may be a subagent's call's,
  // for its card.
  private closeOpen(content: string, isError = true): void {
    if (isError) this.answers = [];
    for (const [id, call] of this.calls) {
      if (call.done || call.background || call.timer?.set) continue;
      call.done = true;
      this.emit("event", {
        kind: "tool_result",
        content,
        toolUseId: id,
        ...(isError && { isError: true }),
        durationMs: Date.now() - call.startedAt,
      });
    }
  }

  // The process is gone, and every call it still ran with it, its
  // background commands and subagents too.
  private stopCalls(): void {
    let changed = false;
    for (const [id, call] of this.calls) {
      if (call.done) continue;
      call.done = true;
      if (call.timer?.set) {
        changed = true;
        continue;
      }
      if (!call.background) {
        this.emit("event", {
          kind: "tool_result",
          content: "(stopped)",
          toolUseId: id,
          isError: true,
          durationMs: Date.now() - call.startedAt,
        });
        continue;
      }
      changed = true;
      this.background.delete(id);
      this.emit("event", {
        kind: "subagent_done",
        content: "",
        toolUseId: id,
        subagent: {
          taskId: id,
          description: "",
          status: "stopped",
          durationMs: Date.now() - call.startedAt,
        },
      });
    }
    for (const [id, c] of this.children) {
      if (c.done) continue;
      c.done = true;
      changed = true;
      this.emit("event", {
        kind: "subagent_done",
        content: "",
        toolUseId: id,
        subagent: {
          taskId: id,
          description: "",
          status: "stopped",
          durationMs: Date.now() - c.startedAt,
        },
      });
    }
    if (!changed) return;
    this.emit("backgroundTasks", this.backgroundTaskList);
    this.settleState();
  }

  // --- subagents -------------------------------------------------------------

  // Each running subagent's conversation, loaded once its work is over:
  // what it did shows in its card, which closes.
  private async loadChildren(
    client: AppServerClient,
    status: "completed" | "stopped",
  ): Promise<void> {
    const find = AgySession.hooks?.findSubagent ?? findSubagentConversation;
    for (const [id, child] of this.children) {
      if (child.done || client !== this.client) continue;
      child.conversation ??= find(id, this.startedAt);
      if (child.conversation) {
        const updates: SessionUpdate[] = [];
        this.childReplay.set(child.conversation, updates);
        try {
          await client.request("session/load", {
            sessionId: child.conversation,
            cwd: this.config.cwd,
            mcpServers: [],
          });
          if (client === this.client && !child.done) {
            this.showChildWork(id, child, conversation(updates));
          }
        } catch {
          // shown as far as it got
        } finally {
          this.childReplay.delete(child.conversation);
        }
      }
      if (client === this.client && !child.done) this.endChild(id, child, status);
    }
  }

  private emitInner(taskId: string, inner: StreamEvent): void {
    this.emit("event", {
      kind: "subagent_progress",
      content: "",
      toolUseId: taskId,
      subagent: { taskId, description: "", _innerEvent: inner },
    });
  }

  // What the subagent's conversation holds that its card does not, in its
  // order: its messages' text past what was shown, its calls by id (its
  // thoughts, which agy folds, are left out). Its report is the message it
  // sends this conversation.
  private showChildWork(taskId: string, child: Child, items: Item[]): void {
    let shown = false;
    // Its messages' text as one, however it was cut into chunks: what lies
    // past what was shown is new.
    let at = 0;
    for (const item of items) {
      if (item.kind === "agent") {
        const end = at + item.text.length;
        const fresh = end > child.shown ? item.text.slice(Math.max(0, child.shown - at)) : "";
        at = end;
        if (!fresh.trim()) continue;
        child.shown = end;
        this.emitInner(taskId, { kind: "text", content: fresh.trim() });
        shown = true;
        continue;
      }
      if (item.kind !== "tool") continue;
      const u = item.call;
      let call = child.calls.get(u.toolCallId);
      if (!call) {
        call = { startedAt: Date.now(), done: false };
        child.calls.set(u.toolCallId, call);
        this.emitInner(taskId, {
          ...toolUse(u, this.panelToolNames(), this.config.cwd),
          toolUseId: u.toolCallId,
          startedAt: call.startedAt,
        });
        shown = true;
      }
      if (!call.done && finished(u)) {
        call.done = true;
        // A panel call's result is the panel's answer (agy/subagent-run).
        const panel = panelCall(u);
        const key = panel && callKey(panel.tool, panel.args);
        const at = key ? this.answers.findIndex((a) => a.key === key) : -1;
        const answer = at >= 0 ? this.answers.splice(at, 1)[0] : undefined;
        this.emitInner(taskId, {
          ...resolveToolResult(u, answer, {
            conversationId: child.conversation,
            sinceMs: call.startedAt,
          }),
          toolUseId: u.toolCallId,
          durationMs: Date.now() - call.startedAt,
        });
        shown = true;
        const args = obj(u.args ?? u.rawInput);
        if (u.name === "send_message" && args.Recipient === this.sessionId) {
          child.report = str(args.Message).trim() || child.report;
        }
      }
    }
    if (shown) child.changedAt = Date.now();
  }

  private endChild(taskId: string, child: Child, status: "completed" | "failed" | "stopped"): void {
    child.done = true;
    this.emit("event", {
      kind: "subagent_done",
      content: child.report,
      toolUseId: taskId,
      subagent: {
        taskId,
        description: "",
        status,
        durationMs: child.changedAt - child.startedAt,
        summary: child.report,
      },
    });
    this.emit("backgroundTasks", this.backgroundTaskList);
    if (!this.busy) this.settleState();
  }

  // --- the panel's tasks -----------------------------------------------------

  private timers(): boolean {
    return AgySession.hooks?.timers !== false;
  }

  private logPath(id: string): string {
    this.tasksDir ??= fs.mkdtempSync(path.join(os.tmpdir(), "agent-team-agy-tasks-"));
    return path.join(this.tasksDir, `${id}.log`);
  }

  // `run`: the command, waited on for a while; one still running goes on
  // as a task of agy's call. A call agy's stream does not show (a
  // subagent's) waits for its end.
  private async runTask(args: Obj): Promise<string> {
    const command = str(args.command);
    if (!command.trim()) throw new Error("No command given.");
    const waitS = typeof args.wait_seconds === "number" ? args.wait_seconds : WAIT_DEFAULT_S;
    const meta = currentMcpCallMeta();
    const fromSubagent = this.isSubagentCall(meta);
    const fromMain = Boolean(
      !fromSubagent &&
      meta?.conversationId &&
      this.sessionId &&
      meta.conversationId === this.sessionId,
    );
    const id = `t${++this.taskCount}-${this.taskTag}`;
    const log = this.logPath(id);
    const shell = new ShellTask(id, command, this.config.cwd, log);
    // An empty group's id may be another's later: none is kept.
    this.spawned = this.spawned.filter((s) => s.groupAlive());
    this.spawned.push(shell);
    this.waiting.set(shell, { key: callKey("run", args), subagent: fromSubagent, fromMain });
    try {
      if (waitS > 0) {
        let timer: NodeJS.Timeout | undefined;
        const waited = new Promise<null>((r) => (timer = setTimeout(() => r(null), waitS * 1000)));
        const end = await Promise.race([shell.ended, waited]);
        clearTimeout(timer);
        if (end) return finishedText(end);
      }
      // agy's stream may show the call a moment after its MCP request.
      // When MCP _meta identifies a subagent call, skip main-call matching.
      let found = false;
      if (!fromSubagent && !shell.isStopped) {
        found = this.backgroundTask({ id, args, log }, shell);
        const maxTries = fromMain ? MAIN_MATCH_TRIES : MATCH_TRIES;
        for (let i = 0; !found && i < maxTries && shell.running && !shell.isStopped; i++) {
          await new Promise((r) => setTimeout(r, MATCH_RETRY_MS));
          if (shell.isStopped) break;
          found = this.backgroundTask({ id, args, log }, shell);
        }
      }
      if (!found) {
        if (!shell.running || shell.isStopped) return finishedText(await shell.ended);
        // A subagent's call, which agy's stream does not show
        // (agy/subagent-run): no card, and no end the panel can tell it.
        this.subagentTask(id, command, log, shell);
        if (waitS > 0) return finishedText(await shell.ended);
        return `Running in the background as task ${id}, its output in ${log}. The panel cannot tell a subagent when it ends: ask task_output for that; task_stop ends it.`;
      }
      return `Still running after ${waitS} s: it goes on in the background as task ${id}, its output in ${log}. The panel sends you its exit code and output in a new message when it ends; do not poll it or wait for it.`;
    } finally {
      this.waiting.delete(shell);
    }
  }

  // The `run` call still open in this turn with these arguments gets the
  // task as its card. False when none is.
  backgroundTask(run: BackgroundRun, shell: ShellTask | null = null): boolean {
    const key = callKey("run", run.args);
    const found = [...this.calls].find(([, c]) => !c.done && !c.task && c.key === key);
    if (!found) return false;
    AgySession.hooks?.onTaskBackground?.(run);
    const [callId, call] = found;
    call.task = run.id;
    const command = str(run.args.command);
    const description = str(run.args.description) || command;
    this.tasks.set(run.id, {
      command,
      callId,
      startedAt: call.startedAt,
      log: run.log,
      shell,
      end: null,
      daemon: run.args.daemon === true,
    });
    this.background.set(run.id, {
      id: run.id,
      type: "local_bash",
      description,
      since: call.startedAt,
    });
    this.emit("event", {
      kind: "subagent_start",
      content: description,
      toolUseId: callId,
      subagent: {
        taskId: run.id,
        description,
        prompt: fenced(command, "bash"),
        agentType: "shell",
        taskType: "local_bash",
        status: "running",
        events: [],
      },
    });
    this.emit("backgroundTasks", this.backgroundTaskList);
    if (shell) void shell.ended.then((end) => this.taskEnded(run.id, end));
    return true;
  }

  // Listed with the agent's background tasks, where its Stop ends it.
  private subagentTask(id: string, command: string, log: string, shell: ShellTask): void {
    this.tasks.set(id, {
      command,
      callId: null,
      startedAt: shell.startedAt,
      log,
      shell,
      end: null,
      daemon: false,
    });
    this.background.set(id, {
      id,
      type: "local_bash",
      description: command,
      since: shell.startedAt,
    });
    this.emit("backgroundTasks", this.backgroundTaskList);
    if (!this.busy) this.settleState();
    void shell.ended.then((end) => this.taskEnded(id, end));
  }

  // A task's command ended: its card closes, and agy is told, at once when
  // it is free (wakeDue), else with the next prompt; a stopped one only
  // with the next prompt.
  taskEnded(id: string, end: TaskEnd): void {
    const task = this.tasks.get(id);
    if (!task || task.end) return;
    task.end = end;
    task.shell = null;
    this.background.delete(id);
    if (!task.callId) {
      this.emit("backgroundTasks", this.backgroundTaskList);
      if (!this.busy) this.settleState();
      return;
    }
    AgySession.hooks?.onTaskEnd?.(id, end);
    const failed = !end.stopped && end.exitCode !== 0;
    const summary = [tail(end.output), failed && `(${exitNote(end)})`].filter(Boolean).join("\n");
    this.emit("event", {
      kind: "subagent_done",
      content: end.output,
      toolUseId: task.callId,
      subagent: {
        taskId: id,
        description: "",
        status: end.stopped ? "stopped" : failed ? "failed" : "completed",
        durationMs: end.durationMs,
        summary,
      },
    });
    this.emit("backgroundTasks", this.backgroundTaskList);
    // After a Stop, not to wake agy right away.
    this.notes.push({
      id,
      command: task.command,
      end,
      wake: !end.stopped && !this.interruptRequested,
    });
    if (this.busy) return;
    this.settleState();
    if (this.wakeDue) this.emit("wakeDue");
  }

  private taskOutput(id: string): string {
    const task = this.tasks.get(id);
    if (!task) throw new Error(`No task ${id}.`);
    if (task.end) {
      // Told now: no prompt needs to.
      this.notes = this.notes.filter((n) => n.id !== id);
      return endedText(id, task.command, task.end);
    }
    const s = Math.round((Date.now() - task.startedAt) / 1000);
    return `Task ${id} is still running (${s} s so far). Output so far (its last lines; all of it in ${task.log}):\n${logTail(task.log) || "(none yet)"}`;
  }

  private taskStop(id: string): string {
    const task = this.tasks.get(id);
    if (!task) throw new Error(`No task ${id}.`);
    if (task.end || !task.shell) return `Task ${id} has already ended.`;
    task.shell.stop();
    return `Task ${id} is being stopped.`;
  }

  private resetMediaTracking(): void {
    this.mediaBytes = 0;
    this.mediaFiles = 0;
    this.mediaWarnedAt = 0;
  }

  private noteMediaRead(filePath: string): void {
    const ext = path.extname(filePath).toLowerCase();
    if (!MEDIA_EXT.has(ext)) return;
    const resolved = path.resolve(this.config.cwd, filePath);
    const size =
      AgySession.hooks?.statSize !== undefined
        ? AgySession.hooks.statSize(resolved)
        : safeFileSize(resolved);
    if (!size || size <= 0) return;
    this.mediaBytes += size;
    this.mediaFiles += 1;
    if (this.mediaBytes - this.mediaWarnedAt < AGY_MEDIA_WARN_BYTES) return;
    this.mediaWarnedAt = Math.floor(this.mediaBytes / AGY_MEDIA_WARN_BYTES) * AGY_MEDIA_WARN_BYTES;
    const rawMb = (this.mediaBytes / (1024 * 1024)).toFixed(1);
    const b64Mb = ((this.mediaBytes * 4) / 3 / (1024 * 1024)).toFixed(0);
    this.emit("event", {
      kind: "notice",
      level: "warning",
      content:
        `This agy session has loaded ${this.mediaFiles} media file${this.mediaFiles === 1 ? "" : "s"} (~${rawMb} MB raw, ~${b64Mb} MB base64) since the last compaction. ` +
        "agy re-sends every media file in context on each model request, which slows turns and can trigger 5m stream timeouts — send /compact soon, or inspect media in a subagent.",
    });
  }

  // Their cards close now (the session's listeners may be gone by the time
  // the processes exit). On a panel restart, undelivered ends and tasks
  // stopped by the restart stay in `this.notes` for getState().
  private stopTasks(persistForRestart = false): void {
    const dir = this.tasksDir;
    const clearDeletedLog = (log: string) => (dir && log.startsWith(dir + path.sep) ? "" : log);
    const kept: Note[] = persistForRestart
      ? [...(this.waking ?? []), ...this.inFlightNotes, ...this.notes].map((n) => ({
          ...n,
          end: { ...n.end, log: clearDeletedLog(n.end.log) },
          wake: false,
        }))
      : [];
    let closed = false;
    for (const [id, task] of this.tasks) {
      task.shell?.stop();
      task.shell = null;
      if (task.end) continue;
      const durationMs = Date.now() - task.startedAt;
      const partial = persistForRestart ? logTail(task.log) : "";
      task.end = {
        exitCode: null,
        signal: null,
        output: persistForRestart
          ? partial
            ? `Stopped by a panel restart.\n${partial}`
            : "Stopped by a panel restart."
          : "",
        log: persistForRestart ? clearDeletedLog(task.log) : task.log,
        durationMs,
        stopped: true,
      };
      this.background.delete(id);
      closed = true;
      if (!task.callId) continue;
      if (persistForRestart) {
        kept.push({ id, command: task.command, end: task.end, wake: false });
      }
      this.emit("event", {
        kind: "subagent_done",
        content: "",
        toolUseId: task.callId,
        subagent: { taskId: id, description: "", status: "stopped", durationMs },
      });
    }
    if (closed) {
      this.emit("backgroundTasks", this.backgroundTaskList);
      this.settleState();
    }
    // At once, with SIGKILL: no timer outlives a server that exits now.
    for (const shell of this.spawned.splice(0)) shell.killGroup(true);
    this.notes = kept;
    this.waking = null;
    this.inFlightNotes = [];
    this.tasksDir = null;
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }

  // Ends agy was not told after all, ahead of any since, to wake no one.
  private keepNotes(notes: Note[]): void {
    this.notes.unshift(...notes.map((n) => ({ ...n, wake: false })));
  }

  // A task ended while agy was free: the workspace sends it the end once
  // its queue is empty (a queued message takes it along instead).
  get wakeDue(): boolean {
    return !this.busy && this.notes.some((n) => n.wake);
  }

  takeWake(): { prompt: string; reason: string; banner: string } | null {
    if (!this.wakeDue) return null;
    const notes = this.notes.splice(0);
    this.waking = notes;
    const banner = bannerOf(notes);
    const prompt = notes.map((n) => endedText(n.id, n.command, n.end)).join("\n\n");
    return { prompt, reason: banner, banner };
  }

  private panelToolNames(): Set<string> {
    return new Set(this.toolset.tools.map((t: PanelTool) => t.name));
  }
}

// The replayed updates as the conversation's entries.
function conversation(updates: SessionUpdate[]): Item[] {
  const items: Item[] = [];
  const tools = new Map<string, { kind: "tool"; call: ToolCall }>();
  for (const u of updates) {
    switch (u.sessionUpdate) {
      // A slash command's prompt comes as two: the command, the rest.
      case "user_message_chunk": {
        const last = items.at(-1);
        if (last?.kind === "user") last.text += str(u.content?.text);
        else items.push({ kind: "user", text: str(u.content?.text) });
        break;
      }
      case "agent_message_chunk":
        if (str(u.content?.text)) items.push({ kind: "agent", text: str(u.content?.text) });
        break;
      case "agent_thought_chunk":
        if (str(u.content?.text)) items.push({ kind: "thought", text: str(u.content?.text) });
        break;
      case "tool_call":
      case "tool_call_update": {
        const known = tools.get(u.toolCallId);
        if (known) known.call = { ...known.call, ...u };
        else {
          const item = { kind: "tool" as const, call: { ...u } };
          tools.set(u.toolCallId, item);
          items.push(item);
        }
        break;
      }
      default:
        break;
    }
  }
  return items;
}

const finished = (c: ToolCall) => c.status === "completed" || c.status === "failed";

// The wake-up banner for tasks' ends: those that finished (a stop wakes no
// one).
function bannerOf(notes: Note[]): string {
  const woke = notes.filter((n) => n.wake).map((n) => `\`${n.command}\``);
  return woke.length ? `${woke.join(", ")} finished` : "";
}

const exitNote = (end: TaskEnd) =>
  end.exitCode !== null ? `exit code ${end.exitCode}` : (end.signal ?? "did not start");

// A panel call as both its MCP request and agy's update name it; agy adds
// a toolSummary of its own to the arguments of both.
function callKey(tool: string, args: unknown): string {
  const { toolSummary: _, ...rest } = obj(args);
  return JSON.stringify([
    tool,
    Object.keys(rest)
      .sort()
      .map((k) => [k, rest[k]]),
  ]);
}

function tail(text: string, lines = 6): string {
  return text.trimEnd().split("\n").slice(-lines).join("\n");
}

// agy's one-time timer: `schedule` {DurationSeconds, Prompt} (agy/subagent).
function timerOf(u: ToolCall): { at: number; prompt: string; set: boolean } {
  const args = obj(u.args ?? u.rawInput);
  const s = typeof args.DurationSeconds === "number" ? args.DurationSeconds : 0;
  return { at: Date.now() + s * 1000, prompt: str(args.Prompt), set: false };
}

function commandOf(u: ToolCall): string | undefined {
  const args = obj(u.args ?? u.rawInput);
  return u.name === "run_command" ? str(args.CommandLine) || undefined : undefined;
}

// Recognises a panel MCP call in either eager (`mcp_panel_<tool>`) or lazy
// (`call_mcp_tool` with `ServerName: "panel"`, agy 1.5.26+) form.
function panelCall(u: ToolCall): { tool: string; args: Obj } | null {
  const name = u.name ?? "";
  const raw = obj(u.args ?? u.rawInput);
  const direct = /^mcp_panel_(.+)$/.exec(name);
  if (direct) return { tool: direct[1], args: raw };
  if (name === "call_mcp_tool" && str(raw.ServerName) === "panel") {
    const tool = str(raw.ToolName);
    if (tool) return { tool, args: obj(raw.Arguments) };
  }
  return null;
}

function resolveToolResult(
  u: ToolCall,
  answer: { text: string; isError: boolean } | undefined,
  webSearch?: { conversationId: string | null; query?: string; sinceMs?: number },
): StreamEvent & { content: string } {
  const hasContent = (u.content ?? []).some(
    (c) => (c.type === "content" && Boolean(str(c.content?.text))) || c.type === "diff",
  );
  const hasRaw =
    typeof u.rawOutput === "string" ? Boolean(u.rawOutput) : Boolean(str(obj(u.rawOutput).output));
  if (answer && !hasContent && !hasRaw) {
    return {
      kind: "tool_result",
      content: answer.text,
      ...((answer.isError || u.status === "failed") && { isError: true }),
    };
  }
  if (u.name === "search_web" && !hasContent && !hasRaw && u.status !== "failed") {
    const query = str(obj(u.args ?? u.rawInput).query).trim() || webSearch?.query || "";
    const convId = webSearch?.conversationId ?? null;
    if (convId && query) {
      const read = AgySession.hooks?.readWebSearch ?? readWebSearchSummary;
      const summary = read(convId, query, webSearch?.sinceMs);
      if (summary) {
        return { kind: "tool_result", content: summary, isMarkdown: true };
      }
    }
  }
  const res = toolResult(u);
  if (answer?.isError && !res.isError) return { ...res, isError: true };
  return res;
}

function resolveToolPath(raw: string, cwd: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (path.isAbsolute(trimmed)) return path.normalize(trimmed);
  return cwd ? path.resolve(cwd, trimmed) : trimmed;
}

// agy's tools as the Claude tools they match, so they render alike; the
// rest by their own name and agy's title for the call. agy adds a
// toolSummary of its own to every call's arguments.
function toolUse(u: ToolCall, panel: Set<string>, cwd: string): StreamEvent {
  const { toolSummary: _, ...args } = obj(u.args ?? u.rawInput);
  const name = u.name ?? "";
  const claude = (toolName: string, input: Obj): StreamEvent => ({
    kind: "tool_use",
    toolName,
    content: formatToolUse({ name: toolName, input }),
  });
  const p = panelCall(u);
  if (p) {
    const { toolSummary: __, ...pArgs } = p.args;
    if (p.tool === "run") return claude("Bash", { command: str(pArgs.command) });
    if (panel.has(p.tool)) return claude(`mcp__panel__${p.tool}`, pArgs);
  }
  switch (name) {
    case "run_command":
      return claude("Bash", { command: str(args.CommandLine) });
    case "read_file": {
      const filePath = resolveToolPath(str(args.Path) || u.locations?.[0]?.path || "", cwd);
      return filePath
        ? claude("Read", { file_path: filePath })
        : { kind: "tool_use", toolName: "Read", content: "**Read**" };
    }
    case "write_file": {
      const filePath = resolveToolPath(str(args.Path) || u.locations?.[0]?.path || "", cwd);
      return claude("Write", { file_path: filePath, content: str(args.Content) });
    }
    case "edit_file": {
      const filePath = resolveToolPath(str(args.Path) || u.locations?.[0]?.path || "", cwd);
      const edits = Array.isArray(args.Edits) ? args.Edits.map(obj) : [];
      if (edits.length > 0) {
        const hunks = edits
          .map((e) => {
            const oldLines = str(e.Target)
              .split("\n")
              .map((l) => `- ${l}`);
            const newLines = str(e.Replacement)
              .split("\n")
              .map((l) => `+ ${l}`);
            return [...oldLines, ...newLines].join("\n");
          })
          .join("\n@@\n");
        return {
          kind: "tool_use",
          toolName: "Edit",
          content: `**Edit** \`${filePath}\`\n${fenced(hunks, "diff")}`,
        };
      }
      return claude("Edit", {
        file_path: filePath,
        old_string: str(args.Target),
        new_string: str(args.Replacement),
      });
    }
    case "search_web": {
      const query = str(args.query).trim();
      const domain = str(args.domain).trim();
      const detail = [query && `\`${query}\``, domain && `(${domain})`].filter(Boolean).join(" ");
      return {
        kind: "tool_use",
        toolName: "WebSearch",
        content: detail ? `**WebSearch** ${detail}` : "**WebSearch**",
      };
    }
    // A subagent agy runs on its own, in a conversation of its own that
    // streams here only once loaded; the call returns at once
    // (agy/subagent).
    case "invoke_subagent": {
      const role = [str(args.Role), str(args.TypeName) && `(${str(args.TypeName)})`];
      const prompt = str(args.Prompt);
      return {
        kind: "tool_use",
        toolName: "Agent",
        content: `**Agent** ${role.filter(Boolean).join(" ")}${prompt ? `\n\n> ${prompt.replace(/\n/g, "\n> ")}` : ""}`,
      };
    }
    // A message to another of agy's conversations (a subagent's report).
    case "send_message": {
      const message = str(args.Message).trim();
      return {
        kind: "tool_use",
        toolName: "SendMessage",
        content: `**SendMessage**${message ? `\n\n> ${message.replace(/\n/g, "\n> ")}` : ""}`,
      };
    }
    // Questions for the user, with the options agy offers.
    case "ask_question": {
      const questions = Array.isArray(args.questions) ? args.questions.map(obj) : [];
      const body = questions.map((q) => {
        const options = Array.isArray(q.options) ? q.options.map((o) => `- ${str(o)}`) : [];
        const any = q.is_multi_select === true ? " *(any of)*" : "";
        return [`**${str(q.question)}**${any}`, ...options].join("\n");
      });
      return {
        kind: "tool_use",
        toolName: "AskQuestion",
        content: [`**AskQuestion**`, ...body].join("\n\n"),
      };
    }
    // agy's checklist of the turn's steps (1.5.18), each call the whole list.
    case "update_steps": {
      const steps = Array.isArray(args.steps) ? args.steps.map(obj) : [];
      const lines = steps.map((s) => {
        const status = str(s.status);
        const mark = status === "done" || status === "completed" ? "x" : " ";
        const now = status === "in_progress" ? " *(in progress)*" : "";
        return `- [${mark}] ${str(s.title)}${now}`;
      });
      return {
        kind: "tool_use",
        toolName: name,
        content: ["**update_steps**", ...lines].join("\n"),
      };
    }
    // agy's timer, which wakes it with its prompt (agy/subagent).
    case "schedule": {
      const s = typeof args.DurationSeconds === "number" ? ` in ${args.DurationSeconds} s` : "";
      const prompt = str(args.Prompt);
      return {
        kind: "tool_use",
        toolName: name,
        content: `**schedule**${s}${prompt ? `: ${prompt}` : ""}`,
      };
    }
    // A background command's state, by its task id ("<conversation>/task-8").
    case "manage_task": {
      const task = str(args.TaskId).split("/").at(-1);
      return {
        kind: "tool_use",
        toolName: name,
        content: `**manage_task** ${str(args.Action)}${task ? ` \`${task}\`` : ""}`,
      };
    }
  }
  if (name === "call_mcp_tool") {
    const server = str(args.ServerName);
    const tool = str(args.ToolName);
    if (server && tool) {
      const toolArgs = obj(args.Arguments);
      const hasArgs = Object.keys(toolArgs).length > 0;
      return {
        kind: "tool_use",
        toolName: `mcp__${server}__${tool}`,
        content: hasArgs
          ? `**${server}/${tool}**\n${fenced(JSON.stringify(toolArgs, null, 2), "json")}`
          : `**${server}/${tool}**`,
      };
    }
  }
  const label = name || u.kind || "tool";
  const title = u.title?.trim();
  return {
    kind: "tool_use",
    toolName: label,
    content: title && title !== label ? `**${label}** ${title}` : `**${label}**`,
  };
}

function toolResult(u: ToolCall): StreamEvent & { content: string } {
  const failed = u.status === "failed";
  const out = obj(u.rawOutput);
  const exit = typeof out.exit_code === "number" ? out.exit_code : 0;
  const error = (failed || exit !== 0) && { isError: true };
  if (u.name === "run_command" && typeof out.output === "string") {
    const status = exit !== 0 ? ` (exit code ${exit})` : "";
    return { kind: "tool_result", content: `${commandOutput(out.output)}${status}`, ...error };
  }
  if (u.name === "ask_question" && !failed && !u.content?.length) {
    return {
      kind: "tool_result",
      content: "Answer in a message.",
    };
  }
  if (u.name === "invoke_subagent" && !failed && !u.content?.length) {
    return { kind: "tool_result", content: "Started; it reports back to agy." };
  }
  if (u.name === "write_file" || u.name === "edit_file") {
    return { kind: "tool_result", content: failed ? "failed" : "applied", ...error };
  }
  const texts = (u.content ?? [])
    .map((c) =>
      c.type === "content" ? str(c.content?.text) : c.type === "diff" ? diffText(c) : "",
    )
    .filter(Boolean);
  const diffs = (u.content ?? []).some((c) => c.type === "diff");
  if (diffs) {
    return {
      kind: "tool_result",
      content: fenced(texts.join("\n"), "diff"),
      isMarkdown: true,
      ...error,
    };
  }
  const rawText = typeof u.rawOutput === "string" ? u.rawOutput : "";
  const body = str(out.output) || texts.join("\n") || rawText || (failed ? "failed" : "done");
  return { kind: "tool_result", content: body, ...error };
}

// run_command's report: "Created At: …\nCompleted At: …\nCommand exited
// with code 0.\n\nCommand output:\n<output>" (the times only on some), its
// output with the terminal's line ends.
function commandOutput(report: string): string {
  const at = report.indexOf("Command output:\n");
  const output = at >= 0 ? report.slice(at + "Command output:\n".length) : report;
  return output.replace(/\r\n/g, "\n").replace(/\n$/, "") || "(no output)";
}

function safeFileSize(filePath: string): number | null {
  try {
    return fs.statSync(filePath).size;
  } catch {
    return null;
  }
}

function diffText(c: { path?: string; oldText?: string | null; newText?: string }): string {
  const old = (c.oldText ?? "").split("\n").map((l) => `- ${l}`);
  const neu = (c.newText ?? "").split("\n").map((l) => `+ ${l}`);
  return [`--- ${c.path ?? ""}`, ...(c.oldText ? old : []), ...neu].join("\n");
}
