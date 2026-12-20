import {
  SessionConfig,
  StreamEvent,
  SessionState,
  CommandInfo,
  ContextUsage,
  RunState,
  BackgroundTask,
  BackgroundTaskCheck,
  ThinkingStats,
  fenced,
} from "../session/claude";
import type { GitInfo, PrInfo } from "../repo/git";
import { HostSessionHandle, HostRegistry } from "../session/host";
import type { RateLimitSnapshot } from "../session/codex-rpc";
import { DEFAULT_TASK_CHECK_MINUTES, taskCheckIntervals } from "../config/config";
import {
  MODEL_OPTIONS,
  backendForModel,
  defaultEffortForModel,
  effortLevelsForModel,
  supportsFastMode,
} from "../config/presets";

export type MessageStatus = "streaming" | "done" | "error" | "queued";
export type MessageKind = "user" | "agent" | "system";

export interface MessageImage {
  name: string;
  url: string;
}

export interface ForwardRef {
  messageId: string;
  fromAgent: string;
  fromAvatar: string;
  preview: string;
}

export interface Message {
  id: string;
  kind: MessageKind;
  agentId: string | null;
  content: string;
  timestamp: number;
  status: MessageStatus;
  events?: StreamEvent[];
  turnId?: string;
  images?: MessageImage[];
  forwardRef?: ForwardRef;
  // Sent by another session rather than typed by the user.
  from?: MessageOrigin;
  // Queued-message bookkeeping: which agent will run it and the fully built
  // prompt to dispatch (kept on the message so queues survive restarts).
  queuedFor?: string;
  queuedPrompt?: string;
  // Handed to the running turn (Codex steer) and not yet read by the model:
  // the queue leaves it alone and it cannot be cancelled. A turn that ends
  // without reading it, or a restart, gives it back to the queue.
  steering?: boolean;
  // Agent replies: reasoning effort the turn ran with, whether it ran in
  // fast mode, and the context occupancy reported when it finished.
  effort?: string;
  fast?: boolean;
  // Agent replies: the model the turn ran on (an agent's model can change).
  model?: string;
  context?: ContextUsage;
  // Thinking tokens and time of the turn (Claude; from the API usage).
  thinking?: ThinkingStats;
  // "summary" when the events carry only chips/counts (history pages); the
  // full events arrive via load_message_details.
  detail?: "summary";
}

export interface AgentInfo {
  id: string;
  name: string;
  model: string;
  avatar: string;
  color: string;
  isDefault: boolean;
  // Named account from config [accounts.*]; undefined = local login.
  account?: string;
}

// Wire form of an agent: info plus transient runtime state.
export interface AgentRuntimeInfo extends AgentInfo {
  busy: boolean;
  state: RunState;
  activity: string | null;
  effort: string | null;
  // The levels /effort takes for its model.
  effortLevels: string[];
  fast: boolean;
  // Codex goal objective in force, if one was set with /goal.
  goal: string | null;
  // Background work the agent is waiting on (see RunState "waiting").
  backgroundTasks: BackgroundTask[];
  // Context occupancy at the end of its last turn, when known.
  context: ContextUsage | null;
  // A scheduled wake-up it is sleeping until.
  wake: { at: number; reason: string } | null;
}

export interface AgentState extends AgentInfo {
  session: SessionState;
  // AgentEntry.delivered, and whether the agent got another message since.
  delivered?: TurnInput & { since?: boolean };
  // A rate-limit pause still to be retried, with the prompt the retry sends.
  pausedUntil?: number;
  lastPrompt?: string;
}

// A workspace in a project: its lead agent's, or a worker session the lead
// started (see project/manager.ts).
export type ProjectRole = "lead" | "worker";

export interface ProjectLink {
  projectId: string;
  role: ProjectRole;
  // A worker kept to its own task: its panel tools reach nothing else of
  // the project.
  isolated?: boolean;
  // A worker that does not report to the lead (one the user made, or one
  // the user switched off): it reads the project, the lead neither hears
  // from it nor sends it work.
  unreported?: boolean;
}

// Who sent a message the user did not type: the project's lead, one of its
// worker sessions, another project's lead, or the panel about a worker (its
// workspace and name).
export interface MessageOrigin {
  workspaceId: string;
  name: string;
  role: "lead" | "worker" | "peer" | "panel";
  // The sender's project, for a peer.
  projectId?: string;
}

// How the panel names a message's sender (the client's label matches).
export function originLabel(from: MessageOrigin): string {
  if (from.role === "lead") return "Lead";
  if (from.role === "panel") return `Panel · ${from.name}`;
  return from.role === "peer" ? `${from.name} · lead` : from.name;
}

export interface WorkspaceInfo {
  id: string;
  name: string;
  project: string;
  hostId: string;
  cwd: string;
  git: GitInfo | null;
  pr: PrInfo | null;
  agents: AgentRuntimeInfo[];
  messages: Message[];
  createdAt: number;
  lastMessageAt?: number;
  // Set while the workspace is archived (idle past the configured window or
  // archived by hand). Archived workspaces keep their history on disk only.
  archivedAt: number | null;
  projectLink?: ProjectLink;
  // A worker stopped on the user (project/manager.ts awaitsUser); the server
  // adds it to the list it sends.
  awaitsUser?: boolean;
  // Messages since any client last showed the session: one count for every
  // device, so a reply read on the phone is read on the desktop too.
  unread: number;
}

export interface WorkspaceState {
  id: string;
  name: string;
  project: string;
  hostId: string;
  cwd: string;
  agents: AgentState[];
  // Absent when the workspace's history is not loaded in memory; the
  // persistence layer then keeps whatever is already on disk.
  messages?: Message[];
  createdAt: number;
  lastActivityAt?: number;
  archivedAt?: number | null;
  projectLink?: ProjectLink;
  unread?: number;
}

type CommandOutcome = string | { forward: string } | null;

export interface AgentEntry {
  info: AgentInfo;
  session: HostSessionHandle;
  handler: (event: StreamEvent) => void;
  currentMsg: Message | null;
  // Last prompt dispatched to the session — the retry unit for rate limits.
  lastPrompt?: string;
  // While set (epoch ms), the queue holds and dequeueNext is a no-op.
  pausedUntil?: number;
  // The pause ends in a retry of lastPrompt (a rate limit), not just in the
  // queue moving on (spaced starts); with no lastPrompt, in a carry-on.
  retryPending?: boolean;
  // Transient "doing X right now" label from the session (see setActivity).
  activity?: string | null;
  runState?: RunState;
  // Context at the end of the last turn (or latest live step); undefined until looked up.
  lastContext?: ContextUsage | null;
  // Live context emitted before the turn's first visible chunk created currentMsg.
  turnContext?: ContextUsage;
  // The message the agent got last, and the last one from another session
  // (the same record while nothing came after it).
  input?: TurnInput;
  delivered?: TurnInput;
  taskChecks?: Map<string, TaskWatchState>;
  taskCheckTimer?: ReturnType<typeof setTimeout>;
  checkingTaskIds?: Set<string>;
  // Exact task IDs of the last health-check prompt, so rate-limit retry only
  // rechecks those tasks and restart teardown drops the retry cleanly.
  retryTaskIds?: Set<string>;
}

interface TaskWatchState {
  checks: number;
  firstSeenAt: number;
  lastCheckAt: number;
}

// A message an agent got and the turns it drove: their replies (a wake-up's
// included, not a local command's), what cut the latest short, and whether
// its sender has heard what came of it.
export interface TurnInput {
  id: string;
  replies: string[];
  stopped?: "user" | "restart";
  answered?: boolean;
  // Background work or a wake-up was still to come: a crash cuts it off.
  waiting?: boolean;
}

export interface WorkspaceCallbacks {
  onNewMessage: (wsId: string, msg: Message) => void;
  onStreamEvent: (wsId: string, msg: Message, event: StreamEvent) => void;
  onMessageDone: (
    wsId: string,
    msgId: string,
    status: MessageStatus,
    content: string,
    events?: StreamEvent[],
    patch?: Partial<Pick<Message, "context" | "effort" | "thinking">>,
  ) => void;
  onAgentBusy?: (wsId: string, agentId: string) => void;
  onAgentIdle?: (wsId: string, agentId: string) => void;
  onCommandsChanged?: (wsId: string, commands: CommandInfo[]) => void;
  onRateLimit?: (
    wsId: string,
    agentId: string,
    info: { rateLimitType?: string; resetsAt?: number },
  ) => void;
  onAgentActivity?: (wsId: string, agentId: string, activity: string | null) => void;
  onAgentContext?: (
    wsId: string,
    agentId: string,
    context: ContextUsage,
    messageId?: string,
  ) => void;
  onAgentState?: (wsId: string, agentId: string, state: RunState) => void;
  // Agent attributes changed: persistent ones (effort level...) or, when
  // `transient`, runtime-only ones (background tasks) that need no save.
  onAgentUpdated?: (wsId: string, agent: AgentRuntimeInfo, transient?: boolean) => void;
  // A Codex session's account limits changed (its rate-limit update).
  onCodexQuota?: (limits: RateLimitSnapshot) => void;
  // A message left the list (an empty reply a steered message replaced).
  onMessageRemoved?: (wsId: string, msgId: string) => void;
  // An SDK message the session did not know how to render; logged so a
  // missing rendering is diagnosable instead of silent.
  onUnhandled?: (wsId: string, agentId: string, msg: unknown) => void;
  // Credentials and provider settings a model runs with for an account (a
  // DeepSeek model talks to another endpoint than a Claude one).
  sessionEnv?: (model: string, account?: string) => Record<string, string> | undefined;
  // Backoff schedule (ms) for periodic health checks on background shell/monitor
  // tasks; [] disables. Accepts a getter so config hot-reload takes effect live.
  taskCheckIntervalsMs?: number[] | (() => number[]);
}

// Persisted events from older versions may lack fields the renderer
// indexes (content), and running tasks cannot survive a restart — at any
// nesting depth.
export function normalizeEvents(events: StreamEvent[]): void {
  for (const ev of events) {
    if (typeof ev.content !== "string") ev.content = "";
    const sa = ev.subagent;
    if (!sa) continue;
    if (ev.kind === "subagent_start" && (sa.status === "running" || sa.status == null)) {
      sa.status = "stopped";
    } else if (sa.status === "running") {
      sa.status = "stopped";
    }
    if (sa.events) normalizeEvents(sa.events);
  }
}

