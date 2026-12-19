import type { Message, ContextUsage } from "./messages";
import type { ProjectLink } from "./projects";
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
  latestPageTick?: number;
  hasMore?: boolean;
  messagesLoaded?: boolean;
  // An older page has been requested and not yet arrived.
  loadingOlder?: boolean;
}
