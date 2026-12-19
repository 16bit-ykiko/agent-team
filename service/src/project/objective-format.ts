import * as fs from "fs";
import * as path from "path";
import { gitCommitsSince, gitStatus, gitWorktrees } from "../repo/git";
import type { ProjectStore } from "./store";
import {
  OBJECTIVE_STATUSES,
  dependencies,
  isTombstone,
  type BrokenObjective,
  type Objective,
  type Task,
} from "./objectives";
import { type ProjectHost, requireProject } from "./project-host";
import { sessionState, oneLine, INTERRUPTED } from "./session-format";
import type { ProjectSessions } from "./project-sessions";
import type { BoardRegistry } from "./board-registry";

// Open issues read_objective lists, and current_task.
const ISSUES_SHOWN = 30;
const TASK_ISSUES_SHOWN = 10;
// Commits whose distance from HEAD one read counts; past them a text shows
// its commit only.
const AGES_COUNTED = 40;

export class ObjectiveFormat {
  constructor(
    private host: Pick<ProjectHost, "workspace" | "loadWorkspace">,
    private store: Pick<ProjectStore, "get" | "notesDir">,
    private registry: Pick<
      BoardRegistry,
      "board" | "issues" | "issueBoard" | "objective" | "objectives" | "objectivesOf"
    >,
    private sessions: Pick<ProjectSessions, "members" | "workers">,
  ) {}

  // How old texts are, "" for one that does not say: how long ago it was
  // written, and how many commits the repository's checkout has had since
  // its commit (`commits`: the ones to be shown).
  async ages(
    projectId: string,
    commits: Array<string | undefined>,
  ): Promise<(at?: number, commit?: string) => string> {
    const root = requireProject(this.store, projectId).root;
    const since = new Map<string, number | undefined>();
    const wanted = [...new Set(commits.filter((c): c is string => !!c))].slice(0, AGES_COUNTED);
    await Promise.all(wanted.map(async (c) => since.set(c, await gitCommitsSince(root, c))));
    const day = (t: number) => Math.floor(t / 86_400_000);
    const today = day(Date.now());
    return (at, commit) => {
      if (at === undefined) return "";
      const days = today - day(at);
      const ago = days <= 0 ? "today" : days === 1 ? "1 day ago" : `${days} days ago`;
      const when = `${ago} (${new Date(at).toISOString().slice(0, 10)}, UTC)`;
      if (!commit) return when;
      const n = since.get(commit);
      if (n === undefined) return `${when} at ${commit}`;
      return `${when} at ${commit}, ${n} commit${n === 1 ? "" : "s"} since`;
    };
  }

  async status(projectId: string): Promise<string> {
    const project = requireProject(this.store, projectId);
    const out = [
      `# ${project.name}`,
      `Repository: ${project.root}`,
      `Notes: ${this.store.notesDir(projectId)}`,
      "",
      "## Worktrees",
    ];
    const sessions = this.sessions.workers(projectId);
    for (const wt of await gitWorktrees(project.root)) {
      const git = await gitStatus(wt);
      // Which live sessions work there: a worktree no one uses can be reused.
      const users = this.sessions.members(projectId).filter((w) => !w.isArchived && w.cwd === wt);
      const use = users.length
        ? `in use by ${users
            .map(
              (w) =>
                `${w.id} (${sessionState(w)}${w.projectLink?.unreported ? ", the user's own: not yours to reuse" : ""})`,
            )
            .join(", ")}`
        : "free";
      out.push(
        git
          ? `- ${wt} — ${git.branch ?? "detached"}, ${git.dirty} uncommitted, ahead ${git.ahead}, behind ${git.behind}; ${use}`
          : `- ${wt}; ${use}`,
      );
    }
    out.push("", "## Sessions");
    if (sessions.length === 0) out.push("(none)");
    for (const w of sessions) {
      const last = w.messagesLoaded
        ? [...w.getMessages()].reverse().find((m) => m.kind === "agent")
        : undefined;
      const cut = last && (last.status === "error" || last.content.endsWith(INTERRUPTED));
      const state = `${sessionState(w)}${cut ? ", its last turn did not finish" : ""}`;
      const excerpt = last ? ` — last reply: ${oneLine(last.content, 160)}` : "";
      const own = w.projectLink?.unreported ? " (the user's own: does not report to you)" : "";
      out.push(`- ${w.id} "${w.name}"${own} in ${w.cwd} — ${state}${excerpt}`);
    }
    out.push("", "## Active objectives", this.listObjectives(projectId, { status: "active" }));
    out.push("", "## Issues", this.registry.issueBoard(projectId).summary());
    out.push("", "## Size", await this.size(projectId));
    return out.join("\n");
  }

