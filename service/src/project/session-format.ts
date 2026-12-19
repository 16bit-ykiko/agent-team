import type { Workspace } from "../workspace/workspace";

// How the workspace marks a turn cut off (a stop, a restart).
export const INTERRUPTED = "*\\[interrupted\\]*";

export function sessionState(w: Workspace): "archived" | "working" | "waiting to start" | "idle" {
  if (w.isArchived) return "archived";
  if ([...w.agents.values()].some((a) => a.session.isRunning)) return "working";
  return w.messages.some((m) => m.status === "queued") ? "waiting to start" : "idle";
}

export function oneLine(s: string, max: number): string {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > max ? t.slice(0, max) + "…" : t;
}
