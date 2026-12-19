import { useState, useEffect, useRef, useCallback } from "react";
import {
  MOCK_WORKSPACES,
  MOCK_PROJECTS,
  MOCK_PROJECT_WORKSPACES,
  MOCK_SYSTEM_STATUS,
  MOCK_PRESETS,
  MOCK_MODELS,
} from "../dev/mockData";
import {
  applyStreamBatch,
  downgradedMessageIds,
  mergeDetailEvents,
  mergeLatestPage,
  PendingEvent,
  withoutLiveThinking,
} from "./stream";

// Liveness probing. Mobile browsers freeze the page when the screen turns off
// or the app goes to the background and the socket often dies underneath it
// without a close event, so the UI would sit on "working" forever. Probe on
// every return to the foreground and on a slow timer while visible; a probe
// with no answer means the socket is dead and gets replaced.
export const PROBE_TIMEOUT_MS = 5_000;
export const HEARTBEAT_MS = 30_000;
const RECONNECT_DELAY_MS = 2_000;
// Hidden tabs get no animation frames; stream events still need applying.
export const HIDDEN_FLUSH_MS = 1_000;

export interface ToolInput {
  tool: string;
  file_path?: string;
  old_string?: string;
  new_string?: string;
}

export interface SubAgentInfo {
  taskId: string;
  description: string;
  prompt?: string;
  agentType?: string;
  // SDK task type; absent on older records (all agents).
  taskType?: string;
  status?: "running" | "completed" | "failed" | "stopped";
  lastTool?: string;
  usage?: { totalTokens: number; toolUses: number; durationMs: number };
  // From the task's start to its end: every kind of task.
  durationMs?: number;
  summary?: string;
  eventCount?: number;
  events?: StreamEvent[];
  // Client-only, on a card whose transcript was never loaded: nested tasks
  // whose progress entry it gained live (the next one replaces it).
  liveProgress?: string[];
  hasPrompt?: boolean;
  summaryLength?: number;
}

export type NoticeLevel = "info" | "notice" | "warning" | "error" | "schedule" | "wakeup" | "skill";

export type RunState = "idle" | "working" | "waiting" | "sleeping";

export interface GitInfo {
  branch: string | null;
  dirty: number;
  ahead: number;
  behind: number;
}

export interface PrInfo {
  number: number;
  url: string;
  title: string;
  state: "open" | "merged" | "closed";
  draft: boolean;
  checks: "success" | "failure" | "pending" | null;
}

export interface ContextUsage {
  tokens: number;
  window: number;
}

// Thinking over a whole turn (Claude only).
export interface ThinkingStats {
  tokens: number;
  durationMs: number;
}

export interface StreamEvent {
  kind: string;
  content: string;
  toolName?: string;
  level?: NoticeLevel;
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
  // A finished thinking block: how long it took and, once its API call
  // ends, how many tokens it spent. A tool call: from call to result.
  durationMs?: number;
  // A tool call's start, when its backend gives it: a running one counts up.
  startedAt?: number;
  tokens?: number;
  subagent?: SubAgentInfo;
  // Present on summary pages instead of the bodies.
  contentLength?: number;
  bodyLength?: number;
  resultLength?: number;
}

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

export type ProjectRole = "lead" | "worker";

export interface ProjectLink {
  projectId: string;
  role: ProjectRole;
  isolated?: boolean;
  unreported?: boolean;
}

export interface MessageOrigin {
  workspaceId: string;
  name: string;
  role: "lead" | "worker" | "peer" | "panel";
  projectId?: string;
}

// A project's objectives (server: project/objectives.ts).
export type ObjectiveStatus = "active" | "later" | "done" | "dropped";
export type Priority = "high" | "normal" | "low";
export type TaskState = "todo" | "doing" | "review" | "done" | "dropped";

export interface ObjectiveTask {
  id: string;
  text: string;
  state: TaskState;
  session?: string;
}

export interface ObjectiveDecision {
  id: string;
  question: string;
  outcome?: string;
}

export interface Objective {
  id: string;
  area: string;
  title: string;
  goal: string;
  status: ObjectiveStatus;
  priority: Priority;
  reason?: string;
  // Where it stands, and when and at which commit that was written.
  context?: string;
  contextWritten?: number;
  contextCommit?: string;
  dependsOn: string[];
  tasks: ObjectiveTask[];
  decisions: ObjectiveDecision[];
  sessions: string[];
  // Links to design docs.
  notes?: string;
  updatedAt: number;
  // In the archive, out of the board's main view.
  archived?: boolean;
}

// A file the server could not read.
export interface BrokenObjective {
  id: string;
  error: string;
  archived?: boolean;
}

// A project's issues, one module per file (server: project/issues.ts).
export type IssueState = "open" | "decision" | "accepted";
export type Evidence = "R" | "V" | "H" | "S" | "C";

export interface Issue {
  id: string;
  state: IssueState;
  evidence?: Evidence;
  tags: string[];
  // When its text was written, and at which commit.
  text: string;
  written?: number;
  commit?: string;
  objectives: string[];
}