  // How much the board and the notes hold: what every agent reading them
  // reads.
  private async size(projectId: string): Promise<string> {
    const { board, archive } = this.registry.board(projectId).sizes();
    const issues = this.registry.issues(projectId).size();
    const notes = await folderSize(this.store.notesDir(projectId));
    const kb = (n: number) => `${Math.ceil(n / 1024)} KB`;
    const files = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
    return [
      `- objectives: ${files(board.files, "file")}, ${kb(board.bytes)}` +
        (archive.files ? `; archive: ${files(archive.files, "file")}, ${kb(archive.bytes)}` : ""),
      `- issues: ${files(issues.files, "module")}, ${kb(issues.bytes)}`,
      `- notes: ${files(notes.files, "file")}, ${kb(notes.bytes)}`,
    ].join("\n");
  }

  listObjectives(
    projectId: string,
    filter: { area?: string; status?: string; archived?: boolean },
  ): string {
    const all = this.registry.board(projectId).list();
    const objectives = all.filter((o): o is Objective => !("error" in o));
    const deps = dependencies(objectives);
    const inView = objectives.filter((o) => !!o.archived === !!filter.archived);
    const shown = inView.filter(
      (o) =>
        (!filter.area || o.area === filter.area) && (!filter.status || o.status === filter.status),
    );
    const broken = all.filter((o): o is BrokenObjective => "error" in o);
    const issues = this.registry.issueBoard(projectId).linked();
    const out: string[] = [];
    let area = "";
    for (const o of shown) {
      if (o.area !== area) {
        area = o.area;
        out.push(`${out.length ? "\n" : ""}## ${area}`);
      }
      const live = o.tasks.filter((t) => t.state !== "dropped");
      const done = live.filter((t) => t.state === "done").length;
      const open = o.decisions.filter((d) => !d.outcome).length;
      const { blockedBy, dropped } = deps.get(o.id)!;
      const bugs = issues.get(o.id)?.open.length ?? 0;
      out.push(
        `- ${o.id} [${o.status}, ${o.priority}] ${o.title} — tasks ${done}/${live.length}` +
          (open ? `, ${open} open decision${open === 1 ? "" : "s"}` : "") +
          (bugs ? `, ${bugs} open issue${bugs === 1 ? "" : "s"}` : "") +
          (blockedBy.length ? `; blocked by ${blockedBy.join(", ")}` : "") +
          (dropped.length ? `; prerequisite dropped: ${dropped.join(", ")}` : ""),
      );
    }
    for (const b of broken) out.push(`- ${b.id} UNREADABLE: ${b.error}`);
    if (shown.length === 0) {
      // Say what there is, so an empty filter is not taken for an empty board.
      const counts = OBJECTIVE_STATUSES.map(
        (st) => [st, inView.filter((o) => o.status === st).length] as const,
      )
        .filter(([, n]) => n)
        .map(([st, n]) => `${n} ${st}`);
      const archived = objectives.filter((o) => o.archived).length;
      if (!filter.archived && archived) counts.push(`${archived} archived`);
      out.unshift(
        `No ${filter.status ?? ""} objectives here${counts.length ? ` (${counts.join(", ")})` : ""}.`.replace(
          "  ",
          " ",
        ),
      );
    }
    return out.join("\n");
  }

  async readObjective(projectId: string, id: string): Promise<string> {
    const age = await this.ages(projectId, [this.registry.objective(projectId, id).contextCommit]);
    return this.describeObjective(projectId, id, age, false);
  }

  // One objective in full, read in one go; `forTask` (a worker's
  // current_task) leaves out what is not its work: who needs it, its
  // sessions, more than a few issues.
  describeObjective(
    projectId: string,
    id: string,
    age: (at?: number, commit?: string) => string,
    forTask: boolean,
  ): string {
    const o = this.registry.objective(projectId, id);
    if (isTombstone(o)) {
      return [
        `${o.id} — ${o.title}`,
        `status: dropped${o.archived ? " (archived)" : ""} — ${o.reason ?? ""}`,
      ].join("\n");
    }
    const objectives = this.registry.objectives(projectId);
    const byId = new Map(objectives.map((x) => [x.id, x]));
    const info = dependencies(objectives).get(o.id)!;
    const ref = (x: string) => {
      const target = byId.get(x);
      if (!target) return `${x} (missing)`;
      const flags = [
        target.status,
        info.blockedBy.includes(x) && "blocking",
        target.archived && "archived",
      ];
      return `${x} (${flags.filter(Boolean).join(", ")})`;
    };
    const live = o.sessions.flatMap((sid) => {
      const w = this.host.workspace(sid);
      return w && !w.isArchived ? [`${sid} "${w.name}" (${sessionState(w)})`] : [];
    });
    const gone = o.sessions.length - live.length;
    const out = [
      `${o.id} — ${o.title}`,
      `status: ${o.status}${o.archived ? " (archived)" : ""}, priority: ${o.priority}${o.reason ? ` — ${o.reason}` : ""}`,
    ];
    if (o.goal) out.push(`goal: ${o.goal}`);
    out.push(`depends on: ${o.dependsOn.map(ref).join(", ") || "nothing"}`);
    if (!forTask) {
      out.push(
        `needed by: ${info.unblocks.join(", ") || "nothing"}`,
        `sessions: ${[...live, ...(gone ? [`${gone} archived or deleted`] : [])].join(", ") || "none"}`,
      );
    }
    out.push(`updated: ${new Date(o.updatedAt).toISOString()}`);
    if (o.context) {
      const written = age(o.contextWritten, o.contextCommit);
      out.push("", `context (${written ? `written ${written}` : "undated"}):`, o.context);
    }
    out.push("", "tasks:");
    for (const t of o.tasks) {
      out.push(`${taskLine(t)}${t.session ? ` (session ${t.session})` : ""}`);
    }
    if (o.tasks.length === 0) out.push("(none)");
    out.push("", "decisions:");
    for (const d of o.decisions) {
      out.push(
        d.outcome
          ? `- ${d.id} settled: ${d.question} → ${d.outcome}`
          : `- ${d.id} open: ${d.question}`,
      );
    }
    if (o.decisions.length === 0) out.push("(none)");
    const issues = this.registry.issueBoard(projectId).linked().get(o.id);
    if (issues) {
      const shown = forTask ? TASK_ISSUES_SHOWN : ISSUES_SHOWN;
      out.push("", "issues:");
      for (const { issue: x } of issues.open.slice(0, shown)) {
        const flags = [x.state !== "open" && x.state, x.evidence].filter(Boolean).join(", ");
        out.push(`- ${x.id}${flags ? ` [${flags}]` : ""} ${oneLine(x.text, 140)}`);
      }
      const more = issues.open.length - shown;
      if (more > 0) out.push(`(${more} more: list_issues with objective ${o.id})`);
      if (issues.accepted) out.push(`(${issues.accepted} accepted: list_issues with states)`);
    }
    if (o.notes) out.push("", "links:", o.notes);
    return out.join("\n");
  }

