import type { Workspace } from "../workspace/workspace";
import { LIMITS, checkLength, type Objective } from "./objectives";
import type { FinishPatch } from "./tools";
import type { ProjectHost } from "./project-host";
import type { ProjectSessions } from "./project-sessions";
import type { BoardRegistry } from "./board-registry";
import type { ObjectiveService } from "./objective-service";

export class WorkerReports {
  constructor(
    private host: Pick<ProjectHost, "workspace" | "persistWorkspace" | "broadcast">,
    private sessions: Pick<ProjectSessions, "leadOf" | "deliver">,
    private registry: Pick<BoardRegistry, "objective" | "objectivesOf">,
    private objectives: Pick<ObjectiveService, "writeObjective" | "rewrite">,
  ) {}

  markAnswered(w: Workspace): boolean {
    let changed = false;
    for (const { input, answered } of w.lastDelivered()) {
      if (!answered && (input.from?.role === "lead" || input.from?.role === "panel")) {
        w.markAnswered(input.id);
        changed = true;
      }
    }
    if (changed) this.host.persistWorkspace(w);
    return changed;
  }

  dropLeadWork(w: Workspace, evenSteered = true): boolean {
    const count = w.messages.length;
    const retries = [...w.agents.values()].filter((a) => a.retryPending);
    this.dropQueuedFromLead(w, evenSteered);
    w.dropLeadRetries();
    return (
      this.markAnswered(w) || count !== w.messages.length || retries.some((a) => !a.retryPending)
    );
  }

  // What the lead said that has not run yet (a task still waiting for its
  // start slot, follow-ups queued behind a turn or steered into it unread),
  // and the panel's word to carry on.
  dropQueuedFromLead(w: Workspace, evenSteered = true): void {
    const queued = w.messages.filter(
      (m) => m.status === "queued" && (m.from?.role === "lead" || m.from?.role === "panel"),
    );
    for (const m of queued) {
      if (w.cancelQueued(m.id, evenSteered)) {
        this.host.broadcast({ type: "message_removed", workspaceId: w.id, messageId: m.id });
      }
    }
  }

  checkReporting(w: Workspace | undefined): void {
    if (w?.projectLink?.unreported) {
      throw new Error(
        "This session does not report to the lead: the user switched that off. Tell the user here instead.",
      );
    }
  }

  // The objective a worker's finished context goes to: the one named, or
  // the one it works on.
  private contextTarget(projectId: string, sessionId: string, named?: string): Objective {
    let id = named;
    if (!id) {
      const mine = this.registry.objectivesOf(projectId, sessionId).filter((o) => !o.archived);
      if (mine.length !== 1) {
        throw new Error(
          mine.length
            ? `you work on ${mine.map((o) => o.id).join(", ")}; objective_id says which`
            : "no objective on the board names this session",
        );
      }
      id = mine[0].id;
    }
    const o = this.registry.objective(projectId, id);
    if (o.archived || o.status === "dropped") {
      throw new Error(`${o.id} is ${o.archived ? "in the archive" : "dropped"}`);
    }
    return o;
  }

  // A worker's report to its lead. Finishing writes its objective's new
  // context first (a refused one sends nothing) and moves the tasks it was
  // doing to review.
  async workerReport(
    workspaceId: string,
    text: string,
    final: boolean,
    finish: FinishPatch = {},
  ): Promise<string> {
    const w = this.host.workspace(workspaceId);
    const projectId = w?.projectLink?.role === "worker" ? w.projectLink.projectId : undefined;
    const lead = projectId ? this.sessions.leadOf(projectId) : undefined;
    if (!w || !projectId || !lead) throw new Error("This session has no project lead");
    this.checkReporting(w);
    // A context too long is refused before anything is sent, to be written
    // shorter; one with nowhere to go does not hold the report back.
    let unwritten = "";
    const notWritten = (e: unknown) =>
      ` The context was not written: ${e instanceof Error ? e.message : String(e)}.`;
    // An isolated worker sees no context to rewrite.
    if (final && finish.context && !w.projectLink?.isolated) {
      let target: Objective | undefined;
      try {
        target = this.contextTarget(projectId, w.id, finish.objectiveId);
      } catch (e) {
        unwritten = notWritten(e);
      }
      if (target && finish.context !== target.context) {
        checkLength("The context", finish.context, LIMITS.context);
      }
      if (target) {
        try {
          await this.objectives.writeObjective(
            projectId,
            { id: target.id, context: finish.context },
            w.id,
          );
        } catch (e) {
          unwritten = notWritten(e);
        }
      }
    }
    // The user may switch it off while the context is written.
    this.checkReporting(w);
    const body = `${final ? "Finished" : "Progress"}:\n\n${text}`;
    this.sessions.deliver(
      lead,
      body,
      { workspaceId: w.id, name: w.name, role: "worker" },
      `[From session "${w.name}" (${w.id})]\n\n${body}`,
    );
    if (final) {
      this.markAnswered(w);
      const doing = (t: { session?: string; state: string }) =>
        t.session === w.id && t.state === "doing";
      this.objectives.rewrite(
        projectId,
        (o) => o.tasks.some(doing),
        (o) => ({
          ...o,
          tasks: o.tasks.map((t) => (doing(t) ? { ...t, state: "review" as const } : t)),
        }),
      );
    }
    return final ? `Reported to the lead.${unwritten}` : "Sent to the lead.";
  }
}
