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

export interface MessageOrigin {
  workspaceId: string;
  name: string;
  role: "lead" | "worker" | "peer" | "panel";
  projectId?: string;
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

export interface SearchHit {
  workspaceId: string;
  workspaceName: string;
  messageId: string;
  timestamp: number;
  snippet: string;
}
