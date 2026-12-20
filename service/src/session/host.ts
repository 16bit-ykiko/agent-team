import { EventEmitter } from "events";
import {
  ClaudeSession,
  RunState,
  SessionConfig,
  SessionState,
  UsageStats,
  BackgroundTask,
  BackgroundTaskCheck,
} from "./claude";
export type { BackgroundTaskCheck };
import { CodexSession } from "./codex";
import { CursorSession } from "./cursor";
import { AgySession } from "./agy";
import type { PanelToolset } from "../project/tools";

export interface HostSessionHandle extends EventEmitter {
  sessionId: string | null;
  usage: UsageStats;
  readonly isRunning: boolean;
  // Richer than isRunning; sessions that don't track it fall back to it.
  readonly runState?: RunState;
  // Effort in force when none was set explicitly (backend default).
  readonly effectiveEffort?: string | null;
  // Live background tasks (Claude: background Bash, subagents, Monitor).
  readonly backgroundTaskList?: BackgroundTask[];
  // Health-check details for a background task (omits output unless requested).
  backgroundTaskCheck?(taskId: string, includeOutput?: boolean): BackgroundTaskCheck | null;
  // Claude: effort/fast the next turn runs with, and whether a changed one
  // waits for the process to become idle.
  readonly nextTurnOptions?: { model?: string; effort?: string; fast?: boolean };
  readonly optionsPending?: boolean;
  send(message: string): Promise<void>;
  // Codex: a message for the running turn; false when no turn takes it.
  steer?(message: string, inputId: string): Promise<boolean>;
  // False while the running turn takes no message (it waits to retry).
  readonly canSteer?: boolean;
  abort(by?: "user" | "restart"): void;
  setEffort?(level: string): void;
  setFastMode?(on: boolean): void;
  setModel?(model: string, effort: string | undefined, fast: boolean): void;
  setGoal?(goal: string | null): void;
  interrupt?(): Promise<boolean>;
  readonly interruptPending?: boolean;
  // Null once cancelled, else why it was not.
  cancelWake?(): string | null;
  readonly wake?: { at: number; reason: string } | null;
  // A wake-up the backend let pass (Claude), or a panel task's end (agy):
  // its prompt for the workspace to send, under `banner` if it names one.
  readonly wakeDue?: boolean;
  takeWake?(): { prompt: string; reason: string; banner?: string } | null;
  setPanelTools?(tools: PanelToolset | null): void;
  stopTask?(taskId: string): Promise<void>;
  simulateRateLimit?(info: { rateLimitType?: string; resetsAt?: number }): void;
  setProviderEnv?(env: Record<string, string> | undefined): void;
  getState(): SessionState;
  getContextUsage?(): Promise<Record<string, unknown> | null>;
  getUsageInfo?(): Promise<Record<string, unknown> | null>;
}

export interface HostInfo {
  id: string;
  label: string;
  type: "local" | "remote";
  connected: boolean;
}

export interface Host {
  readonly id: string;
  readonly label: string;
  readonly type: "local" | "remote";
  readonly connected: boolean;
  getInfo(): HostInfo;
  createSession(agentId: string, config: SessionConfig): HostSessionHandle;
  destroySession(agentId: string): void;
  restoreSession(agentId: string, state: SessionState): HostSessionHandle;
}

export class LocalHost implements Host {
  readonly id: string;
  readonly label: string;
  readonly type = "local" as const;
  readonly connected = true;
  private sessions = new Map<string, ClaudeSession | CodexSession | CursorSession | AgySession>();

  constructor(id: string, label: string) {
    this.id = id;
    this.label = label;
  }

  getInfo(): HostInfo {
    return { id: this.id, label: this.label, type: this.type, connected: this.connected };
  }

  createSession(agentId: string, config: SessionConfig): HostSessionHandle {
    const session =
      config.backend === "codex"
        ? new CodexSession(config)
        : config.backend === "cursor"
          ? new CursorSession(config)
          : config.backend === "agy"
            ? new AgySession(config)
            : new ClaudeSession(config);
    this.sessions.set(agentId, session);
    return session;
  }

  destroySession(agentId: string): void {
    const s = this.sessions.get(agentId);
    if (s) {
      s.abort();
      this.sessions.delete(agentId);
    }
  }

  restoreSession(agentId: string, state: SessionState): HostSessionHandle {
    const session =
      state.config.backend === "codex"
        ? CodexSession.fromState(state)
        : state.config.backend === "cursor"
          ? CursorSession.fromState(state)
          : state.config.backend === "agy"
            ? AgySession.fromState(state)
            : ClaudeSession.fromState(state);
    this.sessions.set(agentId, session);
    return session;
  }
}

export class HostRegistry {
  private hosts = new Map<string, Host>();

  register(host: Host): void {
    this.hosts.set(host.id, host);
  }

  get(id: string): Host | undefined {
    return this.hosts.get(id);
  }

  getDefault(): Host | undefined {
    for (const host of this.hosts.values()) {
      if (host.type === "local") return host;
    }
    return this.hosts.values().next().value;
  }

  getAll(): Host[] {
    return [...this.hosts.values()];
  }

  getAllInfo(): HostInfo[] {
    return this.getAll().map((h) => h.getInfo());
  }
}