export interface IssueGroup {
  id: string;
  title: string;
  notes?: string;
  objectives: string[];
  issues: Issue[];
}

export interface IssueModule {
  id: string;
  title: string;
  notes?: string;
  objectives: string[];
  issues: Issue[];
  groups: IssueGroup[];
  updatedAt: number;
}

// A module file the server could not read.
export interface BrokenIssueModule {
  id: string;
  error: string;
}

export type IssueModules = Array<IssueModule | BrokenIssueModule>;

export interface Project {
  id: string;
  name: string;
  root: string;
  leadWorkspaceId: string | null;
  createdAt: number;
  // Filed away: listed apart in the sidebar.
  archivedAt?: number | null;
  objectives: Array<Objective | BrokenObjective>;
}

export interface Message {
  id: string;
  kind: "user" | "agent" | "system";
  agentId: string | null;
  content: string;
  timestamp: number;
  status: "streaming" | "done" | "error" | "queued";
  events?: StreamEvent[];
  turnId?: string;
  images?: MessageImage[];
  forwardRef?: ForwardRef;
  queuedFor?: string;
  // Handed to the agent's running turn (Codex steer): no taking it back.
  steering?: boolean;
  // Sent by another session, not the user: the project's lead, one of its
  // sessions, or another project's lead (peer, named by its project).
  from?: MessageOrigin;
  effort?: string;
  fast?: boolean;
  // The model the turn ran on; an agent's model can change mid-session.
  model?: string;
  context?: ContextUsage;
  thinking?: ThinkingStats;
  // History pages arrive as summaries; full events load on first expand.
  detail?: "summary";
  // A thinking block streaming in right now, and when it started (client
  // clock). Client-only: the finished block arrives as a "thinking" event.
  liveThinking?: string;
  liveThinkingSince?: number;
}

export interface AgentInfo {
  id: string;
  name: string;
  model: string;
  avatar: string;
  color: string;
  isDefault: boolean;
  busy?: boolean;
  state?: RunState;
  // Transient label of what the agent is doing (compacting, a long tool...).
  activity?: string | null;
  // Current reasoning effort level, when the model supports one.
  effort?: string | null;
  // The levels /effort takes for its model.
  effortLevels?: string[];
  // Fast mode on (/fast) and the Codex goal being pursued (/goal).
  fast?: boolean;
  goal?: string | null;
  // Background work the agent is waiting on (background Bash, subagents,
  // Monitor); the CLI reports back on its own when it finishes.
  backgroundTasks?: BackgroundTask[];
  account?: string;
  // Context occupancy at the end of its last turn, when known.
  context?: ContextUsage | null;
  // The scheduled wake-up it sleeps until.
  wake?: { at: number; reason: string } | null;
}

export interface BackgroundTask {
  id: string;
  type: string;
  description: string;
  since: number;
}

export interface HostInfo {
  id: string;
  label: string;
  type: "local" | "remote";
  connected: boolean;
}

export interface HostConfig {
  label: string;
  type: "local" | "remote";
}

// Set before the page reloads itself for a new build: nobody asked for that
// load, so it is no sign that someone is at the screen.
export const AUTO_RELOAD = "agentTeamAutoReload";

export interface Workspace {
  id: string;
  name: string;
  project: string;
  hostId: string;
  cwd: string;
  git?: GitInfo | null;
  pr?: PrInfo | null;
  agents: AgentInfo[];
  messages: Message[];
  createdAt: number;
  lastMessageAt?: number;
  archivedAt?: number | null;
  projectLink?: ProjectLink;
  // A worker stopped on the user's reply (its task asked them something).
  awaitsUser?: boolean;
  // Messages since any client last showed the session (the server counts).
  unread?: number;
  // Client only: bumped each time a client marks the session seen.
  seenTick?: number;
  hasMore?: boolean;
  messagesLoaded?: boolean;
  // An older page has been requested and not yet arrived.
  loadingOlder?: boolean;
}

export interface QuotaWindow {
  utilization: number;
  resetsAt: number;
}

export interface QuotaEntry {
  label: string;
  // Absent: a Claude login (a server from before it was sent).
  source?: "claude" | "codex" | "agy";
  fiveHour: QuotaWindow | null;
  sevenDay: QuotaWindow | null;
  fetchedAt: number;
}

export interface SystemStatus {
  osName: string;
  osArch: string;
  cpuModel: string;
  cpuCores: number;
  cpuUsage: number;
  memTotal: number;
  memUsed: number;
  uptime: number;
  hostname: string;
  quota: QuotaEntry[];
}

export interface AgentPreset {
  name: string;
  avatar: string;
  color: string;
}

export interface ModelOption {
  id: string;
  label: string;
  backend: "claude" | "codex" | "cursor" | "agy";
  // The effort levels it takes (none: it takes none), and the one it runs at
  // when none is chosen (`effort` the panel sets, else the backend's own).
  effortLevels?: string[];
  effort?: string;
  defaultEffort?: string;
}