// Apply an inner event to a subagent's transcript. Carriers nest: a
// grandchild's event arrives as progress(child, _innerEvent: progress(grand,
// _innerEvent: ev)), so recurse into the nested start's own transcript.
function applyInnerEvent(saEvents: StreamEvent[], innerEvent: StreamEvent): void {
  if (innerEvent.kind === "tool_result" && innerEvent.toolUseId) {
    const i = saEvents.findIndex(
      (e) => e.kind === "tool_use" && e.toolUseId === innerEvent.toolUseId,
    );
    if (i >= 0) {
      saEvents[i].toolResult = innerEvent.content;
      if (innerEvent.isMarkdown) saEvents[i].toolResultIsMarkdown = true;
      if (innerEvent.isError) saEvents[i].toolResultIsError = true;
      if (innerEvent.durationMs != null) saEvents[i].durationMs = innerEvent.durationMs;
      return;
    }
  }
  if (innerEvent.kind === "subagent_progress" && innerEvent.subagent?.taskId) {
    const nid = innerEvent.subagent.taskId;
    const nested = innerEvent.subagent._innerEvent;
    if (nested) {
      const si = saEvents.findIndex(
        (e) => e.kind === "subagent_start" && e.subagent?.taskId === nid,
      );
      if (si >= 0) applyInnerEvent((saEvents[si].subagent!.events ??= []), nested);
      // No start here: the carrier has nowhere to go; drop it.
      return;
    }
    const i = saEvents.findIndex(
      (e) => e.kind === "subagent_progress" && e.subagent?.taskId === nid,
    );
    if (i >= 0) {
      saEvents[i] = innerEvent;
      return;
    }
  }
  if (innerEvent.kind === "subagent_done" && innerEvent.subagent?.taskId) {
    const nid = innerEvent.subagent.taskId;
    const pi = saEvents.findIndex(
      (e) => e.kind === "subagent_progress" && e.subagent?.taskId === nid,
    );
    if (pi >= 0) saEvents.splice(pi, 1);
    const si = saEvents.findIndex((e) => e.kind === "subagent_start" && e.subagent?.taskId === nid);
    if (si >= 0) {
      saEvents[si].subagent!.status = innerEvent.subagent.status;
      saEvents[si].subagent!.summary = innerEvent.subagent.summary;
      saEvents[si].subagent!.usage = innerEvent.subagent.usage;
      saEvents[si].subagent!.durationMs = innerEvent.subagent.durationMs;
    }
  }
  saEvents.push(innerEvent);
}

export class Workspace {
  id: string;
  name: string;
  project: string;
  hostId: string;
  cwd: string;
  agents = new Map<string, AgentEntry>();
  messages: Message[] = [];
  createdAt: number;
  // Timestamp of the newest message; maintained so it survives unloading.
  lastActivityAt: number;
  archivedAt: number | null = null;
  projectLink?: ProjectLink;
  // Messages since a client last showed it (WorkspaceInfo.unread).
  unseen = 0;
  // False once the history has been unloaded (archived workspace). Every
  // path that touches `messages` must call ensureLoaded via the server first.
  messagesLoaded = true;
  // Filled by the server's background git scanner; getInfo must never run
  // git itself (a synchronous call here used to block the whole event loop).
  git: GitInfo | null = null;
  pr: PrInfo | null = null;

  private cb?: WorkspaceCallbacks;
  private hostRegistry: HostRegistry;
  private disposed = false;
  // Messages changed since the history was last saved; new and dropped
  // ones are found without it (HistoryDb.save).
  private changed = new Set<string>();

  constructor(
    id: string,
    name: string,
    project: string,
    hostId: string,
    cwd: string,
    hostRegistry: HostRegistry,
    cb?: WorkspaceCallbacks,
  ) {
    this.id = id;
    this.name = name;
    this.project = project;
    this.hostId = hostId;
    this.cwd = cwd;
    this.hostRegistry = hostRegistry;
    this.createdAt = Date.now();
    this.lastActivityAt = this.createdAt;
    this.cb = cb;
  }

  get isArchived(): boolean {
    return this.archivedAt !== null;
  }

  get isIdle(): boolean {
    for (const a of this.agents.values()) {
      if (a.session.isRunning) return false;
      if (this.agentState(a) === "waiting") return false;
    }
    return !this.messages.some((m) => m.status === "queued" || m.status === "streaming");
  }

  // Nothing will run here until a message arrives: no turn, queued message,
  // background task, scheduled wake-up or rate-limit pause.
  get isQuiet(): boolean {
    if (!this.isIdle) return false;
    const now = Date.now();
    for (const a of this.agents.values()) {
      if (this.agentState(a) !== "idle") return false;
      if (a.retryPending || (a.pausedUntil && now < a.pausedUntil)) return false;
    }
    return true;
  }

  // Per agent, the last message another session sent it and what came of
  // it: the replies of the turns it drove, whether the latest was stopped,
  // and whether the user has written to the agent since.
  lastDelivered(): Array<{
    agentId: string;
    input: Message;
    replies: Message[];
    stopped?: "user" | "restart";
    answered: boolean;
    since: boolean;
  }> {
    const out = [];
    for (const [agentId, a] of this.agents) {
      const d = a.delivered;
      const input = d && this.messages.find((m) => m.id === d.id);
      if (!input) continue;
      const replies = this.messages.filter((m) => d.replies.includes(m.id));
      out.push({
        agentId,
        input,
        replies,
        stopped: d.stopped,
        answered: !!d.answered,
        since: a.input !== d,
      });
    }
    return out;
  }

  // Per agent, the last message it got, the replies of the turns it drove
  // and what cut the latest short. A restart keeps that record only for a
  // message from another session; for the user's the messages stand in: the
  // last one not a slash command (the panel may have answered it itself)
  // and the replies up to the next.
  lastTurns(): Array<{
    agentId: string;
    input: Message;
    replies: Message[];
    stopped?: "user" | "restart";
  }> {
    const out = [];
    for (const [agentId, a] of this.agents) {
      const t = a.input;
      if (t) {
        const input = this.messages.find((m) => m.id === t.id);
        if (!input) continue;
        const replies = this.messages.filter((m) => t.replies.includes(m.id));
        out.push({ agentId, input, replies, stopped: t.stopped });
        continue;
      }
      const typed = (m: Message) =>
        m.kind === "user" && m.status !== "queued" && !m.content.trimStart().startsWith("/");
      let i = this.messages.length - 1;
      while (i >= 0 && !typed(this.messages[i])) i--;
      if (i < 0) continue;
      let next = i + 1;
      while (next < this.messages.length && this.messages[next].kind !== "user") next++;
      const replies = this.messages.slice(i + 1, next).filter((m) => m.agentId === agentId);
      out.push({ agentId, input: this.messages[i], replies });
    }
    return out;
  }

  // Archived: no retry is left to run, and nobody waits on a word from it.
  settleForArchive(): void {
    for (const a of this.agents.values()) {
      this.dropRetry(a);
      if (a.delivered) a.delivered.answered = true;
    }
  }

  // The session no longer reports to the lead: a rate-limit retry of what
  // the lead sent is not run.
  dropLeadRetries(): void {
    for (const a of this.agents.values()) {
      const from = this.messages.find((m) => m.id === a.input?.id)?.from?.role;
      if (from !== "lead" && from !== "panel") continue;
      this.dropRetry(a);
      a.lastPrompt = undefined;
    }
  }

  // Its sender has heard what came of a delivered message.
  markAnswered(messageId: string): void {
    for (const a of this.agents.values()) {
      if (a.delivered?.id === messageId) a.delivered.answered = true;
    }
  }

  takeChanged(): Set<string> {
    const changed = this.changed;
    this.changed = new Set();
    return changed;
  }

  hasChanges(): boolean {
    return this.changed.size > 0;
  }

  touch(ids: Iterable<string>): void {
    for (const id of ids) this.changed.add(id);
  }

  // Every change a client is told about is one to save.
  private streamed(msg: Message, event: StreamEvent): void {
    this.changed.add(msg.id);
    this.cb?.onStreamEvent(this.id, msg, event);
  }

  private finished(
    id: string,
    status: MessageStatus,
    content: string,
    events?: StreamEvent[],
    patch?: Partial<Pick<Message, "context" | "effort" | "thinking">>,
  ): void {
    this.changed.add(id);
    this.cb?.onMessageDone(this.id, id, status, content, events, patch);
  }

  private pushMessage(msg: Message): void {
    this.messages.push(msg);
    if (msg.timestamp > this.lastActivityAt) this.lastActivityAt = msg.timestamp;
    this.unseen++;
    this.cb?.onNewMessage(this.id, msg);
  }

  // Drop the history from memory (it stays on disk). Only meaningful for an
  // idle workspace; the server persists before calling this.
  unloadMessages(): void {
    this.messages = [];
    this.messagesLoaded = false;
    for (const entry of this.agents.values()) entry.currentMsg = null;
  }

  setMessages(messages: Message[]): void {
    for (const m of messages) if (m.events) normalizeEvents(m.events);
    this.messages = messages;
    this.messagesLoaded = true;
    const last = messages[messages.length - 1];
    if (last && last.timestamp > this.lastActivityAt) this.lastActivityAt = last.timestamp;
  }

  private pushSystemMessage(content: string): void {
    const msg: Message = {
      id: genId("msg"),
      kind: "system",
      agentId: null,
      content,
      timestamp: Date.now(),
      status: "done",
    };
    this.pushMessage(msg);
  }

  private makeAgentMsg(agentId: string): Message {
    const session = this.agents.get(agentId)?.session;
    const config = session?.nextTurnOptions ?? session?.getState().config;
    const effort = config?.effort ?? session?.effectiveEffort ?? undefined;
    const model = config?.model ?? this.agents.get(agentId)?.info.model;
    return {
      id: genId("msg"),
      kind: "agent",
      agentId,
      content: "",
      timestamp: Date.now(),
      status: "streaming",
      events: [],
      turnId: genId("turn"),
      ...(effort && { effort }),
      ...(config?.fast && { fast: true }),
      ...(model && { model }),
    };
  }

  // A reply no result will finish: done as it stands, and clients told.
  private settle(msg: Message): void {
    if (msg.status !== "streaming") return;
    msg.status = "done";
    this.finished(msg.id, "done", msg.content, msg.events);
  }

  // Every reply of the agent left streaming that no running turn will finish.
  private settleStale(entry: AgentEntry): void {
    const live = entry.session.isRunning ? entry.currentMsg : null;
    for (const m of this.messages) if (m.agentId === entry.info.id && m !== live) this.settle(m);
    if (entry.currentMsg && !live) {
      entry.currentMsg = null;
      this.cb?.onAgentIdle?.(this.id, entry.info.id);
    }
  }

  private ensureAgentMsg(entry: AgentEntry): Message {
    if (!entry.currentMsg) {
      // A turn the CLI started itself: no prompt of ours to retry, unless
      // one is still waiting for its retry.
      if (!entry.retryPending) {
        entry.lastPrompt = undefined;
        entry.retryTaskIds = undefined;
      }
      entry.currentMsg = this.makeAgentMsg(entry.info.id);
      if (entry.turnContext) {
        entry.currentMsg.context = entry.turnContext;
        entry.turnContext = undefined;
      }
      entry.input?.replies.push(entry.currentMsg.id);
      this.pushMessage(entry.currentMsg);
    }
    return entry.currentMsg;
  }

