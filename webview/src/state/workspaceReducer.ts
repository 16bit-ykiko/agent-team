import type {
  Workspace,
  Message,
  AgentInfo,
  StreamEvent,
  ContextUsage,
  ThinkingStats,
  RunState,
  GitInfo,
  PrInfo,
} from "./types";
import {
  applyStreamBatch,
  downgradedMessageIds,
  mergeLatestPage,
  mergeDetailEvents,
  withoutLiveThinking,
  type PendingEvent,
} from "./stream";

// A detail reply and a fresh downgrade of the same message can land in one React batch.
export type DetailRequests = Map<string, Map<string, symbol>>;

interface WorkspaceState {
  workspaces: Workspace[];
  refetch: DetailRequests;
}
type Action =
  | { type: "frame"; frame: Record<string, unknown> }
  | { type: "batch"; batch: PendingEvent[] }
  | { type: "loading"; wsId: string };

export function workspaceReducer(state: WorkspaceState, action: Action): WorkspaceState {
  const { workspaces, refetch } = state;
  switch (action.type) {
    case "batch":
      return { refetch, workspaces: applyStreamBatch(workspaces, action.batch) };
    case "loading":
      return {
        refetch,
        workspaces: workspaces.map((w) =>
          w.id === action.wsId ? { ...w, loadingOlder: true } : w,
        ),
      };
    case "frame":
      return reduceFrame(state, action.frame);
  }
}

function reduceFrame(state: WorkspaceState, msg: Record<string, unknown>): WorkspaceState {
  const { workspaces, refetch } = state;
  const wsId = msg.workspaceId as string;
  switch (msg.type) {
    case "init": {
      const incoming = msg.workspaces as Workspace[];
      const prevMap = new Map(workspaces.map((w) => [w.id, w]));
      return {
        refetch: new Map(
          incoming.flatMap((w) => {
            const ids = refetch.get(w.id);
            return ids ? [[w.id, ids] as const] : [];
          }),
        ),
        workspaces: incoming.map((w) => {
          const existing = prevMap.get(w.id);
          const kept = existing?.seenTick ? { ...w, seenTick: existing.seenTick } : w;
          if (existing?.messagesLoaded) {
            return {
              ...kept,
              messages: existing.messages,
              latestPageTick: existing.latestPageTick,
              messagesLoaded: true,
              hasMore: existing.hasMore,
            };
          }
          return kept;
        }),
      };
    }
    case "workspace_created":
      return { refetch, workspaces: [...workspaces, msg.workspace as Workspace] };
    case "workspace_deleted": {
      const pending = new Map(refetch);
      pending.delete(wsId);
      return { refetch: pending, workspaces: workspaces.filter((w) => w.id !== wsId) };
    }
    case "workspace_updated": {
      const info = msg.workspace as Workspace;
      return {
        refetch,
        workspaces: workspaces.map((w) =>
          w.id === info.id
            ? {
                ...info,
                messages: w.messages,
                latestPageTick: w.latestPageTick,
                messagesLoaded: w.messagesLoaded,
                hasMore: w.hasMore,
                loadingOlder: w.loadingOlder,
                seenTick: w.seenTick,
              }
            : w,
        ),
      };
    }
  }
  const index = workspaces.findIndex((w) => w.id === wsId);
  if (index < 0) return state;
  const w = workspaces[index];
  const updated = updateWorkspace(w, msg);
  if (updated === w) return state;
  const next = workspaces.slice();
  next[index] = updated;
  const owed = refetch.get(wsId);
  const latest = msg.type === "workspace_messages" && msg.before == null && w.messagesLoaded;
  if (
    latest ||
    (owed &&
      (msg.type === "message_details" ||
        msg.type === "message_removed" ||
        msg.type === "workspace_archived"))
  ) {
    const ids = new Map<string, symbol>();
    if (latest) {
      for (const id of downgradedMessageIds(w.messages, updated.messages)) ids.set(id, Symbol());
    }
    if (owed) {
      for (const message of updated.messages) {
        const token = owed.get(message.id);
        if (message.detail === "summary" && token) ids.set(message.id, token);
      }
    }
    if (ids.size || owed) {
      const pending = new Map(refetch);
      if (ids.size) pending.set(wsId, ids);
      else pending.delete(wsId);
      return { workspaces: next, refetch: pending };
    }
  }
  return { workspaces: next, refetch };
}