export interface CommandInfo {
  name: string;
  description: string;
  argumentHint: string;
  aliases?: string[];
}

export interface SearchHit {
  workspaceId: string;
  workspaceName: string;
  messageId: string;
  timestamp: number;
  snippet: string;
}

function resolveWsUrl(): string {
  const loc = window.location;
  if (loc.port === "5173" || loc.port === "9800") {
    return `ws://${loc.hostname}:9800`;
  }
  const proto = loc.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${loc.host}${loc.pathname}`;
}

export function useServer() {
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [projects, setProjects] = useState<Project[]>([]);
  // By project; a project with no issues has no entry.
  const [issues, setIssues] = useState<Record<string, IssueModules>>({});
  const [connected, setConnected] = useState(false);
  const [presets, setPresets] = useState<AgentPreset[]>([]);
  const [models, setModels] = useState<ModelOption[]>([]);
  const [commands, setCommands] = useState<CommandInfo[]>([]);
  const [accounts, setAccounts] = useState<string[]>([]);
  const [defaultAccount, setDefaultAccountState] = useState<string | null>(null);
  const [hosts, setHosts] = useState<HostInfo[]>([]);
  const [hostConfigs, setHostConfigs] = useState<Record<string, HostConfig>>({});
  const [systemStatus, setSystemStatus] = useState<SystemStatus | null>(null);
  const [archiveAfterDays, setArchiveAfterDays] = useState<number>(0);
  const [voiceEnabled, setVoiceEnabled] = useState<boolean>(false);
  const [lastError, setLastError] = useState<string | null>(null);
  const [searchResults, setSearchResults] = useState<{ query: string; hits: SearchHit[] }>({
    query: "",
    hits: [],
  });
  const [dirSuggestions, setDirSuggestions] = useState<{ prefix: string; dirs: string[] }>({
    prefix: "",
    dirs: [],
  });
  const wsRef = useRef<WebSocket | null>(null);
  const buildIdRef = useRef<string | null>(null);
  const reconnectRef = useRef<ReturnType<typeof setTimeout>>(undefined);
  // Pending liveness probe; cleared by any frame from the server.
  const probeRef = useRef<ReturnType<typeof setTimeout>>(undefined);
  // Sends waiting for the pending probe's verdict.
  const probeWaitersRef = useRef<Array<() => void>>([]);
  // Detail re-fetches owed after a resync ("ws/msg" keys). Collected inside
  // the state updater (which React runs lazily, at render) and sent from an
  // effect after the commit, once each even under StrictMode's double run.
  const detailRefetchRef = useRef<Set<string>>(new Set());

  const flushDetailRefetches = useCallback(() => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    for (const key of detailRefetchRef.current) {
      const [workspaceId, messageId] = key.split("/");
      ws.send(JSON.stringify({ type: "load_message_details", workspaceId, messageId }));
    }
    detailRefetchRef.current.clear();
  }, []);

  const settleProbe = useCallback(() => {
    clearTimeout(probeRef.current);
    probeRef.current = undefined;
    const waiters = probeWaitersRef.current;
    probeWaitersRef.current = [];
    for (const wake of waiters) wake();
  }, []);

  const pendingEventsRef = useRef<PendingEvent[]>([]);
  const scheduledFlushRef = useRef<{ hidden: boolean; cancel: () => void } | null>(null);

  // Applies every stream event received so far. Snapshot replies (a page,
  // details, a transcript, message_done) call it first: the server's copy
  // already contains those events, applying them after it would repeat them.
  const flushStreamEvents = useCallback(() => {
    scheduledFlushRef.current?.cancel();
    scheduledFlushRef.current = null;
    const batch = pendingEventsRef.current;
    if (batch.length === 0) return;
    pendingEventsRef.current = [];
    setWorkspaces((prev) => applyStreamBatch(prev, batch));
  }, []);

  const scheduleFlush = useCallback(() => {
    const hidden = document.visibilityState === "hidden";
    const scheduled = scheduledFlushRef.current;
    if (scheduled?.hidden === hidden) return;
    scheduled?.cancel();
    if (hidden) {
      const timer = setTimeout(flushStreamEvents, HIDDEN_FLUSH_MS);
      scheduledFlushRef.current = { hidden, cancel: () => clearTimeout(timer) };
    } else {
      const frame = requestAnimationFrame(flushStreamEvents);
      scheduledFlushRef.current = { hidden, cancel: () => cancelAnimationFrame(frame) };
    }
  }, [flushStreamEvents]);

  const handleServerMessage = useCallback(
    (msg: Record<string, unknown>) => {
      switch (msg.type) {
        case "init": {
          const buildId = msg.buildId as string | undefined;
          if (buildId && buildIdRef.current && buildIdRef.current !== buildId) {
            // The server was redeployed while we were connected; pick up the
            // new bundle instead of running stale code against it.
            try {
              sessionStorage.setItem(AUTO_RELOAD, "1");
            } catch {}
            window.location.reload();
            return;
          }
          if (buildId) buildIdRef.current = buildId;
          const incoming = msg.workspaces as Workspace[];
          setWorkspaces((prev) => {
            if (prev.length === 0) return incoming;
            const prevMap = new Map(prev.map((w) => [w.id, w]));
            return incoming.map((w) => {
              const existing = prevMap.get(w.id);
              const kept = existing?.seenTick ? { ...w, seenTick: existing.seenTick } : w;
              if (existing?.messagesLoaded) {
                return {
                  ...kept,
                  messages: existing.messages,
                  messagesLoaded: true,
                  hasMore: existing.hasMore,
                };
              }
              return kept;
            });
          });
          const config = msg.config as {
            presets: AgentPreset[];
            models: ModelOption[];
            commands: CommandInfo[];
            hosts: Record<string, HostConfig>;
          };
          setPresets(config.presets);
          setModels(config.models);
          const cfgExtra = config as unknown as {
            accounts?: string[];
            defaultAccount?: string | null;
            archiveAfterDays?: number;
            voiceEnabled?: boolean;
          };
          setAccounts(cfgExtra.accounts ?? []);
          setDefaultAccountState(cfgExtra.defaultAccount ?? null);
          setArchiveAfterDays(cfgExtra.archiveAfterDays ?? 0);
          setVoiceEnabled(Boolean(cfgExtra.voiceEnabled));
          if (config.commands) setCommands(config.commands);
          if (config.hosts) setHostConfigs(config.hosts);
          if (msg.hosts) setHosts(msg.hosts as HostInfo[]);
          setProjects((msg.projects as Project[] | undefined) ?? []);
          setIssues((msg.issues as Record<string, IssueModules> | undefined) ?? {});
          break;
        }

        case "workspace_updated": {
          const info = msg.workspace as Workspace;
          setWorkspaces((prev) =>
            prev.map((w) =>
              w.id === info.id
                ? {
                    ...info,
                    messages: w.messages,
                    messagesLoaded: w.messagesLoaded,
                    hasMore: w.hasMore,
                    loadingOlder: w.loadingOlder,
                    seenTick: w.seenTick,
                  }
                : w,
            ),
          );
          break;
        }

        case "workspace_seen": {
          const wsId = msg.workspaceId as string;
          setWorkspaces((prev) =>
            prev.map((w) =>
              w.id === wsId ? { ...w, unread: 0, seenTick: (w.seenTick ?? 0) + 1 } : w,
            ),
          );
          break;
        }

        case "project_deleted":
          setProjects((prev) => prev.filter((p) => p.id !== msg.projectId));
          setIssues((prev) =>
            Object.fromEntries(Object.entries(prev).filter(([id]) => id !== msg.projectId)),
          );
          break;

        case "project_issues":
          setIssues((prev) => ({
            ...prev,
            [msg.projectId as string]: msg.modules as IssueModules,
          }));
          break;

        case "project_updated": {
          const project = msg.project as Project;
          setProjects((prev) =>
            prev.some((p) => p.id === project.id)
              ? prev.map((p) => (p.id === project.id ? project : p))
              : [...prev, project],
          );
          break;
        }

        case "hosts_update":
          setHosts(msg.hosts as HostInfo[]);
          break;

        case "commands_update":
          setCommands(msg.commands as CommandInfo[]);
          break;

        case "workspace_messages": {
          const wsId = msg.workspaceId as string;
          const incoming = msg.messages as Message[];
          const hasMore = msg.hasMore as boolean;
          // Set on older-page replies; null/absent on a fetch of the newest page.
          const before = (msg.before as number | null | undefined) ?? null;
          flushStreamEvents();
          setWorkspaces((prev) =>
            prev.map((w) => {
              if (w.id !== wsId) return w;
              if (!w.messagesLoaded) {
                // An older page for a history that was dropped since (archived)
                // is not a first page.
                if (before != null) return w;
                return {
                  ...w,
                  messages: incoming,
                  hasMore,
                  messagesLoaded: true,
                  loadingOlder: false,
                };
              }
              if (before != null) {
                // Asked for before a resync replaced the list: prepending it
                // now would put it in the wrong place.
                if (before !== w.messages[0]?.timestamp) return w;
                const existingIds = new Set(w.messages.map((m) => m.id));
                const newMsgs = incoming.filter((m) => !existingIds.has(m.id));
                return {
                  ...w,
                  messages: [...newMsgs, ...w.messages],
                  hasMore,
                  loadingOlder: false,
                };
              }
              // Newest page again (reconnect resync): reconcile in place so
              // turns that finished while we were away stop showing as live.
              const messages = mergeLatestPage(w.messages, incoming);
              for (const id of downgradedMessageIds(w.messages, messages)) {
                detailRefetchRef.current.add(`${wsId}/${id}`);
              }
              const keptOlder = messages.length > incoming.length;
              return {
                ...w,
                messages,
                hasMore: keptOlder ? w.hasMore : hasMore,
                loadingOlder: false,
              };
            }),
          );
          break;
        }

        case "workspace_created":
          setWorkspaces((prev) => [...prev, msg.workspace as Workspace]);
          break;

        case "workspace_deleted":
          setWorkspaces((prev) => prev.filter((w) => w.id !== msg.workspaceId));
          break;

        case "agent_added": {
          const wsId = msg.workspaceId as string;
          const agent = msg.agent as AgentInfo;
          setWorkspaces((prev) =>
            prev.map((w) => (w.id === wsId ? { ...w, agents: [...w.agents, agent] } : w)),
          );
          break;
        }

        case "agent_updated": {
          const wsId = msg.workspaceId as string;
          const agent = msg.agent as AgentInfo;
          setWorkspaces((prev) =>
            prev.map((w) =>
              w.id === wsId
                ? {
                    ...w,
                    agents: w.agents.map((a) => (a.id === agent.id ? { ...a, ...agent } : a)),
                  }
                : w,
            ),
          );
          break;
        }

        case "agent_removed": {
          const wsId = msg.workspaceId as string;
          const agentId = msg.agentId as string;
          setWorkspaces((prev) =>
            prev.map((w) =>
              w.id === wsId ? { ...w, agents: w.agents.filter((a) => a.id !== agentId) } : w,
            ),
          );
          break;
        }

        case "new_message": {
          const wsId = msg.workspaceId as string;
          const message = msg.message as Message;
          setWorkspaces((prev) =>
            prev.map((w) =>
              w.id === wsId
                ? {
                    ...w,
                    messages: [...w.messages, message],
                    lastMessageAt: message.timestamp,
                    unread: (w.unread ?? 0) + 1,
                  }
                : w,
            ),
          );
          break;
        }

        case "stream_event": {
          if (!msg.event) break;
          pendingEventsRef.current.push({
            wsId: msg.workspaceId as string,
            messageId: msg.messageId as string,
            event: msg.event as StreamEvent,
          });
          scheduleFlush();
          break;
        }

        case "message_done": {
          const wsId = msg.workspaceId as string;
          const messageId = msg.messageId as string;
          const status = msg.status as Message["status"];
          const content = msg.content as string;
          const events = msg.events as StreamEvent[] | undefined;
          const context = msg.context as ContextUsage | undefined;
          const effort = msg.effort as string | undefined;
          const thinking = msg.thinking as ThinkingStats | undefined;
          // The completion payload strips subagent transcripts, so events
          // still waiting for a frame must land first or the live tail is lost.
          flushStreamEvents();
          setWorkspaces((prev) =>
            prev.map((w) => {
              if (w.id !== wsId) return w;
              return {
                ...w,
                messages: w.messages.map((m) => {
                  if (m.id !== messageId) return m;
                  const merged = events ? mergeDetailEvents(m.events, events) : undefined;
                  return {
                    ...withoutLiveThinking(m),
                    status,
                    content,
                    ...(merged ? { events: merged } : {}),
                    ...(context ? { context } : {}),
                    ...(effort ? { effort } : {}),
                    ...(thinking ? { thinking } : {}),
                  };
                }),
              };
            }),
          );
          break;
        }

        case "agent_busy": {
          const wsId = msg.workspaceId as string;
          const agentId = msg.agentId as string;
          setWorkspaces((prev) =>
            prev.map((w) =>
              w.id === wsId
                ? {
                    ...w,
                    agents: w.agents.map((a) => (a.id === agentId ? { ...a, busy: true } : a)),
                  }
                : w,
            ),
          );
          break;
        }

        case "agent_idle": {
          const wsId = msg.workspaceId as string;
          const agentId = msg.agentId as string;
          setWorkspaces((prev) =>
            prev.map((w) =>
              w.id === wsId
                ? {
                    ...w,
                    agents: w.agents.map((a) => (a.id === agentId ? { ...a, busy: false } : a)),
                  }
                : w,
            ),
          );
          break;
        }

        case "agent_activity": {
          const wsId = msg.workspaceId as string;
          const agentId = msg.agentId as string;
          const activity = (msg.activity as string | null) ?? null;
          setWorkspaces((prev) =>
            prev.map((w) =>
              w.id === wsId
                ? {
                    ...w,
                    agents: w.agents.map((a) => (a.id === agentId ? { ...a, activity } : a)),
                  }
                : w,
            ),
          );
          break;
        }

        case "agent_context": {
          const wsId = msg.workspaceId as string;
          const agentId = msg.agentId as string;
          const context = msg.context as ContextUsage;
          const messageId = msg.messageId as string | undefined;
          setWorkspaces((prev) =>
            prev.map((w) => {
              if (w.id !== wsId) return w;
              return {
                ...w,
                agents: w.agents.map((a) => (a.id === agentId ? { ...a, context } : a)),
                ...(messageId
                  ? {
                      messages: w.messages.map((m) => (m.id === messageId ? { ...m, context } : m)),
                    }
                  : {}),
              };
            }),
          );
          break;
        }

        case "workspace_archived": {
          const wsId = msg.workspaceId as string;
          const archivedAt = msg.archivedAt as number;
          // The server dropped the history; forget ours so reopening reloads.
          setWorkspaces((prev) =>
            prev.map((w) =>
              w.id === wsId
                ? { ...w, archivedAt, messages: [], messagesLoaded: false, hasMore: false }
                : w,
            ),
          );
          break;
        }

        case "workspace_unarchived": {
          const wsId = msg.workspaceId as string;
          setWorkspaces((prev) =>
            prev.map((w) => (w.id === wsId ? { ...w, archivedAt: null } : w)),
          );
          break;
        }

        case "message_details": {
          const wsId = msg.workspaceId as string;
          const messageId = msg.messageId as string;
          const events = msg.events as StreamEvent[];
          flushStreamEvents();
          setWorkspaces((prev) =>
            prev.map((w) => {
              if (w.id !== wsId) return w;
              return {
                ...w,
                messages: w.messages.map((m) =>
                  m.id === messageId
                    ? { ...m, events: mergeDetailEvents(m.events, events), detail: undefined }
                    : m,
                ),
              };
            }),
          );
          break;
        }

        case "subagent_events": {
          const wsId = msg.workspaceId as string;
          const messageId = msg.messageId as string;
          const taskId = msg.taskId as string;
          const saEvents = msg.events as StreamEvent[];
          flushStreamEvents();
          setWorkspaces((prev) =>
            prev.map((w) => {
              if (w.id !== wsId) return w;
              return {
                ...w,
                messages: w.messages.map((m) => {
                  if (m.id !== messageId || !m.events) return m;
                  return {
                    ...m,
                    events: m.events.map((e) => {
                      if (e.subagent?.taskId !== taskId) return e;
                      return {
                        ...e,
                        subagent: { ...e.subagent, events: saEvents, eventCount: saEvents.length },
                      };
                    }),
                  };
                }),
              };
            }),
          );
          break;
        }

        case "workspace_git_update": {
          const wsId = msg.workspaceId as string;
          const git = (msg.git as GitInfo | null) ?? null;
          const pr = (msg.pr as PrInfo | null) ?? null;
          setWorkspaces((prev) => prev.map((w) => (w.id === wsId ? { ...w, git, pr } : w)));
          break;
        }

        case "agent_state": {
          const wsId = msg.workspaceId as string;
          const agentId = msg.agentId as string;
          const state = msg.state as RunState;
          setWorkspaces((prev) =>
            prev.map((w) =>
              w.id === wsId
                ? { ...w, agents: w.agents.map((a) => (a.id === agentId ? { ...a, state } : a)) }
                : w,
            ),
          );
          break;
        }

        case "message_removed": {
          const wsId = msg.workspaceId as string;
          const messageId = msg.messageId as string;
          setWorkspaces((prev) =>
            prev.map((w) =>
              w.id === wsId ? { ...w, messages: w.messages.filter((m) => m.id !== messageId) } : w,
            ),
          );
          break;
        }

        case "config_update":
          setAccounts((msg.accounts as string[]) ?? []);
          setDefaultAccountState((msg.defaultAccount as string | null) ?? null);
          if (typeof msg.voiceEnabled === "boolean") setVoiceEnabled(msg.voiceEnabled);
          break;

        case "default_account":
          setDefaultAccountState((msg.account as string | null) ?? null);
          break;

        case "search_results":
          setSearchResults({ query: msg.query as string, hits: msg.hits as SearchHit[] });
          break;

        case "dirs":
          setDirSuggestions({ prefix: msg.prefix as string, dirs: msg.dirs as string[] });
          break;

        case "system_status":
          setSystemStatus({
            osName: msg.osName as string,
            osArch: msg.osArch as string,
            cpuModel: msg.cpuModel as string,
            cpuCores: msg.cpuCores as number,
            cpuUsage: msg.cpuUsage as number,
            memTotal: msg.memTotal as number,
            memUsed: msg.memUsed as number,
            uptime: msg.uptime as number,
            hostname: msg.hostname as string,
            quota: (msg.quota as QuotaEntry[]) ?? [],
          });
          break;

        case "pong":
          // Answer to a liveness probe; receipt alone clears the timer.
          break;

        case "error":
          console.error("[server]", msg.message);
          setLastError(String(msg.message));
          break;
      }
    },
    [flushStreamEvents, scheduleFlush],
  );

  useEffect(() => {
    if (detailRefetchRef.current.size > 0) flushDetailRefetches();
  }, [workspaces, flushDetailRefetches]);

  const connect = useCallback((): WebSocket => {
    const ws = new WebSocket(resolveWsUrl());
    wsRef.current = ws;

    ws.onopen = () => setConnected(true);
    ws.onclose = () => {
      // A socket we already gave up on (failed probe) must not schedule a
      // second reconnect on top of the replacement.
      if (wsRef.current !== ws) return;
      setConnected(false);
      wsRef.current = null;
      settleProbe();
      reconnectRef.current = setTimeout(connect, RECONNECT_DELAY_MS);
    };
    ws.onerror = () => ws.close();
    ws.onmessage = (e) => {
      settleProbe();
      handleServerMessage(JSON.parse(e.data as string) as Record<string, unknown>);
    };
    return ws;
  }, [handleServerMessage, settleProbe]);

  // Gives `ws` PROBE_TIMEOUT_MS to show it is alive: any frame, or for an
  // attempt still connecting, opening. Otherwise it is replaced by a new
  // attempt under the same deadline, since an attempt can hang in CONNECTING
  // for minutes after a network switch before the browser gives up.
  const watchSocket = useCallback(
    (ws: WebSocket, connecting: boolean) => {
      const watch = (sock: WebSocket, attempt: boolean) => {
        probeRef.current = setTimeout(() => {
          const dead = wsRef.current === sock && !(attempt && sock.readyState === WebSocket.OPEN);
          if (dead) {
            wsRef.current = null;
            sock.close();
            setConnected(false);
          }
          settleProbe();
          if (dead) watch(connect(), true);
        }, PROBE_TIMEOUT_MS);
      };
      watch(ws, connecting);
    },
    [connect, settleProbe],
  );

  // Check that the socket still carries traffic; reconnect right away if it
  // is gone rather than waiting for the browser to notice.
  const probe = useCallback(() => {
    const ws = wsRef.current;
    if (!ws) {
      // Between attempts: skip the rest of the back-off.
      clearTimeout(reconnectRef.current);
      watchSocket(connect(), true);
      return;
    }
    if (probeRef.current) return;
    const state: number = ws.readyState;
    const connecting = state === WebSocket.CONNECTING;
    if (!connecting && state !== WebSocket.OPEN) return;
    if (!connecting) ws.send(JSON.stringify({ type: "ping" }));
    watchSocket(ws, connecting);
  }, [connect, watchSocket]);

  const useMock = import.meta.env.DEV && new URLSearchParams(window.location.search).has("mock");
  const useReplay =
    import.meta.env.DEV && new URLSearchParams(window.location.search).has("replay");

  useEffect(() => {
    if (useMock) {
      setWorkspaces([...MOCK_WORKSPACES, ...MOCK_PROJECT_WORKSPACES]);
      setProjects(MOCK_PROJECTS);
      setPresets(MOCK_PRESETS);
      setModels(MOCK_MODELS);
      setSystemStatus(MOCK_SYSTEM_STATUS);
      setConnected(true);
      return;
    }
    if (useReplay) {
      setConnected(true);
      void import("../dev/replay").then(({ startReplay }) =>
        startReplay(handleServerMessage).catch((e) => console.error("[replay]", e)),
      );
      return;
    }
    connect();
    return () => {
      clearTimeout(reconnectRef.current);
      clearTimeout(probeRef.current);
      // Detached first, or its onclose would schedule a reconnect.
      const ws = wsRef.current;
      wsRef.current = null;
      ws?.close();
    };
  }, [connect, useMock, useReplay, handleServerMessage]);

  useEffect(() => {
    if (useMock || useReplay) return;
    const onVisible = () => {
      if (document.visibilityState === "visible") probe();
    };
    document.addEventListener("visibilitychange", onVisible);
    // Back/forward cache restores and network changes bypass visibilitychange.
    window.addEventListener("pageshow", onVisible);
    window.addEventListener("online", onVisible);
    const timer = setInterval(onVisible, HEARTBEAT_MS);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("pageshow", onVisible);
      window.removeEventListener("online", onVisible);
      clearInterval(timer);
    };
  }, [probe, useMock, useReplay]);

  const send = useCallback((data: unknown): boolean => {
    if (wsRef.current?.readyState !== WebSocket.OPEN) return false;
    wsRef.current.send(JSON.stringify(data));
    return true;
  }, []);

  return {
    workspaces,
    projects,
    issues,
    connected,
    presets,
    models,
    commands,
    hosts,
    hostConfigs,
    systemStatus,
    archiveAfterDays,
    voiceEnabled,
    lastError,
    clearError: useCallback(() => setLastError(null), []),
    loadMessages: useCallback(
      (wsId: string, before?: number, pageSize?: number) => {
        // Small screens get smaller first pages; scrolling back fetches more.
        const limit = pageSize ?? (before ? 50 : window.innerWidth < 768 ? 25 : 50);
        if (before) {
          setWorkspaces((prev) =>
            prev.map((w) => (w.id === wsId ? { ...w, loadingOlder: true } : w)),
          );
        }
        send({ type: "load_messages", workspaceId: wsId, before, limit });
      },
      [send],
    ),
    loadMessageDetails: useCallback(
      (wsId: string, messageId: string) =>
        send({ type: "load_message_details", workspaceId: wsId, messageId }),
      [send],
    ),
    loadSubagentEvents: useCallback(
      (wsId: string, messageId: string, taskId: string) =>
        send({ type: "load_subagent_events", workspaceId: wsId, messageId, taskId }),
      [send],
    ),
    cancelSubagent: useCallback(
      (wsId: string, agentId: string, taskId: string) => {
        if (wsId === "replay-demo") {
          // Demo workspace exists only client-side; emulate the stop locally.
          void import("../dev/replayFixture").then(({ cancelDemoSubagent }) =>
            cancelDemoSubagent(handleServerMessage, taskId),
          );
          return;
        }
        send({ type: "cancel_subagent", workspaceId: wsId, agentId, taskId });
      },
      [send, handleServerMessage],
    ),
    // Plays the synthetic rendering-review fixture through the same dispatch
    // path as live server frames. Returns the demo workspace id.
    startReplayDemo: useCallback(() => {
      void import("../dev/replayFixture").then(({ startDemoReplay }) =>
        startDemoReplay(handleServerMessage).catch((e) => console.error("[replay-demo]", e)),
      );
      return "replay-demo";
    }, [handleServerMessage]),
    createWorkspace: useCallback(
      (name: string, path: string, hostId?: string, projectName?: string) =>
        send({ type: "create_workspace", name, path, hostId, projectName }),
      [send],
    ),
    renameProject: useCallback(
      (projectId: string, name: string) => send({ type: "rename_project", projectId, name }),
      [send],
    ),
    deleteProject: useCallback(
      (projectId: string) => send({ type: "delete_project", projectId }),
      [send],
    ),
    cancelQueued: useCallback(
      (wsId: string, messageId: string) =>
        send({ type: "cancel_queued", workspaceId: wsId, messageId }),
      [send],
    ),
    searchServer: useCallback((query: string) => send({ type: "search", query }), [send]),
    searchResults,
    listDirs: useCallback((prefix: string) => send({ type: "list_dirs", prefix }), [send]),
    dirSuggestions,
    deleteWorkspace: useCallback(
      (id: string) => send({ type: "delete_workspace", workspaceId: id }),
      [send],
    ),
    addAgent: useCallback(
      (
        wsId: string,
        name: string,
        model: string,
        avatar: string,
        color: string,
        account?: string,
        effort?: string,
      ) =>
        send({ type: "add_agent", workspaceId: wsId, name, model, avatar, color, account, effort }),
      [send],
    ),
    accounts,
    defaultAccount,
    setDefaultAccount: useCallback(
      (account: string | null) => send({ type: "set_default_account", account }),
      [send],
    ),
    removeAgent: useCallback(
      (wsId: string, agentId: string) => send({ type: "remove_agent", workspaceId: wsId, agentId }),
      [send],
    ),
    // Resolves to whether the message went out; the caller keeps the draft
    // otherwise. A socket under probe may be dead (the phone just woke up),
    // so a send waits for the verdict rather than writing into it.
    sendMessage: useCallback(
      async (
        wsId: string,
        content: string,
        target?: string,
        images?: Array<{ name: string; url: string }>,
        quote?: { messageId: string; agentId: string | null; content: string },
      ): Promise<boolean> => {
        if (probeRef.current) await new Promise<void>((r) => probeWaitersRef.current.push(r));
        const sent = send({
          type: "send_message",
          workspaceId: wsId,
          content,
          target,
          images,
          quote,
        });
        if (!sent) setLastError("Not connected: the message was not sent");
        return sent;
      },
      [send],
    ),
    forwardMessage: useCallback(
      (wsId: string, messageId: string, targetAgentId: string) =>
        send({ type: "forward_message", workspaceId: wsId, messageId, targetAgentId }),
      [send],
    ),
    abort: useCallback(
      (wsId: string, agentId?: string) => send({ type: "abort", workspaceId: wsId, agentId }),
      [send],
    ),
    // Stop the running turn only; background tasks and wake-ups go on.
    interrupt: useCallback(
      (wsId: string, agentId?: string) => send({ type: "interrupt", workspaceId: wsId, agentId }),
      [send],
    ),
    markSeen: useCallback((wsId: string) => send({ type: "mark_seen", workspaceId: wsId }), [send]),
    cancelWakeup: useCallback(
      (wsId: string, agentId: string) =>
        send({ type: "cancel_wakeup", workspaceId: wsId, agentId }),
      [send],
    ),
    clearContext: useCallback(
      (wsId: string, agentId: string) =>
        send({ type: "clear_context", workspaceId: wsId, agentId }),
      [send],
    ),
    restartServer: useCallback(() => send({ type: "restart_server" }), [send]),
    archiveWorkspace: useCallback(
      (wsId: string) => send({ type: "archive_workspace", workspaceId: wsId }),
      [send],
    ),
    unarchiveWorkspace: useCallback(
      (wsId: string) => send({ type: "unarchive_workspace", workspaceId: wsId }),
      [send],
    ),
    setReporting: useCallback(
      (wsId: string, reports: boolean) =>
        send({ type: "set_reporting", workspaceId: wsId, reports }),
      [send],
    ),
    // One project's archived sessions, or (null) those in no project.
    purgeArchived: useCallback(
      (projectId: string | null) => send({ type: "purge_archived", projectId }),
      [send],
    ),
    archiveProject: useCallback(
      (projectId: string, archived: boolean) =>
        send({ type: "archive_project", projectId, archived }),
      [send],
    ),
  };
}