  // Process subagent progress/done on a specific message (may differ from currentMsg
  // when events arrive after the originating message was finalized by a result event).
  private handleSubagentOnMsg(msg: Message, event: StreamEvent): void {
    if (!msg.events) msg.events = [];
    const taskId = event.subagent?.taskId;

    if (event.kind === "subagent_progress") {
      const innerEvent = event.subagent?._innerEvent;
      const startIdx = msg.events.findIndex(
        (e) => e.kind === "subagent_start" && e.subagent?.taskId === taskId,
      );

      if (innerEvent && startIdx >= 0) {
        const saEvents = (msg.events[startIdx].subagent!.events ??= []);
        applyInnerEvent(saEvents, innerEvent);
        this.streamed(msg, event);
        return;
      }
      if (innerEvent) {
        // A carrier for a task whose start this message does not hold: not
        // renderable on its own, and pushing it made a phantom, permanently
        // running card. Drop it.
        return;
      }

      if (startIdx >= 0) event.contentOffset = msg.events[startIdx].contentOffset;
      const prev = msg.events.findIndex(
        (e) => e.kind === "subagent_progress" && e.subagent?.taskId === taskId,
      );
      if (prev >= 0) msg.events[prev] = event;
      else msg.events.push(event);
    } else if (event.kind === "subagent_done") {
      const startIdx = msg.events.findIndex(
        (e) => e.kind === "subagent_start" && e.subagent?.taskId === taskId,
      );
      if (startIdx >= 0) {
        event.contentOffset = msg.events[startIdx].contentOffset;
        msg.events[startIdx].subagent!.status = event.subagent?.status;
        msg.events[startIdx].subagent!.summary = event.subagent?.summary;
        msg.events[startIdx].subagent!.usage = event.subagent?.usage;
        // As the client merges it: an end without a time keeps the card's.
        if (event.subagent?.durationMs != null) {
          msg.events[startIdx].subagent!.durationMs = event.subagent.durationMs;
        }
      }
      const progIdx = msg.events.findIndex(
        (e) => e.kind === "subagent_progress" && e.subagent?.taskId === taskId,
      );
      if (progIdx >= 0) msg.events.splice(progIdx, 1);
      msg.events.push(event);
    }
    this.streamed(msg, event);
  }