  // What a worker session is on, for when its own context no longer holds
  // it: the task as the lead gave it, the lead's later messages, and its
  // objectives on the board as they are now (an isolated worker's own tasks
  // in them only).
  async currentTask(workspaceId: string, objectiveId?: string): Promise<string> {
    const w = this.host.workspace(workspaceId);
    const projectId = w?.projectLink?.projectId;
    if (!w || !projectId) throw new Error("This session belongs to no project");
    if (objectiveId) {
      if (w.projectLink?.isolated) throw new Error("An isolated session reads only its own task");
      return this.readObjective(projectId, objectiveId);
    }
    if (!this.host.loadWorkspace(w)) throw new Error(`"${w.name}" cannot be loaded`);
    const fromLead = w.getMessages().filter((m) => m.from?.role === "lead");
    const when = (t: number) => new Date(t).toISOString();
    const cap = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)} …(cut)` : s);
    const out = [`You are session ${w.id} "${w.name}" in ${w.cwd}.`, ""];
    const [task, ...later] = fromLead;
    out.push(
      task
        ? `The task, as the lead gave it (${when(task.timestamp)}):\n\n${cap(task.content, 6000)}`
        : "(no task from the lead in this session)",
    );
    for (const m of later.slice(-5)) {
      out.push("", `Later from the lead (${when(m.timestamp)}):\n\n${cap(m.content, 2000)}`);
    }
    const mine = this.registry.objectivesOf(projectId, w.id);
    if (w.projectLink?.isolated) {
      for (const o of mine) out.push("", "---", "", ownTasks(o, w.id));
    } else {
      const age = await this.ages(
        projectId,
        mine.map((o) => o.contextCommit),
      );
      for (const o of mine)
        out.push("", "---", "", this.describeObjective(projectId, o.id, age, true));
    }
    if (mine.length === 0) out.push("", "(no objective on the board names this session)");
    return out.join("\n");
  }
}

function taskLine(t: Task): string {
  return `- ${t.id} [${t.state}] ${t.text}`;
}

// An objective as an isolated worker sees it: what it is for, and the
// worker's own tasks in it.
function ownTasks(o: Objective, sessionId: string): string {
  const tasks = o.tasks.filter((t) => t.session === sessionId);
  return [
    `${o.id} — ${o.title}`,
    ...(o.status !== "active" ? [`status: ${o.status}${o.reason ? ` — ${o.reason}` : ""}`] : []),
    ...(o.goal ? [`goal: ${o.goal}`] : []),
    "",
    "your tasks:",
    ...(tasks.length ? tasks.map(taskLine) : ["(none)"]),
  ].join("\n");
}

// Files under a folder and their bytes; dot files (an editor's) left out.
async function folderSize(dir: string): Promise<{ files: number; bytes: number }> {
  const out = { files: 0, bytes: 0 };
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }

  for (const e of entries) {
    if (e.name.startsWith(".")) continue;
    const at = path.join(dir, e.name);
    if (e.isDirectory()) {
      const sub = await folderSize(at);
      out.files += sub.files;
      out.bytes += sub.bytes;
    } else if (e.isFile()) {
      try {
        out.bytes += (await fs.promises.stat(at)).size;
        out.files++;
      } catch {
        // Gone since it was listed.
      }
    }
  }

  return out;
}
