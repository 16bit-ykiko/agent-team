import type { Objective, ObjectiveTask, Project, Workspace } from "../state/useServer";
import { agentState } from "../workspace/agents";
import type { FileRoot } from "./FilesPanel";

// What the side panels cover: every session of the active workspace's
// project (lead first, then the most recently active), or the workspace on
// its own.
export function scopeSessions(
  active: Workspace | undefined,
  workspaces: Workspace[],
  project: Project | undefined,
): Workspace[] {
  if (!active) return [];
  if (!project) return [active];
  const last = (w: Workspace) => w.lastMessageAt ?? w.createdAt;
  return workspaces
    .filter((w) => w.projectLink?.projectId === project.id)
    .sort(
      (a, b) =>
        Number(b.projectLink?.role === "lead") - Number(a.projectLink?.role === "lead") ||
        last(b) - last(a),
    );
}

export type SessionState = "working" | "waiting" | "sleeping" | "idle" | "archived";

// The busiest state among a session's agents.
export function sessionState(w: Workspace): SessionState {
  if (w.archivedAt != null) return "archived";
  const states = w.agents.map(agentState);
  for (const s of ["working", "waiting", "sleeping"] as const) if (states.includes(s)) return s;
  return "idle";
}

// What a session is doing on the board: the objectives it is linked to, and
// the active task it carries out in each, if any.
export function sessionWork(
  sessionId: string,
  objectives: Array<Objective | { id: string; error: string }>,
): Array<{ objective: Objective; task?: ObjectiveTask }> {
  const out: Array<{ objective: Objective; task?: ObjectiveTask }> = [];
  for (const o of objectives) {
    if ("error" in o || o.archived) continue;
    const live = o.tasks.filter(
      (t) => t.session === sessionId && t.state !== "done" && t.state !== "dropped",
    );
    const task = live.find((t) => t.state === "doing") ?? live[0];
    if (task || o.sessions.includes(sessionId)) out.push({ objective: o, ...(task && { task }) });
  }
  return out;
}

// The objective a session's Board button opens to: live work first (doing,
// then review/todo, then linked active/later objectives, then other live
// links), falling back to an archived link when nothing live remains.
export function primaryObjectiveId(
  sessionId: string,
  objectives: Array<Objective | { id: string; error: string }>,
): string | null {
  let best: { id: string; rank: number } | null = null;
  for (const o of objectives) {
    if ("error" in o) continue;
    const states = o.tasks.filter((t) => t.session === sessionId).map((t) => t.state);
    const hasLiveTask = states.some((s) => s !== "done" && s !== "dropped");
    const linked = o.archived
      ? o.sessions.includes(sessionId) || states.length > 0
      : o.sessions.includes(sessionId) || hasLiveTask;
    if (!linked) continue;
    let rank: number;
    if (o.archived) {
      rank = 6;
    } else if (states.includes("doing")) {
      rank = o.status === "active" ? 0 : 1;
    } else if (states.includes("review") || states.includes("todo")) {
      rank = o.status === "active" ? 2 : 3;
    } else if (o.sessions.includes(sessionId) && (o.status === "active" || o.status === "later")) {
      rank = 4;
    } else {
      rank = 5;
    }
    if (!best || rank < best.rank) best = { id: o.id, rank };
  }
  return best?.id ?? null;
}

// "2 working · 1 waiting", or "idle": the counts of sessions (or agents, for
// a single workspace) by state, busiest first.
export function stateSummary(states: SessionState[]): string {
  const order: SessionState[] = ["working", "waiting", "sleeping"];
  const parts = order
    .map((s) => [s, states.filter((x) => x === s).length] as const)
    .filter(([, n]) => n > 0)
    .map(([s, n]) => `${n} ${s}`);
  return parts.length ? parts.join(" · ") : "idle";
}

// The branch a project usually sits on: not worth a word on every row.
export const DEFAULT_BRANCH = /^(main|master)$/;

// The folders the Files panel offers: each live session's working directory
// (a project's repository and its worktrees), once each.
export function fileRoots(sessions: Workspace[]): FileRoot[] {
  const seen = new Set<string>();
  const out: FileRoot[] = [];
  for (const w of sessions) {
    if (w.archivedAt != null || seen.has(w.cwd)) continue;
    seen.add(w.cwd);
    const name = w.cwd.split("/").filter(Boolean).pop() ?? w.cwd;
    out.push({ label: w.git?.branch ? `${name} · ${w.git.branch}` : name, path: w.cwd });
  }
  return out;
}