  // Subagent events can arrive after the message containing subagent_start is
  // finalized. Search backwards to find the message that owns this subagent.
  private findToolUseOwner(toolUseId: string): Message | null {
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const m = this.messages[i];
      if (m.events?.some((e) => e.kind === "tool_use" && e.toolUseId === toolUseId)) return m;
    }
    return null;
  }

  private findSubagentOwner(taskId: string): Message | null {
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const m = this.messages[i];
      if (m.events?.some((e) => e.kind === "subagent_start" && e.subagent?.taskId === taskId)) {
        return m;
      }
    }
    return null;
  }

  private createEventHandler(agentId: string): (event: StreamEvent) => void {
    return (event: StreamEvent) => {
      const entry = this.agents.get(agentId);
      if (!entry) return;

      // Route subagent events to the message containing their subagent_start,
      // even if that message was already finalized. This prevents orphaned
      // subagent entries from appearing in a new message bubble.
      if (event.kind === "subagent_progress" || event.kind === "subagent_done") {
        const taskId = event.subagent?.taskId;
        if (taskId) {
          const ownerMsg = this.findSubagentOwner(taskId);
          if (ownerMsg && ownerMsg !== entry.currentMsg) {
            this.handleSubagentOnMsg(ownerMsg, event);
            return;
          }
        }
      }

      // Nothing in flight: a late tool result belongs to the call that
      // made it, and a banner (CLI notice, post-turn compaction, hook
      // failure) is a system line — opening an agent bubble for either left
      // a "streaming" message nothing would ever finish.
      if (!entry.currentMsg && !entry.session.isRunning) {
        if (event.kind === "tool_result" && event.toolUseId) {
          const owner = this.findToolUseOwner(event.toolUseId);
          if (owner) {
            const call = owner.events!.find(
              (e) => e.kind === "tool_use" && e.toolUseId === event.toolUseId,
            )!;
            call.toolResult = event.content;
            if (event.isMarkdown) call.toolResultIsMarkdown = true;
            if (event.isError) call.toolResultIsError = true;
            if (event.durationMs != null) call.durationMs = event.durationMs;
            this.streamed(owner, event);
            this.finished(owner.id, owner.status, owner.content, owner.events);
            return;
          }
          return;
        }
        if (event.kind === "notice" || event.kind === "compact" || event.kind === "retry") {
          this.pushSystemMessage(event.content);
          return;
        }
        // A card update whose card is in no loaded message (see above).
        if (event.kind === "subagent_progress" || event.kind === "subagent_done") return;
        // A task no turn of ours started: its card gets a reply of its own,
        // finished at once; its updates find it like any finished card's.
        if (event.kind === "subagent_start") {
          const msg = this.makeAgentMsg(agentId);
          this.pushMessage(msg);
          event.contentOffset = 0;
          msg.events!.push(event);
          this.streamed(msg, event);
          this.settle(msg);
          return;
        }
      }

      if (
        !entry.currentMsg &&
        event.kind !== "result" &&
        event.kind !== "error" &&
        event.kind !== "compact"
      ) {
        this.cb?.onAgentBusy?.(this.id, agentId);
      }

      if (event.kind === "text_delta") {
        const msg = this.ensureAgentMsg(entry);
        msg.content += event.content;
        this.streamed(msg, event);
      } else if (event.kind === "thinking_delta") {
        // Live only: relayed so the client can show thinking as it streams;
        // the finished block arrives as a "thinking" event and is what stays.
        const msg = this.ensureAgentMsg(entry);
        this.streamed(msg, event);
      } else if (event.kind === "thinking_tokens") {
        const msg = this.ensureAgentMsg(entry);
        const block = lastThinking(msg.events!);
        if (block && block.tokens == null) block.tokens = event.tokens;
        this.streamed(msg, event);
      } else if (event.kind === "text") {
        // text comes via text_delta streaming; finalized text event is redundant
      } else if (event.kind === "result") {
        if (entry.currentMsg) {
          // The retry succeeded; "API retry 2/10 in 5s" is no longer true.
          if (entry.currentMsg.events?.some((e) => e.kind === "retry")) {
            entry.currentMsg.events = entry.currentMsg.events.filter((e) => e.kind !== "retry");
          }
          // Defense in depth: a turn that ends with neither text nor any
          // visible event is a failure (CLI crash, network drop, spawn
          // problem) — render a diagnostic instead of a silent empty bubble.
          if (event.interrupted) {
            if (entry.input) entry.input.stopped = "user";
            entry.currentMsg.content = withInterrupted(entry.currentMsg.content);
          } else if (!entry.currentMsg.content.trim() && !(entry.currentMsg.events ?? []).length) {
            entry.currentMsg.content =
              "*(no output — the session ended without producing anything; check network/credentials or server logs)*";
          }
          entry.currentMsg.status = "done";
          const finalContext = event.context ?? entry.currentMsg.context;
          if (event.context) {
            const changed =
              !entry.lastContext ||
              entry.lastContext.tokens !== event.context.tokens ||
              entry.lastContext.window !== event.context.window;
            entry.currentMsg.context = event.context;
            entry.lastContext = event.context;
            if (changed) this.cb?.onAgentUpdated?.(this.id, this.agentInfo(entry), true);
          }
          if (event.effort) entry.currentMsg.effort = event.effort;
          if (event.thinking) entry.currentMsg.thinking = event.thinking;
          const patch = {
            ...(finalContext && { context: finalContext }),
            ...(event.effort && { effort: event.effort }),
            ...(event.thinking && { thinking: event.thinking }),
          };
          this.finished(
            entry.currentMsg.id,
            "done",
            entry.currentMsg.content,
            entry.currentMsg.events,
            Object.keys(patch).length ? patch : undefined,
          );
          // A turn the model answered while a retry waits (a wake-up, a
          // task's report): the limit is over. That turn saw the cut prompt,
          // so the retry carries on rather than sending it again, and now.
          if (entry.retryPending && answered(entry.currentMsg)) {
            entry.lastPrompt = undefined;
            entry.pausedUntil = Date.now();
          }
        }
        entry.currentMsg = null;
        entry.turnContext = undefined;
        this.cb?.onAgentIdle?.(this.id, agentId);
        setTimeout(() => this.afterTurn(agentId), 0);
      } else if (event.kind === "error") {
        // The error is an event (rendered as a red banner where it
        // happened); appending it to the text as well showed it twice.
        const msg = this.ensureAgentMsg(entry);
        // The model saw the prompt a waiting retry would send: it carries on.
        if (entry.retryPending && answered(msg)) entry.lastPrompt = undefined;
        msg.status = "error";
        event.contentOffset = msg.content.length;
        msg.events!.push(event);
        this.streamed(msg, event);
        this.finished(
          msg.id,
          "error",
          msg.content,
          msg.events,
          msg.context ? { context: msg.context } : undefined,
        );
        entry.currentMsg = null;
        entry.turnContext = undefined;
        this.cb?.onAgentIdle?.(this.id, agentId);
        setTimeout(() => this.afterTurn(agentId), 0);
      } else if (event.kind === "subagent_progress" || event.kind === "subagent_done") {
        const msg = this.ensureAgentMsg(entry);
        this.handleSubagentOnMsg(msg, event);
      } else if (event.kind === "retry") {
        // One retry banner per turn, updated in place.
        const msg = this.ensureAgentMsg(entry);
        const prev = msg.events!.findIndex((e) => e.kind === "retry");
        if (prev >= 0) {
          event.contentOffset = msg.events![prev].contentOffset;
          msg.events![prev] = event;
        } else {
          event.contentOffset = msg.content.length;
          msg.events!.push(event);
        }
        this.streamed(msg, event);
      } else if (event.kind === "tool_result" && event.toolUseId) {
        const msg = this.ensureAgentMsg(entry);
        const matchIdx = msg.events!.findIndex(
          (e) => e.kind === "tool_use" && e.toolUseId === event.toolUseId,
        );
        // A call an earlier reply of the turn made (a steered message
        // started a new one while it ran).
        const owner = matchIdx < 0 ? this.findToolUseOwner(event.toolUseId) : null;
        if (owner && owner !== msg) {
          const call = owner.events!.find(
            (e) => e.kind === "tool_use" && e.toolUseId === event.toolUseId,
          )!;
          call.toolResult = event.content;
          if (event.isMarkdown) call.toolResultIsMarkdown = true;
          if (event.isError) call.toolResultIsError = true;
          if (event.durationMs != null) call.durationMs = event.durationMs;
          this.streamed(owner, event);
          this.finished(owner.id, owner.status, owner.content, owner.events);
          return;
        }
        if (matchIdx >= 0) {
          msg.events![matchIdx].toolResult = event.content;
          if (event.isMarkdown) msg.events![matchIdx].toolResultIsMarkdown = true;
          if (event.isError) msg.events![matchIdx].toolResultIsError = true;
          if (event.durationMs != null) msg.events![matchIdx].durationMs = event.durationMs;
        } else {
          event.contentOffset = msg.content.length;
          msg.events!.push(event);
        }
        this.streamed(msg, event);
      } else {
        const msg = this.ensureAgentMsg(entry);
        event.contentOffset = msg.content.length;
        msg.events!.push(event);
        this.streamed(msg, event);
      }
    };
  }

  addAgent(
    name: string,
    model: string,
    avatar: string,
    color: string,
    config: Partial<SessionConfig>,
    account?: string,
  ): AgentInfo {
    const host = this.hostRegistry.get(this.hostId);
    if (!host) throw new Error(`Host not found: ${this.hostId}`);
    if (!host.connected) throw new Error(`Host not connected: ${this.hostId}`);

    const id = `agent-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const isDefault = this.agents.size === 0;

    const info: AgentInfo = { id, name, model, avatar, color, isDefault, account };
    const session = host.createSession(id, { cwd: this.cwd, model, ...config });
    const handler = this.attachSession(id, session);

    this.agents.set(id, { info, session, handler, currentMsg: null });
    this.pushSystemMessage(`${avatar} **${name}** joined the team`);
    return info;
  }

  private attachSession(agentId: string, session: HostSessionHandle): (e: StreamEvent) => void {
    const handler = this.createEventHandler(agentId);
    session.on("event", handler);
    session.on("commands", (cmds: CommandInfo[]) => {
      this.cb?.onCommandsChanged?.(this.id, cmds);
    });
    session.on("rateLimit", (info: { rateLimitType?: string; resetsAt?: number }) => {
      this.cb?.onRateLimit?.(this.id, agentId, info);
    });
    session.on("steered", (inputId: string) => this.steered(agentId, inputId));
    session.on("unread", (ids: string[]) => this.unread(ids));
    session.on("quota", (limits: RateLimitSnapshot) => this.cb?.onCodexQuota?.(limits));
    session.on("backgroundTasks", () => {
      const entry = this.agents.get(agentId);
      if (entry) this.cb?.onAgentUpdated?.(this.id, this.agentInfo(entry), true);
      this.syncTaskWatchdog(agentId);
    });
    session.on("wake", () => {
      const entry = this.agents.get(agentId);
      if (entry) this.cb?.onAgentUpdated?.(this.id, this.agentInfo(entry), true);
      this.syncTaskWatchdog(agentId);
    });
    session.on("wakeDue", () => this.dequeueNext(agentId));
    session.on("runState", (state: RunState) => {
      const entry = this.agents.get(agentId);
      if (entry) entry.runState = state;
      if (entry?.input) {
        if (state === "working") delete entry.input.stopped;
        if (state === "waiting" || state === "sleeping") entry.input.waiting = true;
        else delete entry.input.waiting;
      }
      this.cb?.onAgentState?.(this.id, agentId, state);
      // The pending wake-up (and its time) comes and goes with the state.
      if (entry) this.cb?.onAgentUpdated?.(this.id, this.agentInfo(entry), true);
      if (entry && state !== "working" && !entry.session.isRunning) {
        this.finishTaskCheck(entry);
      }
      this.syncTaskWatchdog(agentId);
      // A turn a session's abort ended has no terminal event; this is the
      // one signal that the queue may move.
      if (state === "idle") setTimeout(() => this.dequeueNext(agentId), 0);
    });
    session.on("activity", (activity: string | null) => {
      const entry = this.agents.get(agentId);
      if (entry) entry.activity = activity;
      this.cb?.onAgentActivity?.(this.id, agentId, activity);
    });
    session.on("context", (context: ContextUsage) => {
      const entry = this.agents.get(agentId);
      if (!entry) return;
      const msg = entry.currentMsg;
      if (!msg && entry.session.isRunning) {
        entry.turnContext = context;
      }
      const prev = entry.lastContext;
      const agentChanged =
        !prev || prev.tokens !== context.tokens || prev.window !== context.window;
      const msgChanged =
        msg != null &&
        (msg.context?.tokens !== context.tokens || msg.context?.window !== context.window);
      if (!agentChanged && !msgChanged) return;
      entry.lastContext = context;
      if (msg) {
        msg.context = context;
        this.changed.add(msg.id);
      }
      this.cb?.onAgentContext?.(this.id, agentId, context, msg?.id);
    });
    session.on("unhandled", (msg: unknown) => {
      this.cb?.onUnhandled?.(this.id, agentId, msg);
    });
    return handler;
  }

  // Returns the ids of the agent's queued messages, which are dropped with
  // it; null if there is no such agent.
  removeAgent(agentId: string): string[] | null {
    const entry = this.agents.get(agentId);
    if (!entry) return null;

    this.releaseSession(agentId, entry);
    this.finalizeAbort(entry, false);
    this.agents.delete(agentId);

    if (entry.info.isDefault && this.agents.size > 0) {
      const first = this.agents.values().next().value!;
      first.info.isDefault = true;
    }
    // What another session sent waits for the agent that takes over; the
    // sender was told it was queued and expects an answer.
    const heir = this.resolveAgent();
    const queued = this.messages.filter((m) => m.status === "queued" && m.queuedFor === agentId);
    for (const m of queued) {
      if (!heir || !m.from) continue;
      m.queuedFor = heir.info.id;
      delete m.steering;
      this.changed.add(m.id);
    }
    const dropped = queued.filter((m) => m.queuedFor === agentId).map((m) => m.id);
    this.messages = this.messages.filter((m) => !dropped.includes(m.id));
    if (heir && dropped.length < queued.length) {
      setTimeout(() => this.dequeueNext(heir.info.id), 0);
    }

    this.pushSystemMessage(`${entry.info.avatar} **${entry.info.name}** left the team`);
    return dropped;
  }

  // Stopped first, detached after: stopping closes the agent's open cards
  // through its own events.
  private releaseSession(agentId: string, entry: AgentEntry): void {
    this.clearTaskWatchdog(entry, true);
    const host = this.hostRegistry.get(this.hostId);
    if (host) host.destroySession(agentId);
    else entry.session.abort();
    entry.session.removeAllListeners();
  }

  // The workspace is being deleted: stop every session and let the host
  // forget it, without starting anything still queued.
  dispose(): void {
    this.disposed = true;
    for (const [agentId, entry] of this.agents) this.releaseSession(agentId, entry);
    this.agents.clear();
  }

  setDefaultAgent(agentId: string): boolean {
    const entry = this.agents.get(agentId);
    if (!entry) return false;

    for (const a of this.agents.values()) {
      a.info.isDefault = a.info.id === agentId;
    }
    return true;
  }

  resolveAgent(target?: string): AgentEntry | null {
    if (target) {
      for (const entry of this.agents.values()) {
        if (entry.info.id === target || entry.info.name === target) {
          return entry;
        }
      }
      return null;
    }
    for (const entry of this.agents.values()) {
      if (entry.info.isDefault) return entry;
    }
    const first = this.agents.values().next();
    return first.done ? null : first.value;
  }

  // A slash command handled here answers locally (string), rewrites the
  // prompt that goes to the agent ({ forward }), or is not ours (null).
  private async tryHandleCommand(text: string, agent: AgentEntry): Promise<CommandOutcome> {
    if (text === "/usage" || text === "/cost") {
      const data = await agent.session.getUsageInfo?.();
      if (!data) return "No active session — send a message first to start a session.";
      return formatUsageInfo(data);
    }
    if (text === "/context") {
      const data = await agent.session.getContextUsage?.();
      if (!data) return "No active session — send a message first to start a session.";
      return formatContextUsage(data);
    }
    if (text === "/effort" || text.startsWith("/effort ")) {
      return this.handleEffortCommand(text.slice("/effort".length).trim(), agent);
    }
    if (text === "/model" || text.startsWith("/model ")) {
      return this.handleModelCommand(text.slice("/model".length).trim(), agent);
    }
    if (text === "/fast" || text.startsWith("/fast ")) {
      return this.handleFastCommand(text.slice("/fast".length).trim(), agent);
    }
    // agy keeps goals itself: its /goal goes through as typed.
    const agy = backendForModel(agent.info.model) === "agy";
    if (!agy && (text === "/goal" || text.startsWith("/goal "))) {
      return this.handleGoalCommand(text.slice("/goal".length).trim(), agent);
    }
    return null;
  }

  private handleFastCommand(arg: string, agent: AgentEntry): string {
    const model = agent.info.model;
    const name = agent.info.name;
    if (!supportsFastMode(model) || !agent.session.setFastMode) {
      return `**${name}** (${model}) does not support fast mode.`;
    }
    const current = Boolean(agent.session.getState().config.fast);
    const want = arg === "" ? !current : arg.toLowerCase();
    if (want !== true && want !== false && want !== "on" && want !== "off") {
      return `Usage: \`/fast [on|off]\` — fast mode for **${name}** is currently **${current ? "on" : "off"}**.`;
    }
    const on = want === true || want === "on";
    if (on === current) {
      return `Fast mode for **${name}** is already **${on ? "on" : "off"}**.`;
    }
    agent.session.setFastMode(on);
    this.cb?.onAgentUpdated?.(this.id, this.agentInfo(agent));
    const cost = on ? " Faster responses at higher usage." : "";
    return `Fast mode for **${name}** turned **${on ? "on" : "off"}**.${cost} ${this.appliesWhen(agent)}`;
  }

  // Codex goals: the objective lives in the codex thread (create_goal /
  // update_goal tools), so setting or clearing one is a prompt to the agent;
  // the server only remembers the text for display.
  private handleGoalCommand(arg: string, agent: AgentEntry): CommandOutcome {
    const name = agent.info.name;
    if (backendForModel(agent.info.model) !== "codex" || !agent.session.setGoal) {
      return `**${name}** (${agent.info.model}) does not support goals; they are a Codex feature.`;
    }
    const current = agent.session.getState().config.goal ?? null;
    if (arg === "" || arg.toLowerCase() === "show") {
      return current
        ? `**${name}** is pursuing the goal:\n\n> ${current.replace(/\n/g, "\n> ")}\n\nUse \`/goal <objective>\` to replace it or \`/goal clear\` to end it.`
        : `**${name}** has no active goal. Use \`/goal <objective>\` to set one.`;
    }
    if (arg.toLowerCase() === "clear") {
      if (!current) return `**${name}** has no active goal.`;
      agent.session.setGoal(null);
      this.cb?.onAgentUpdated?.(this.id, this.agentInfo(agent));
      return {
        forward:
          "The user ended the current goal. Mark it complete with the update_goal tool " +
          "(if this thread has no goal, just say so), summarise where things stand, and stop.",
      };
    }
    agent.session.setGoal(arg);
    this.cb?.onAgentUpdated?.(this.id, this.agentInfo(agent));
    return {
      forward:
        "Start a goal for this thread with the create_goal tool using the objective below, " +
        "then begin working toward it. If the create_goal tool is not available, say so and " +
        "treat the objective as your standing task for this session instead.\n\n" +
        `Objective:\n${arg}`,
    };
  }

  // A session is a transcript, not tied to a model: the next turn resumes it
  // on the new one. Only within a backend (a Codex thread is not a Claude
  // session, nor a Cursor agent), and only where the session can change it.
  private handleModelCommand(arg: string, agent: AgentEntry): string {
    const { name, model: current } = agent.info;
    const backend = backendForModel(current);
    const choices = MODEL_OPTIONS.filter((m) => m.backend === backend);
    const label = (id: string) => MODEL_OPTIONS.find((m) => m.id === id)?.label ?? id;
    if (!arg) {
      return [
        `**${name}** runs on **${label(current)}** (\`${current}\`).`,
        `Available: ${choices.map((m) => (m.id === current ? `**${m.id}**` : `\`${m.id}\``)).join(" · ")}`,
        "",
        "Use `/model <id>` to switch; the conversation carries over.",
      ].join("\n");
    }
    const next = arg;
    if (next === current) return `**${name}** already runs on **${label(current)}**.`;
    if (backendForModel(next) !== backend) {
      const [kind, of] = {
        claude: ["Claude session", "Claude"],
        codex: ["Codex thread", "Codex"],
        cursor: ["Cursor agent", "Cursor"],
        agy: ["agy conversation", "agy"],
      }[backend];
      return `**${name}** cannot move to \`${next}\`: a ${kind} continues only on a ${of} model.`;
    }
    if (!agent.session.setModel) {
      return `**${name}** cannot switch models; add an agent on \`${next}\` instead.`;
    }
    // The effort carries over where the new model declares it, else it starts
    // as a fresh agent on that model would; fast mode where it has one.
    const declared = effortLevelsForModel(next);
    const effort = agent.session.getState().config.effort;
    const keep =
      effort && declared.includes(effort) ? effort : (defaultEffortForModel(next) ?? undefined);
    const fast = Boolean(agent.session.getState().config.fast) && supportsFastMode(next);
    agent.session.setModel(next, keep, fast);
    agent.session.setProviderEnv?.(this.cb?.sessionEnv?.(next, agent.info.account));
    agent.info.model = next;
    this.cb?.onAgentUpdated?.(this.id, this.agentInfo(agent));
    const known = MODEL_OPTIONS.some((m) => m.id === next);
    return [
      `**${name}** moves from ${label(current)} to **${label(next)}**; the conversation carries over. ${this.appliesWhen(agent)}`,
      ...(known
        ? []
        : [
            "",
            `\`${next}\` is not in the model list: if the CLI does not know it, the next turn fails.`,
          ]),
    ].join("\n");
  }

  private handleEffortCommand(arg: string, agent: AgentEntry): string {
    const model = agent.info.model;
    const levels = effortLevelsForModel(model);
    if (levels.length === 0) {
      return `**${agent.info.name}** (${model}) does not support effort levels.`;
    }

    const current = agent.session.getState().config.effort;
    const levelList = levels.map((l) => (l === current ? `**${l}**` : `\`${l}\``)).join(" · ");

    if (!arg) {
      return [
        `**${agent.info.name}** (${model})`,
        `Effort: ${current ?? "*(default)*"}`,
        `Available: ${levelList}`,
        "",
        "Use `/effort <level>` to change it.",
      ].join("\n");
    }

    const level = arg.toLowerCase();
    if (!levels.includes(level)) {
      return `Invalid effort level \`${arg}\` for ${model}. Available: ${levelList}`;
    }
    if (level === current) {
      return `Effort for **${agent.info.name}** is already **${level}**.`;
    }
    if (!agent.session.setEffort) {
      return `**${agent.info.name}** does not support changing the effort level.`;
    }

    agent.session.setEffort(level);
    this.cb?.onAgentUpdated?.(this.id, this.agentInfo(agent));
    return `Effort for **${agent.info.name}** set to **${level}**${current ? ` (was ${current})` : ""}. ${this.appliesWhen(agent)}`;
  }

  private appliesWhen(agent: AgentEntry): string {
    const state = this.agentState(agent);
    return agent.session.optionsPending && (state === "waiting" || state === "sleeping")
      ? `Applies once **${agent.info.name}** has no background work or pending wake-up.`
      : "Applies from the next message.";
  }

  async sendMessage(
    content: string,
    target?: string,
    images?: Array<{ name: string; url: string; path: string }>,
    quote?: { messageId: string; agentId: string | null; content: string },
  ): Promise<void> {
    let resolvedTarget = target;
    let cleanContent = content;
    const mentionMatch = content.match(/(?:^|\s)@(\S+)/);
    if (mentionMatch) {
      if (!resolvedTarget) resolvedTarget = mentionMatch[1];
      cleanContent = content.replace(/(?:^|\s)@\S+\s*/, " ").trim();
    }

    const agent = this.resolveAgent(resolvedTarget);
    if (!agent)
      throw new Error(resolvedTarget ? `Agent not found: ${resolvedTarget}` : "No default agent");

    let cmdResult = await this.tryHandleCommand(cleanContent.trim(), agent);
    if (cmdResult !== null && typeof cmdResult !== "string") {
      cleanContent = cmdResult.forward;
      cmdResult = null;
    }
    if (cmdResult !== null) {
      const userMsg: Message = {
        id: genId("msg"),
        kind: "user",
        agentId: null,
        content,
        timestamp: Date.now(),
        status: "done",
      };
      this.pushMessage(userMsg);

      const agentMsg = this.makeAgentMsg(agent.info.id);
      agentMsg.content = cmdResult;
      agentMsg.status = "done";
      this.pushMessage(agentMsg);
      this.finished(agentMsg.id, "done", cmdResult);
      return;
    }

    const msgImages = images?.map(({ name, url }) => ({ name, url }));

    let forwardRef: ForwardRef | undefined;
    if (quote) {
      const author = this.authorOf(
        this.messages.find((m) => m.id === quote.messageId) ?? { agentId: quote.agentId },
      );
      const preview = quote.content.slice(0, 120) + (quote.content.length > 120 ? "..." : "");
      forwardRef = {
        messageId: quote.messageId,
        fromAgent: author.name,
        fromAvatar: author.avatar,
        preview,
      };
    }

    let prompt = cleanContent;
    if (quote) {
      const quotedFrom = forwardRef?.fromAgent ?? "Unknown";
      prompt = `[Quoted from ${quotedFrom}]:\n${quote.content}\n\n${prompt}`;
    }
    if (images?.length) {
      const refs = images.map((img) => img.path).join("\n");
      prompt = `[User attached image(s). Use the Read tool to view:\n${refs}]\n\n${prompt || "Please look at the attached image(s)."}`;
    }

    // A busy agent queues the message instead of rejecting it; the queue
    // drains in order whenever the agent becomes idle. A pending rate-limit
    // retry goes first: the user writing is the cue to try now. A carry-on
    // would only hold their message up: it goes in its place.
    if (!agent.lastPrompt || agent.retryTaskIds) this.dropRetry(agent);
    const retried = agent.retryPending && !agent.session.isRunning && this.retryLast(agent.info.id);
    const busy = retried || agent.session.isRunning;
    const steering = busy && !retried && this.steerable(agent);
    const userMsg: Message = {
      id: genId("msg"),
      kind: "user",
      agentId: null,
      content,
      timestamp: Date.now(),
      status: busy ? "queued" : "done",
      images: msgImages?.length ? msgImages : undefined,
      forwardRef,
      ...(busy && { queuedFor: agent.info.id, queuedPrompt: prompt }),
      ...(steering && { steering: true }),
    };
    this.pushMessage(userMsg);
    if (steering) await this.steer(agent, userMsg);
    if (busy) {
      this.syncTaskWatchdog(agent.info.id);
      return;
    }

    await this.dispatchPrompt(agent, prompt, userMsg);
  }

  // Whether a message for the agent now goes into its running turn: the
  // backend takes one mid-turn (Codex), and neither messages waiting ahead
  // nor a rate limit hold the queue. Decided before the message is shown,
  // so clients know it from the start (no cancelling it).
  private steerable(agent: AgentEntry): boolean {
    return (
      !!agent.session.steer &&
      agent.session.isRunning &&
      agent.session.canSteer !== false &&
      !this.held(agent) &&
      !this.messages.some(
        (m) => m.status === "queued" && m.queuedFor === agent.info.id && !m.steering,
      )
    );
  }

  // A message handed to the running turn stays queued until the model reads
  // it (steered); not taken, it waits like any other.
  private async steer(agent: AgentEntry, msg: Message): Promise<void> {
    const taken = await agent.session.steer!(msg.queuedPrompt ?? msg.content, msg.id).catch(
      () => false,
    );
    // Given back meanwhile (unread) when the turn ended under the request.
    if (taken || !msg.steering) return;
    delete msg.steering;
    this.dequeueNext(agent.info.id);
  }

  // The model read a steered message: what follows answers it, as a reply
  // of its own under it.
  private steered(agentId: string, inputId: string): void {
    const entry = this.agents.get(agentId);
    const msg = this.messages.find((m) => m.id === inputId);
    if (!entry || !msg) return;
    delete msg.steering;
    delete msg.queuedFor;
    delete msg.queuedPrompt;
    msg.status = "done";
    this.finished(msg.id, "done", msg.content);
    const current = entry.currentMsg;
    if (current && !current.content.trim() && !current.events?.length) {
      // Read with the prompt, before any output: the empty reply goes.
      this.messages = this.messages.filter((m) => m !== current);
      if (entry.input) entry.input.replies = entry.input.replies.filter((id) => id !== current.id);
      this.cb?.onMessageRemoved?.(this.id, current.id);
    } else if (current) {
      this.settle(current);
    }
    // The model has seen every prompt so far: a usage limit from here on
    // is retried by carrying on, not by sending one of them again.
    if (!entry.retryPending) {
      entry.lastPrompt = undefined;
      entry.retryTaskIds = undefined;
    }
    entry.input = { id: msg.id, replies: [] };
    if (msg.from) entry.delivered = entry.input;
    entry.currentMsg = this.makeAgentMsg(agentId);
    entry.input.replies.push(entry.currentMsg.id);
    this.pushMessage(entry.currentMsg);
  }

  // Steered messages a turn ended without reading: the queue's again, and
  // it runs them next; the lead's, once the session no longer reports to
  // it, are dropped.
  private unread(ids: string[]): void {
    const back = this.messages.filter((m) => m.steering && ids.includes(m.id));
    for (const m of back) {
      delete m.steering;
      if (this.projectLink?.unreported && (m.from?.role === "lead" || m.from?.role === "panel")) {
        this.messages.splice(this.messages.indexOf(m), 1);
        this.cb?.onMessageRemoved?.(this.id, m.id);
      }
    }
  }

  // Who wrote a message, for quotes and forwards.
  private authorOf(msg: Pick<Message, "agentId" | "from">): { name: string; avatar: string } {
    const agent = msg.agentId ? this.agents.get(msg.agentId) : undefined;
    if (agent) return { name: agent.info.name, avatar: agent.info.avatar };
    if (msg.from) return { name: originLabel(msg.from), avatar: "◆" };
    return { name: "User", avatar: "👤" };
  }

  // A message from another session, to the default agent: the panel shows
  // `text` with its sender, the model reads `prompt`. It waits in the queue
  // behind a running turn, earlier queued messages or a rate-limit pause,
  // unless it can be steered into the running turn.
  deliver(text: string, from: MessageOrigin, prompt: string): "sent" | "queued" | "steered" {
    const agent = this.resolveAgent();
    if (!agent) throw new Error(`"${this.name}" has no agent to take the message`);
    const paused = this.held(agent);
    const waiting = this.messages.some(
      (m) => m.status === "queued" && m.queuedFor === agent.info.id && !m.steering,
    );
    const queued = agent.session.isRunning || paused || waiting;
    const steering = queued && this.steerable(agent);
    const msg: Message = {
      id: genId("msg"),
      kind: "user",
      agentId: null,
      content: text,
      timestamp: Date.now(),
      status: queued ? "queued" : "done",
      from,
      ...(queued && { queuedFor: agent.info.id, queuedPrompt: prompt }),
      ...(steering && { steering: true }),
    };
    this.pushMessage(msg);
    if (!queued) {
      void this.dispatchPrompt(agent, prompt, msg);
      return "sent";
    }
    this.syncTaskWatchdog(agent.info.id);
    if (!steering) return "queued";
    void this.steer(agent, msg);
    return "steered";
  }

  // `banner` opens the reply of a turn no message of the user's started.
  private async dispatchPrompt(
    agent: AgentEntry,
    prompt: string,
    input?: Message,
    banner?: StreamEvent,
    retryTaskIds?: Set<string>,
  ): Promise<void> {
    this.clearTaskWatchdog(agent);
    agent.lastPrompt = prompt;
    agent.retryTaskIds = retryTaskIds;
    if (input) {
      agent.input = { id: input.id, replies: [] };
      if (input.from) agent.delivered = agent.input;
    }
    this.cb?.onAgentBusy?.(this.id, agent.info.id);

    if (agent.currentMsg) this.settle(agent.currentMsg);
    agent.currentMsg = this.makeAgentMsg(agent.info.id);
    agent.input?.replies.push(agent.currentMsg.id);
    this.pushMessage(agent.currentMsg);
    if (banner) agent.handler(banner);

    try {
      await agent.session.send(prompt);
    } catch (err) {
      console.error("[dispatchPrompt]", err);
      agent.handler({
        kind: "error",
        content: `[send failed] ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  // A turn ended. A retry that fell due while it ran goes now, through the
  // process already up: the start slots space new ones (the server's timer).
  private afterTurn(agentId: string): void {
    const entry = this.agents.get(agentId);
    if (entry) this.finishTaskCheck(entry);
    if (entry?.retryPending && Date.now() >= (entry.pausedUntil ?? 0) && this.retryLast(agentId)) {
      return;
    }
    this.dequeueNext(agentId);
  }

  // Runs whenever an agent becomes idle: promote the oldest queued message
  // for that agent and dispatch its stored prompt.
  dequeueNext(agentId: string): void {
    const entry = this.agents.get(agentId);
    if (this.disposed || !entry || entry.session.isRunning) return;
    if (this.held(entry)) {
      this.syncTaskWatchdog(agentId);
      return;
    }
    const msg = this.messages.find(
      (m) => m.status === "queued" && m.queuedFor === agentId && !m.steering,
    );
    if (!msg) {
      // After the queue, as the CLI orders its own wake-ups.
      const wake = entry.session.wakeDue ? entry.session.takeWake?.() : null;
      if (wake) {
        void this.dispatchPrompt(entry, wake.prompt, undefined, {
          kind: "notice",
          level: "wakeup",
          content:
            wake.banner ??
            "Scheduled wake-up fired — sent by the panel: the CLI process that held it is gone.",
        });
        return;
      }
      this.syncTaskWatchdog(agentId);
      return;
    }
    const prompt = msg.queuedPrompt ?? msg.content;
    msg.status = "done";
    delete msg.queuedPrompt;
    delete msg.queuedFor;
    this.finished(msg.id, "done", msg.content);
    void this.dispatchPrompt(entry, prompt, msg);
  }

  private taskCheckIntervalsMs(): number[] {
    const cfg = this.cb?.taskCheckIntervalsMs;
    if (typeof cfg === "function") return cfg();
    return cfg ?? DEFAULT_TASK_CHECK_INTERVALS_MS;
  }

  refreshTaskWatchdogs(): void {
    for (const agentId of this.agents.keys()) this.syncTaskWatchdog(agentId);
  }

  private clearTaskWatchdog(entry: AgentEntry, reset = false): void {
    if (entry.taskCheckTimer) {
      clearTimeout(entry.taskCheckTimer);
      entry.taskCheckTimer = undefined;
    }
    if (reset) {
      entry.taskChecks?.clear();
      entry.checkingTaskIds = undefined;
      if (entry.retryTaskIds) {
        this.dropRetry(entry);
        entry.retryTaskIds = undefined;
      }
    }
  }

  private finishTaskCheck(entry: AgentEntry): void {
    if (!entry.checkingTaskIds) return;
    const now = Date.now();
    for (const id of entry.checkingTaskIds) {
      const state = entry.taskChecks?.get(id);
      if (state) state.lastCheckAt = now;
    }
    entry.checkingTaskIds = undefined;
  }

  private checkableBackgroundTasks(
    session: HostSessionHandle,
    includeOutput = false,
  ): Array<{ task: BackgroundTask; info: BackgroundTaskCheck | null }> {
    const out: Array<{ task: BackgroundTask; info: BackgroundTaskCheck | null }> = [];
    for (const task of session.backgroundTaskList ?? []) {
      const info = session.backgroundTaskCheck?.(task.id, includeOutput) ?? null;
      const checkable = info
        ? info.checkable
        : task.type === "local_bash" || task.type === "local_monitor" || task.type === "monitor";
      if (checkable) out.push({ task, info });
    }
    return out;
  }

  private hasQueuedMessage(agentId: string): boolean {
    return this.messages.some(
      (m) => m.status === "queued" && m.queuedFor === agentId && !m.steering,
    );
  }

  private syncTaskWatchdog(agentId: string): void {
    const entry = this.agents.get(agentId);
    if (!entry) return;
    this.clearTaskWatchdog(entry);
    const intervals = this.taskCheckIntervalsMs();
    if (this.disposed || intervals.length === 0) return;

    const checkable = this.checkableBackgroundTasks(entry.session, false);
    const liveIds = new Set(checkable.map((c) => c.task.id));
    if (entry.taskChecks) {
      for (const id of [...entry.taskChecks.keys()]) {
        if (!liveIds.has(id)) entry.taskChecks.delete(id);
      }
    }
    if (checkable.length === 0) return;

    const now = Date.now();
    entry.taskChecks ??= new Map();
    for (const { task } of checkable) {
      if (!entry.taskChecks.has(task.id)) {
        entry.taskChecks.set(task.id, {
          checks: 0,
          firstSeenAt: now,
          lastCheckAt: now,
        });
      }
    }

    if (
      entry.session.isRunning ||
      entry.currentMsg?.status === "streaming" ||
      this.held(entry) ||
      entry.session.wakeDue ||
      this.hasQueuedMessage(agentId)
    ) {
      return;
    }

    let dueAt = Infinity;
    for (const { task } of checkable) {
      const state = entry.taskChecks.get(task.id)!;
      if (state.checks < intervals.length) {
        const nextAt = state.lastCheckAt + intervals[state.checks];
        if (nextAt < dueAt) dueAt = nextAt;
      }
    }
    if (!Number.isFinite(dueAt)) return;

    const graceMs = Math.min(30_000, intervals[0]);
    let delay = dueAt <= now ? graceMs : dueAt - now;
    const wakeWindow = Math.min(60_000, intervals[0]);
    const wake = entry.session.wake;
    if (wake && wake.at >= now && wake.at <= now + delay + wakeWindow) {
      delay = Math.max(delay, wake.at - now + wakeWindow);
    }

    entry.taskCheckTimer = setTimeout(
      () => {
        entry.taskCheckTimer = undefined;
        this.runTaskWatchdog(agentId);
      },
      Math.min(delay, MAX_TIMEOUT_MS),
    );
    entry.taskCheckTimer.unref?.();
  }

  private dispatchTaskHealthCheck(
    entry: AgentEntry,
    tasks: Array<{ task: BackgroundTask; info: BackgroundTaskCheck | null }>,
    incrementChecks: boolean,
  ): boolean {
    const intervals = this.taskCheckIntervalsMs();
    if (intervals.length === 0 || tasks.length === 0) return false;
    const now = Date.now();
    entry.taskChecks ??= new Map();
    const checkingIds = new Set<string>();
    const items: TaskHealthItem[] = [];
    for (const { task } of tasks) {
      let state = entry.taskChecks.get(task.id);
      if (!state) {
        state = { checks: 0, firstSeenAt: now, lastCheckAt: now };
        entry.taskChecks.set(task.id, state);
      }
      if (incrementChecks) state.checks += 1;
      state.lastCheckAt = now;
      checkingIds.add(task.id);
      const info = entry.session.backgroundTaskCheck?.(task.id, true) ?? null;
      const startedAt = task.since > 0 ? task.since : state.firstSeenAt;
      items.push({
        task,
        info,
        checkNum: Math.max(1, state.checks),
        maxChecks: intervals.length,
        elapsedMs: Math.max(0, now - startedAt),
      });
    }
    entry.checkingTaskIds = checkingIds;

    const { banner, prompt } = formatTaskHealthCheck(items, now);
    void this.dispatchPrompt(
      entry,
      prompt,
      undefined,
      {
        kind: "notice",
        level: "wakeup",
        content: banner,
      },
      new Set(checkingIds),
    );
    return true;
  }

  private runTaskWatchdog(agentId: string): void {
    const entry = this.agents.get(agentId);
    const intervals = this.taskCheckIntervalsMs();
    if (this.disposed || !entry || intervals.length === 0) return;
    if (
      entry.session.isRunning ||
      entry.currentMsg?.status === "streaming" ||
      this.held(entry) ||
      entry.session.wakeDue ||
      this.hasQueuedMessage(agentId)
    ) {
      this.syncTaskWatchdog(agentId);
      return;
    }

    const now = Date.now();
    const checkable = this.checkableBackgroundTasks(entry.session, false);
    const liveIds = new Set(checkable.map((c) => c.task.id));
    if (entry.taskChecks) {
      for (const id of [...entry.taskChecks.keys()]) {
        if (!liveIds.has(id)) entry.taskChecks.delete(id);
      }
    }
    if (checkable.length === 0 || !entry.taskChecks) return;

    const batchWindow = Math.min(5_000, Math.max(50, Math.floor(intervals[0] / 4)));
    const due = checkable.filter(({ task }) => {
      const state = entry.taskChecks!.get(task.id);
      return (
        state != null &&
        state.checks < intervals.length &&
        state.lastCheckAt + intervals[state.checks] <= now + batchWindow
      );
    });
    if (due.length === 0) {
      this.syncTaskWatchdog(agentId);
      return;
    }

    this.dispatchTaskHealthCheck(entry, due, true);
  }

  // Hold an agent's queue until `until`; with `retry`, a rate-limit backoff
  // that only retryLast ends.
  pauseAgent(agentId: string, until: number, retry = false): void {
    const entry = this.agents.get(agentId);
    if (!entry) return;
    entry.pausedUntil = until;
    entry.retryPending = retry;
    this.syncTaskWatchdog(agentId);
  }

  // A spacing pause is over: lift it and move the queue. Its timer can fire
  // a millisecond before Date.now() reaches the end of the pause.
  endPause(agentId: string): void {
    const entry = this.agents.get(agentId);
    if (!entry || entry.retryPending) return;
    entry.pausedUntil = undefined;
    this.dequeueNext(agentId);
  }

  private held(entry: AgentEntry): boolean {
    return !!entry.retryPending || (!!entry.pausedUntil && Date.now() < entry.pausedUntil);
  }

  private dropRetry(entry: AgentEntry): void {
    if (!entry.retryPending) return;
    entry.retryPending = false;
    entry.pausedUntil = undefined;
    if (entry.retryTaskIds) {
      entry.retryTaskIds = undefined;
      entry.lastPrompt = undefined;
    }
  }

  // Rate-limit recovery, if a retry is still pending (a stop or an archive
  // drops it): re-dispatch the last prompt, or tell the agent to carry on
  // when the turn cut was one the CLI started. A turn running now keeps it
  // pending; it goes when that turn ends.
  retryLast(agentId: string): boolean {
    const entry = this.agents.get(agentId);
    if (!entry?.retryPending || entry.session.isRunning) return false;
    entry.pausedUntil = undefined;
    entry.retryPending = false;
    if (entry.retryTaskIds) {
      const ids = entry.retryTaskIds;
      entry.retryTaskIds = undefined;
      entry.lastPrompt = undefined;
      const live = this.checkableBackgroundTasks(entry.session, false).filter(({ task }) =>
        ids.has(task.id),
      );
      if (live.length === 0 || this.hasQueuedMessage(agentId) || entry.session.wakeDue) {
        return false;
      }
      return this.dispatchTaskHealthCheck(entry, live, false);
    }
    if (entry.lastPrompt) {
      void this.dispatchPrompt(entry, entry.lastPrompt);
      return true;
    }
    // A message waiting for the agent resumes it as well as a carry-on.
    if (this.messages.some((m) => m.status === "queued" && m.queuedFor === agentId)) return false;
    this.pushSystemMessage(
      `↻ **${entry.info.name}** was told to carry on where the usage limit cut it off.`,
    );
    void this.dispatchPrompt(
      entry,
      "[From the panel] A usage limit cut your turn off. Carry on where you left off.",
    );
    // Cut off again, it is told to carry on again, not as a prompt of ours.
    entry.lastPrompt = undefined;
    return true;
  }

  postSystemMessage(content: string): void {
    this.pushSystemMessage(content);
  }

  // Remove a still-queued message. Returns false if it no longer exists or
  // already started running.
  // A steered one is the running turn's already: only a stop that ends the
  // turn with it (`evenSteered`) takes it back.
  cancelQueued(messageId: string, evenSteered = false): boolean {
    const idx = this.messages.findIndex(
      (m) => m.id === messageId && m.status === "queued" && (evenSteered || !m.steering),
    );
    if (idx < 0) return false;
    const targetAgent = this.messages[idx].queuedFor;
    this.messages.splice(idx, 1);
    if (targetAgent) this.syncTaskWatchdog(targetAgent);
    return true;
  }

  async forwardMessage(messageId: string, targetAgentId: string): Promise<void> {
    const original = this.messages.find((m) => m.id === messageId);
    if (!original || !original.content) throw new Error("Message not found");

    const author = this.authorOf(original);

    const agent = this.resolveAgent(targetAgentId);
    if (!agent) throw new Error("Target agent not found");

    const preview = original.content.slice(0, 120) + (original.content.length > 120 ? "..." : "");
    const forwardRef: ForwardRef = {
      messageId,
      fromAgent: author.name,
      fromAvatar: author.avatar,
      preview,
    };

    const prompt = `[Forwarded message from ${author.name}]:\n\n${original.content}`;
    if (!agent.lastPrompt || agent.retryTaskIds) this.dropRetry(agent);
    const retried = agent.retryPending && !agent.session.isRunning && this.retryLast(agent.info.id);
    const busy = retried || agent.session.isRunning;
    const userMsg: Message = {
      id: genId("msg"),
      kind: "user",
      agentId: null,
      content: "",
      timestamp: Date.now(),
      status: busy ? "queued" : "done",
      forwardRef,
      ...(busy && { queuedFor: agent.info.id, queuedPrompt: prompt }),
    };
    this.pushMessage(userMsg);
    if (busy) return;

    await this.dispatchPrompt(agent, prompt, userMsg);
  }

  cancelSubagent(agentId: string, taskId: string): void {
    const entry = this.agents.get(agentId);
    if (!entry) throw new Error(`Agent not found: ${agentId}`);
    if (!entry.session.stopTask) throw new Error("This backend does not support stopping tasks");
    entry.session.stopTask(taskId).catch((err) => {
      console.error("[cancelSubagent]", err);
    });
  }

  abortAgent(agentId: string): void {
    const entry = this.agents.get(agentId);
    if (!entry) return;
    const busy = this.hasWork(entry);
    entry.session.abort();
    this.finalizeAbort(entry, busy);
  }

  abortAll(by: "user" | "restart" = "user"): void {
    // A restart is shutting this instance down: nothing queued may start after.
    if (by === "restart") this.disposed = true;
    for (const entry of this.agents.values()) {
      const busy = this.hasWork(entry);
      entry.session.abort(by);
      this.finalizeAbort(entry, busy, by);
    }
  }

  // A turn, background task or wake-up that a stop would cut short.
  private hasWork(entry: AgentEntry): boolean {
    return entry.currentMsg?.status === "streaming" || this.agentState(entry) !== "idle";
  }

  // Stop the running turns and nothing else: background tasks and pending
  // wake-ups go on. A Stop the backend cannot take as an interrupt stops by
  // abort: a second one while the first is unanswered (the SDK's request has
  // no timeout), or one while the process is still starting.
  async interruptAgent(agentId: string): Promise<void> {
    const entry = this.agents.get(agentId);
    if (!entry) return;
    this.dropRetry(entry);
    const session = entry.session;
    if (!session.interrupt || session.interruptPending) {
      this.abortAgent(agentId);
      return;
    }
    this.settleStale(entry);
    if (session.isRunning && !(await session.interrupt())) this.abortAgent(agentId);
  }

  async interruptAll(): Promise<void> {
    await Promise.all([...this.agents.keys()].map((id) => this.interruptAgent(id)));
  }

  // Drops an agent's pending wake-up; null once dropped, else why not.
  cancelWake(agentId: string): string | null {
    const entry = this.agents.get(agentId);
    if (!entry?.session.cancelWake) return "No wake-up to cancel";
    const refused = entry.session.cancelWake();
    if (refused) return refused;
    if (entry.input) entry.input.stopped = "user";
    this.cb?.onAgentUpdated?.(this.id, this.agentInfo(entry), true);
    return null;
  }

  private finalizeAbort(entry: AgentEntry, busy: boolean, by: "user" | "restart" = "user"): void {
    if (by === "restart") this.clearTaskWatchdog(entry, true);
    else this.finishTaskCheck(entry);
    if (busy && entry.input) entry.input.stopped = by;
    if (by === "user") this.dropRetry(entry);
    if (entry.currentMsg && entry.currentMsg.status === "streaming") {
      entry.currentMsg.content = withInterrupted(entry.currentMsg.content);
      entry.currentMsg.status = "done";
      this.finished(
        entry.currentMsg.id,
        "done",
        entry.currentMsg.content,
        entry.currentMsg.events,
        entry.currentMsg.context ? { context: entry.currentMsg.context } : undefined,
      );
    }
    entry.currentMsg = null;
    entry.turnContext = undefined;
    this.settleStale(entry);
    this.cb?.onAgentIdle?.(this.id, entry.info.id);
    if (by !== "restart") setTimeout(() => this.dequeueNext(entry.info.id), 0);
  }

  clearContext(agentId: string): boolean {
    const entry = this.agents.get(agentId);
    if (!entry) return false;
    if (entry.session.isRunning) return false;
    this.clearTaskWatchdog(entry, true);
    if (this.hasWork(entry) && entry.input) entry.input.stopped = "user";
    this.dropRetry(entry);
    entry.session.abort();
    entry.session.sessionId = null;
    const hadContext = this.lastContext(entry) !== null;
    entry.lastContext = null;
    entry.turnContext = undefined;
    if (hadContext) this.cb?.onAgentUpdated?.(this.id, this.agentInfo(entry), true);
    entry.session.usage = {
      input_tokens: 0,
      output_tokens: 0,
      cache_read_tokens: 0,
      cache_creation_tokens: 0,
      turns: 0,
      duration_ms: 0,
    };
    this.settleStale(entry);
    this.pushSystemMessage(`${entry.info.avatar} **${entry.info.name}** context cleared`);
    return true;
  }

  private agentState(a: AgentEntry): RunState {
    return a.runState ?? a.session.runState ?? (a.session.isRunning ? "working" : "idle");
  }

  agentInfo(a: AgentEntry): AgentRuntimeInfo {
    return {
      ...a.info,
      busy: a.session.isRunning,
      state: this.agentState(a),
      activity: a.activity ?? null,
      effort: a.session.getState().config.effort ?? null,
      effortLevels: effortLevelsForModel(a.info.model),
      fast: Boolean(a.session.getState().config.fast),
      goal: a.session.getState().config.goal ?? null,
      backgroundTasks: a.session.backgroundTaskList ?? [],
      context: this.lastContext(a),
      wake: a.session.wake ?? null,
    };
  }

  // From the newest reply that recorded one; an unloaded history (archived)
  // leaves it unknown.
  private lastContext(a: AgentEntry): ContextUsage | null {
    if (a.lastContext !== undefined) return a.lastContext;
    if (!this.messagesLoaded) return null;
    let found: ContextUsage | null = null;
    for (let i = this.messages.length - 1; i >= 0 && !found; i--) {
      const m = this.messages[i];
      if (m.agentId === a.info.id && m.context) found = m.context;
    }
    a.lastContext = found;
    return found;
  }

  getInfo(includeMessages = true): WorkspaceInfo {
    return {
      id: this.id,
      name: this.name,
      project: this.project,
      hostId: this.hostId,
      cwd: this.cwd,
      git: this.git,
      pr: this.pr,
      agents: [...this.agents.values()].map((a) => this.agentInfo(a)),
      messages: includeMessages ? this.messages : [],
      createdAt: this.createdAt,
      lastMessageAt: this.lastActivityAt,
      archivedAt: this.archivedAt,
      ...(this.projectLink && { projectLink: this.projectLink }),
      unread: this.unseen,
    };
  }

  getMessages(): Message[] {
    return this.messages;
  }

  getState(): WorkspaceState {
    return {
      id: this.id,
      name: this.name,
      project: this.project,
      hostId: this.hostId,
      cwd: this.cwd,
      agents: [...this.agents.values()].map((a) => {
        const session = a.session.getState();
        // Account tokens and provider keys: recomputed from config.toml on
        // restore, never written to the state files.
        return {
          ...a.info,
          session: { ...session, config: { ...session.config, providerEnv: undefined } },
          ...(a.delivered && {
            delivered: { ...a.delivered, ...(a.input !== a.delivered && { since: true }) },
          }),
          ...(a.retryPending &&
            !a.retryTaskIds && { pausedUntil: a.pausedUntil, lastPrompt: a.lastPrompt }),
        };
      }),
      ...(this.messagesLoaded && { messages: this.messages }),
      createdAt: this.createdAt,
      lastActivityAt: this.lastActivityAt,
      archivedAt: this.archivedAt,
      ...(this.projectLink && { projectLink: this.projectLink }),
      ...(this.unseen && { unread: this.unseen }),
    };
  }

  static fromState(
    state: WorkspaceState,
    hostRegistry: HostRegistry,
    cb?: WorkspaceCallbacks,
  ): Workspace {
    const hostId = state.hostId || "local";
    const ws = new Workspace(
      state.id,
      state.name,
      state.project,
      hostId,
      state.cwd,
      hostRegistry,
      cb,
    );
    ws.createdAt = state.createdAt;
    ws.archivedAt = state.archivedAt ?? null;
    ws.projectLink = state.projectLink;
    ws.unseen = state.unread ?? 0;
    // No messages: the history could not be read, and a save must not
    // write an empty one over it.
    ws.messagesLoaded = state.messages !== undefined;
    const cut = new Set<string>();
    ws.messages = (state.messages ?? []).map((m) => {
      const msg = {
        ...m,
        kind: m.kind ?? (m.agentId === null ? "user" : "agent"),
        status: m.status === "streaming" ? ("done" as MessageStatus) : m.status,
      };
      // The turn it was steered into went with the process.
      delete msg.steering;
      // Cut off by a server restart or crash mid-turn.
      if (m.status === "streaming") {
        msg.content = m.content ? `${m.content}\n\n*\\[interrupted\\]*` : "*\\[interrupted\\]*";
        ws.changed.add(m.id);
        cut.add(m.id);
      }
      if (msg.events) normalizeEvents(msg.events);
      return msg;
    });
    // Queued for an agent that no longer exists: nothing will ever run it.
    const agentIds = new Set(state.agents.map((a) => a.id));
    ws.messages = ws.messages.filter(
      (m) => m.status !== "queued" || !m.queuedFor || agentIds.has(m.queuedFor),
    );
    const lastMsg = ws.messages[ws.messages.length - 1];
    ws.lastActivityAt = Math.max(
      state.lastActivityAt ?? 0,
      lastMsg?.timestamp ?? 0,
      state.createdAt,
    );

    const host = hostRegistry.get(hostId) ?? hostRegistry.getDefault()!;
    for (const agentState of state.agents) {
      const session = host.restoreSession(agentState.id, agentState.session);
      const handler = ws.attachSession(agentState.id, session);
      ws.agents.set(agentState.id, {
        info: {
          id: agentState.id,
          name: agentState.name,
          model: agentState.model,
          avatar: agentState.avatar,
          color: agentState.color,
          isDefault: agentState.isDefault,
          account: agentState.account,
        },
        session,
        handler,
        currentMsg: null,
        pausedUntil: agentState.pausedUntil,
        lastPrompt: agentState.lastPrompt,
        retryPending: agentState.pausedUntil !== undefined,
      });
      if (agentState.delivered) {
        const { since, waiting, ...delivered } = agentState.delivered;
        if (waiting || cut.has(delivered.replies[delivered.replies.length - 1])) {
          delivered.stopped = "restart";
        }
        const entry = ws.agents.get(agentState.id)!;
        entry.delivered = delivered;
        if (!since) entry.input = delivered;
      }
    }

    return ws;
  }
}

// The model answered in the reply: text, thinking or a tool call, not just
// the notices and retry banners of a turn the API refused.
function answered(msg: Message): boolean {
  const output = ["thinking", "tool_use", "subagent_start"];
  return !!msg.content.trim() || !!msg.events?.some((e) => output.includes(e.kind));
}

function lastThinking(events: StreamEvent[]): StreamEvent | undefined {
  for (let i = events.length - 1; i >= 0; i--) if (events[i].kind === "thinking") return events[i];
  return undefined;
}

function genId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function formatUsageInfo(data: Record<string, unknown>): string {
  const lines: string[] = ["## Session Usage"];

  const session = data.session as Record<string, unknown> | undefined;
  if (session) {
    const cost = session.total_cost_usd as number | undefined;
    if (cost != null) lines.push(`**Session cost:** $${cost.toFixed(4)}`);
    const dur = session.total_duration_ms as number | undefined;
    if (dur != null) lines.push(`**Duration:** ${Math.round(dur / 1000)}s`);
    const added = session.total_lines_added as number | undefined;
    const removed = session.total_lines_removed as number | undefined;
    if (added != null || removed != null)
      lines.push(`**Lines:** +${added ?? 0} / -${removed ?? 0}`);
  }

  const sub = data.subscription_type as string | undefined;
  if (sub) lines.push(`**Plan:** ${sub}`);

  const rl = data.rate_limits as Record<string, unknown> | undefined;
  if (rl) {
    lines.push("", "### Rate Limits");
    for (const key of ["five_hour", "seven_day"] as const) {
      const w = rl[key] as Record<string, unknown> | undefined;
      if (!w) continue;
      const util = w.utilization as number;
      const resets = w.resets_at as string | undefined;
      const label = key === "five_hour" ? "5-hour" : "7-day";
      const bar = renderBar(util);
      const resetStr = resets ? ` (resets ${new Date(resets).toLocaleTimeString()})` : "";
      lines.push(`**${label}:** ${bar} ${util.toFixed(1)}%${resetStr}`);
    }
  }

  return lines.join("\n");
}

function formatContextUsage(data: Record<string, unknown>): string {
  const total = data.totalTokens as number | undefined;
  const max = data.maxTokens as number | undefined;
  const pct = data.percentage as number | undefined;
  const model = data.model as string | undefined;
  const categories = data.categories as Array<Record<string, unknown>> | undefined;

  const lines: string[] = ["## Context Usage"];
  if (model) lines.push(`**Model:** ${model}`);
  if (total != null && max != null) {
    const bar = renderBar(pct ?? (total / max) * 100);
    lines.push(
      `**Tokens:** ${(total / 1000).toFixed(1)}k / ${(max / 1000).toFixed(1)}k ${bar} ${(pct ?? 0).toFixed(1)}%`,
    );
  }

  if (categories?.length) {
    lines.push("", "| Category | Tokens | % |", "|---|---:|---:|");
    for (const c of categories) {
      const name = c.name as string;
      const tokens = c.tokens as number;
      const share = max ? ((tokens / max) * 100).toFixed(1) : "—";
      lines.push(`| ${name} | ${(tokens / 1000).toFixed(1)}k | ${share}% |`);
    }
  }

  const api = data.apiUsage as Record<string, number> | undefined;
  if (api) {
    lines.push("", "### API Usage (this session)");
    lines.push(`- **Input:** ${(api.input_tokens / 1000).toFixed(1)}k`);
    lines.push(`- **Output:** ${(api.output_tokens / 1000).toFixed(1)}k`);
    if (api.cache_read_input_tokens)
      lines.push(`- **Cache read:** ${(api.cache_read_input_tokens / 1000).toFixed(1)}k`);
    if (api.cache_creation_input_tokens)
      lines.push(`- **Cache write:** ${(api.cache_creation_input_tokens / 1000).toFixed(1)}k`);
  }

  return lines.join("\n");
}

function renderBar(pct: number): string {
  const filled = Math.max(0, Math.min(20, Math.round(pct / 5)));
  return "█".repeat(filled) + "░".repeat(20 - filled);
}

// A turn the user stopped keeps what it said, marked.
function withInterrupted(content: string): string {
  return content ? `${content}\n\n*\\[interrupted\\]*` : "*\\[interrupted\\]*";
}

const DEFAULT_TASK_CHECK_INTERVALS_MS = taskCheckIntervals(DEFAULT_TASK_CHECK_MINUTES);
const MAX_TIMEOUT_MS = 2_147_483_647;

interface TaskHealthItem {
  task: BackgroundTask;
  info: BackgroundTaskCheck | null;
  checkNum: number;
  maxChecks: number;
  elapsedMs: number;
}

function formatElapsed(ms: number): string {
  const totalS = Math.max(0, Math.round(ms / 1000));
  if (totalS < 60) return `${totalS}s`;
  const totalM = Math.floor(totalS / 60);
  const s = totalS % 60;
  if (totalM < 60) return s ? `${totalM}m ${s}s` : `${totalM}m`;
  const h = Math.floor(totalM / 60);
  const m = totalM % 60;
  return m ? `${h}h ${m}m` : `${h}h`;
}

function oneLine(text: string, max = 64): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function silenceLabel(info: BackgroundTaskCheck | null, now: number): string | null {
  if (!info?.log) return null;
  if (info.lastOutputAt == null) return "no output yet";
  const quietMs = Math.max(0, now - info.lastOutputAt);
  if (quietMs < 30_000) return `last output ${formatElapsed(quietMs)} ago`;
  return `no new output for ${formatElapsed(quietMs)}`;
}

function formatTaskHealthCheck(
  items: TaskHealthItem[],
  now: number,
): { banner: string; prompt: string } {
  let banner: string;
  if (items.length === 1) {
    const item = items[0];
    const label = oneLine(item.task.description || item.info?.command || item.task.id, 60);
    const silence = silenceLabel(item.info, now);
    const detail =
      silence && !silence.startsWith("last output")
        ? `${formatElapsed(item.elapsedMs)}, ${silence}`
        : formatElapsed(item.elapsedMs);
    banner = `Health check: \`${label}\` still running (${detail})`;
  } else {
    banner = `Health check: ${items.length} background tasks still running`;
  }

  const sections: string[] = [
    "[agent-team panel] Periodic health check for long-running background task(s):",
  ];
  let anyFinal = false;
  for (const item of items) {
    if (item.checkNum >= item.maxChecks) anyFinal = true;
    const desc = item.task.description || item.info?.command || item.task.id;
    const kind = item.task.type || "background";
    const lines = [
      `- Task \`${item.task.id}\` (${kind}, running for ${formatElapsed(item.elapsedMs)}, check ${item.checkNum}/${item.maxChecks}): ${oneLine(desc, 200)}`,
    ];
    if (item.info?.command && item.info.command.trim() !== desc.trim()) {
      lines.push(`  Command: ${oneLine(item.info.command, 500)}`);
    }
    if (item.info?.log) {
      const silence = silenceLabel(item.info, now);
      lines.push(`  Log: ${item.info.log}${silence ? ` (${silence})` : ""}`);
      if (item.info.outputTail) {
        lines.push("  Recent output:");
        lines.push(fenced(item.info.outputTail, ""));
      } else {
        lines.push("  Recent output: (no output yet)");
      }
    }
    sections.push(lines.join("\n"));
  }

  const instructions = [
    "Verify whether each task is still making genuine progress or is stuck (for example, a wrong wait/match condition, a dead target process, a waiting prompt, or an infinite loop).",
    "If recent output is not shown above, inspect it first (`TaskOutput`, `task_output`, or `manage_task`).",
    "If a task is stuck or waiting on a broken condition, stop it (`TaskStop`, `task_stop`, or `manage_task`) and fix the issue. If it is genuinely healthy and still running, briefly note its status and end your turn to keep waiting.",
  ];
  if (anyFinal) {
    instructions.push(
      "Note: this is the final automatic health check for the task(s) at the check limit; stop them now if stuck, or leave them running if they are intentionally long-running.",
    );
  }
  sections.push(instructions.join(" "));
  return { banner, prompt: sections.join("\n\n") };
}