function updateWorkspace(w: Workspace, msg: Record<string, unknown>): Workspace {
  const messageId = msg.messageId as string;
  const agentId = msg.agentId as string;
  const updateAgent = (id: string, patch: Partial<AgentInfo>) => ({
    ...w,
    agents: w.agents.map((a) => (a.id === id ? { ...a, ...patch } : a)),
  });
  const updateMessage = (apply: (m: Message) => Message) => ({
    ...w,
    messages: w.messages.map((m) => (m.id === messageId ? apply(m) : m)),
  });
  switch (msg.type) {
    case "workspace_seen":
      return { ...w, unread: 0, seenTick: (w.seenTick ?? 0) + 1 };
    case "workspace_messages": {
      const incoming = msg.messages as Message[];
      const hasMore = msg.hasMore as boolean;
      // Set on older-page replies; null/absent on a fetch of the newest page.
      const before = (msg.before as number | null | undefined) ?? null;
      if (!w.messagesLoaded) {
        // An older page for a history that was dropped since (archived)
        // is not a first page.
        if (before != null) return w;
        return {
          ...w,
          messages: incoming,
          latestPageTick: (w.latestPageTick ?? 0) + 1,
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
      const keptOlder = messages.length > incoming.length;
      return {
        ...w,
        messages,
        latestPageTick: (w.latestPageTick ?? 0) + 1,
        hasMore: keptOlder ? w.hasMore : hasMore,
        loadingOlder: false,
      };
    }
    case "agent_added":
      return { ...w, agents: [...w.agents, msg.agent as AgentInfo] };
    case "agent_updated": {
      const agent = msg.agent as AgentInfo;
      return updateAgent(agent.id, agent);
    }
    case "agent_removed":
      return { ...w, agents: w.agents.filter((a) => a.id !== agentId) };
    case "new_message": {
      const message = msg.message as Message;
      return {
        ...w,
        messages: [...w.messages, message],
        lastMessageAt: message.timestamp,
        unread: (w.unread ?? 0) + 1,
      };
    }
    case "message_done": {
      const status = msg.status as Message["status"];
      const content = msg.content as string;
      const events = msg.events as StreamEvent[] | undefined;
      const context = msg.context as ContextUsage | undefined;
      const effort = msg.effort as string | undefined;
      const thinking = msg.thinking as ThinkingStats | undefined;
      return updateMessage((m) => {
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
      });
    }
    case "agent_busy":
    case "agent_idle":
      return updateAgent(agentId, { busy: msg.type === "agent_busy" });
    case "agent_activity":
      return updateAgent(agentId, { activity: (msg.activity as string | null) ?? null });
    case "agent_state":
      return updateAgent(agentId, { state: msg.state as RunState });
    case "agent_context": {
      const context = msg.context as ContextUsage;
      const next = updateAgent(agentId, { context });
      return messageId
        ? { ...next, messages: w.messages.map((m) => (m.id === messageId ? { ...m, context } : m)) }
        : next;
    }
    case "workspace_archived":
      return {
        ...w,
        archivedAt: msg.archivedAt as number,
        messages: [],
        messagesLoaded: false,
        hasMore: false,
        loadingOlder: false,
      };
    case "workspace_unarchived":
      return { ...w, archivedAt: null };
    case "message_details":
      return updateMessage((m) => ({
        ...m,
        events: mergeDetailEvents(m.events, msg.events as StreamEvent[]),
        detail: undefined,
      }));
    case "subagent_events": {
      const taskId = msg.taskId as string;
      const saEvents = msg.events as StreamEvent[];
      return updateMessage((m) => {
        if (!m.events) return m;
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
      });
    }
    case "workspace_git_update": {
      const git = (msg.git as GitInfo | null) ?? null;
      const pr = (msg.pr as PrInfo | null) ?? null;
      return { ...w, git, pr };
    }
    case "message_removed":
      return { ...w, messages: w.messages.filter((m) => m.id !== messageId) };
    default:
      return w;
  }
}
