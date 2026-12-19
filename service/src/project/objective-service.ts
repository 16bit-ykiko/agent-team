import {
  LIMITS,
  checkId,
  checkLength,
  checkTask,
  cycleThrough,
  type Objective,
  type Stamp,
} from "./objectives";
import type { ItemPatch, ObjectivePatch } from "./tools";
import type { Workspace } from "../workspace/workspace";
import type { ProjectSessions } from "./project-sessions";
import type { BoardRegistry } from "./board-registry";

export class ObjectiveService {
  constructor(
    private registry: Pick<
      BoardRegistry,
      "board" | "objective" | "objectives" | "changed" | "changingIssues"
    >,
    private sessions: Pick<ProjectSessions, "checkReporting">,
    private stamp: (projectId: string, sessionId?: string) => Promise<Stamp>,
  ) {}

  // Applies `change` to every objective on the board `match` picks, each
  // read fresh from disk right before it is written; one that fails is
  // logged and skipped. Returns the ids written.
  rewrite(
    projectId: string,
    match: (o: Objective) => boolean,
    change: (o: Objective) => Objective,
  ): string[] {
    const board = this.registry.board(projectId);
    const written: string[] = [];
    for (const listed of this.registry.objectives(projectId)) {
      if (listed.archived || !match(listed)) continue;
      try {
        const fresh = board.get(listed.id);
        if (!fresh || fresh.archived || !match(fresh)) continue;
        board.write({ ...change(fresh), updatedAt: Date.now() });
        written.push(fresh.id);
      } catch (e) {
        console.error(`[projects] ${listed.id}: not updated`, e);
      }
    }
    if (written.length) this.registry.changed(projectId);
    return written;
  }

  // The archive is read and deleted, never written.
  saveObjective(projectId: string, o: Objective): void {
    if (o.archived) throw new Error(`${o.id} is in the archive: read-only`);
    this.registry.board(projectId).write({ ...o, updatedAt: Date.now() });
    this.registry.changed(projectId);
  }

  // A worker's new objective names its session, as start_session's would.
  // Done is not a status to write: a done objective is deleted. Dropped
  // shrinks it to its title and the reason.
  async writeObjective(
    projectId: string,
    patch: ObjectivePatch,
    worker?: Workspace,
  ): Promise<string> {
    const sessionId = worker?.id;
    checkId(patch.id);
    if (patch.status === "done") {
      throw new Error(
        sessionId
          ? "An objective whose work is done is deleted, by the lead: report your part with finish_task"
          : "An objective whose work is done is deleted, not marked done: delete_objective; the history keeps it",
      );
    }
    // Text sent back as it is is not new: neither refused nor dated anew.
    const before = this.registry.board(projectId).get(patch.id);
    if (patch.context !== before?.context)
      checkLength("The context", patch.context, LIMITS.context);
    if (patch.notes !== before?.notes) {
      checkLength("notes", patch.notes, LIMITS.notes, "links to design docs, not their content");
    }
    const stamp =
      patch.context && patch.context !== before?.context
        ? await this.stamp(projectId, sessionId)
        : undefined;
    const board = this.registry.board(projectId);
    const current = board.get(patch.id);
    if (current?.archived) {
      throw new Error(`${patch.id} is in the archive: read-only`);
    }
    if (!current && (!patch.title || (!patch.goal && patch.status !== "dropped"))) {
      throw new Error(`${patch.id} does not exist yet: give it a title and a goal`);
    }
    if (patch.title === "" || patch.goal === "") throw new Error("title and goal cannot be empty");
    const defined = Object.fromEntries(
      Object.entries(patch).filter(([, v]) => v !== undefined),
    ) as ObjectivePatch;
    let next: Objective = {
      ...(current ?? {
        id: patch.id,
        area: patch.id.split("/")[0],
        title: "",
        goal: "",
        status: "active",
        priority: "normal",
        dependsOn: [],
        tasks: [],
        decisions: [],
        sessions: sessionId ? [sessionId] : [],
        updatedAt: 0,
      }),
      ...defined,
    };
    if (stamp && next.context !== current?.context) {
      next.contextWritten = stamp.at;
      if (stamp.commit) next.contextCommit = stamp.commit;
      else delete next.contextCommit;
    }
    // A reason explains the status or priority it was given with; a
    // dropped one's, the drop.
    const moved =
      current &&
      ((patch.status && patch.status !== current.status) ||
        (patch.priority && patch.priority !== current.priority && next.status !== "dropped"));
    if (moved && patch.reason === undefined) delete next.reason;
    for (const key of ["reason", "context", "notes"] as const)
      if (next[key] === "") delete next[key];
    if (!next.context) {
      delete next.contextWritten;
      delete next.contextCommit;
    }
    if (next.status === "dropped") {
      if (!next.reason) throw new Error(`Say why ${next.id} is dropped (reason)`);
      next = {
        id: next.id,
        area: next.area,
        title: next.title,
        goal: "",
        status: "dropped",
        priority: "normal",
        reason: next.reason,
        dependsOn: [],
        tasks: [],
        decisions: [],
        sessions: [],
        updatedAt: next.updatedAt,
      };
    } else if (!next.goal) {
      throw new Error(`${next.id} was dropped and kept only its title: give it a goal`);
    }
    next.dependsOn = [...new Set(next.dependsOn)].filter((d) => d !== next.id);
    for (const d of next.dependsOn) checkId(d);
    const others = this.registry.objectives(projectId).filter((o) => o.id !== next.id);
    const cycle = cycleThrough([...others, next], next.id);
    if (cycle) throw new Error(`That makes a dependency cycle: ${cycle.join(" → ")}`);
    if (worker) this.sessions.checkReporting(worker, projectId);
    this.saveObjective(projectId, next);
    const known = new Set(others.map((o) => o.id));
    const missing = next.dependsOn.filter((d) => !known.has(d));
    const deps =
      patch.dependsOn !== undefined
        ? ` Depends on: ${next.dependsOn.join(", ") || "nothing"}.`
        : "";
    const warn = missing.length ? ` Not objectives (yet): ${missing.join(", ")}.` : "";
    const kept = next.status === "dropped" ? " Kept as its title and the reason." : "";
    return `${current ? "Updated" : "Created"} ${next.id} [${next.status}, ${next.priority}].${kept}${deps}${warn}`;
  }

  // A worker that takes up a task nobody carries out is its session.
  updateItem(
    projectId: string,
    oid: string,
    itemId: string,
    patch: ItemPatch,
    sessionId?: string,
  ): string {
    const o = this.registry.objective(projectId, oid);
    // Clearing out what a dropped one still holds is fine; adding to it not.
    if (o.status === "dropped" && !patch.remove) {
      throw new Error(`${o.id} is dropped: make it active first`);
    }
    if (patch.remove) {
      if (![...o.tasks, ...o.decisions].some((x) => x.id === itemId)) {
        throw new Error(`No item ${itemId} in ${o.id}`);
      }
      this.saveObjective(projectId, {
        ...o,
        tasks: o.tasks.filter((t) => t.id !== itemId),
        decisions: o.decisions.filter((d) => d.id !== itemId),
      });
      return `Removed ${o.id} ${itemId}.`;
    }
    if (o.tasks.some((t) => t.id === itemId)) {
      if (patch.outcome !== undefined)
        throw new Error(`${itemId} is a task; outcome is for decisions`);
      if (patch.text !== o.tasks.find((t) => t.id === itemId)!.text) checkTask(patch.text);
      this.saveObjective(projectId, {
        ...o,
        tasks: o.tasks.map((t) =>
          t.id === itemId
            ? {
                ...t,
                ...(patch.text && { text: patch.text }),
                ...(patch.state && { state: patch.state }),
                ...(sessionId && patch.state === "doing" && !t.session && { session: sessionId }),
              }
            : t,
        ),
      });
      return `Updated ${o.id} ${itemId}.`;
    }
    if (o.decisions.some((d) => d.id === itemId)) {
      if (patch.state) throw new Error(`${itemId} is a decision; settle it with an outcome`);
      const d = o.decisions.find((x) => x.id === itemId)!;
      if (patch.text !== d.question) {
        checkLength("The question", patch.text, LIMITS.decision, "the question alone");
      }
      checkLength(
        "The outcome",
        patch.outcome === d.outcome ? undefined : patch.outcome,
        LIMITS.decision,
        "what was decided, not the discussion",
      );
      this.saveObjective(projectId, {
        ...o,
        decisions: o.decisions.map((d) => {
          if (d.id !== itemId) return d;
          const next = { ...d, ...(patch.text && { question: patch.text }) };
          if (patch.outcome === "") delete next.outcome;
          else if (patch.outcome !== undefined) next.outcome = patch.outcome;
          return next;
        }),
      });
      return `Updated ${o.id} ${itemId}.`;
    }
    throw new Error(`No item ${itemId} in ${o.id}`);
  }

  addItems(pid: string, oid: string, tasks: string[], decisions: string[]): string {
    for (const t of tasks) checkTask(t);
    for (const d of decisions) checkLength("A question", d, LIMITS.decision, "the question alone");
    const o = this.registry.objective(pid, oid);
    if (o.status === "dropped") throw new Error(`${o.id} is dropped: make it active first`);
    const next = (prefix: string, ids: string[]) => {
      const n = Math.max(0, ...ids.map((x) => Number(x.slice(1)) || 0));
      return (i: number) => `${prefix}${n + i + 1}`;
    };
    const taskId = next(
      "t",
      o.tasks.map((t) => t.id),
    );
    const decisionId = next(
      "d",
      o.decisions.map((d) => d.id),
    );
    const added = {
      tasks: tasks.map((text, i) => ({ id: taskId(i), text, state: "todo" as const })),
      decisions: decisions.map((question, i) => ({ id: decisionId(i), question })),
    };
    this.saveObjective(pid, {
      ...o,
      tasks: [...o.tasks, ...added.tasks],
      decisions: [...o.decisions, ...added.decisions],
    });
    const ids = [...added.tasks, ...added.decisions].map((x) => x.id);
    return ids.length ? `Added ${ids.join(", ")} to ${o.id}.` : "Nothing to add.";
  }

  // What depended on it no longer does: done or a mistake, it is not
  // waited for.
  // What it said goes back in the result, so the call keeps it findable in
  // the history.
  deleteObjective(pid: string, id: string, said: string): string {
    const o = this.registry.objective(pid, id);
    this.registry.board(pid).remove(o.id);
    const dependents = this.rewrite(
      pid,
      (x) => x.dependsOn.includes(o.id),
      (x) => ({ ...x, dependsOn: x.dependsOn.filter((d) => d !== o.id) }),
    );
    this.registry.changed(pid);
    let links = 0;
    try {
      this.registry.changingIssues(pid, (b) => String((links = b.unlink(o.id))));
    } catch (e) {
      console.error(`[projects] issues still link ${o.id}`, e);
    }
    return (
      [
        `Deleted ${o.id}.`,
        ...(dependents.length ? [`Taken out of the depends_on of ${dependents.join(", ")}.`] : []),
        ...(links ? [`Taken out of ${links} issue link${links === 1 ? "" : "s"}.`] : []),
      ].join(" ") + `\n\n${said}`
    );
  }
}
