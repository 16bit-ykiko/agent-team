import type { MessageOrigin, Workspace } from "../workspace/workspace";
import type { ProjectStore } from "./store";
import type { ProjectHost } from "./project-host";

export class ProjectSessions {
  constructor(
    private host: Pick<
      ProjectHost,
      "workspaces" | "workspace" | "persistWorkspace" | "restoreWorkspace"
    >,
    private store: Pick<ProjectStore, "get">,
  ) {}

  members(id: string): Workspace[] {
    return [...this.host.workspaces()].filter((w) => w.projectLink?.projectId === id);
  }

  workers(id: string): Workspace[] {
    return this.members(id).filter((w) => w.projectLink?.role === "worker");
  }

  leadOf(id: string): Workspace | undefined {
    const leadId = this.store.get(id)?.leadWorkspaceId;
    return leadId ? this.host.workspace(leadId) : undefined;
  }

  private session(projectId: string, sessionId: string): Workspace {
    const w = this.host.workspace(sessionId);
    if (!w || w.projectLink?.projectId !== projectId || w.projectLink.role !== "worker") {
      throw new Error(`No session ${sessionId} in this project`);
    }
    return w;
  }

  // A session the lead may send work to, stop or archive.
  managed(projectId: string, sessionId: string): Workspace {
    const w = this.session(projectId, sessionId);
    if (w.projectLink?.unreported) {
      throw new Error(
        `"${w.name}" does not report to the lead: it is the user's own session, not yours to message, stop or archive`,
      );
    }
    return w;
  }

  checkReporting(w: Workspace | undefined, projectId = w?.projectLink?.projectId): void {
    if (
      !w ||
      this.host.workspace(w.id) !== w ||
      w.projectLink?.role !== "worker" ||
      w.projectLink.projectId !== projectId
    ) {
      throw new Error("This session no longer belongs to the project");
    }
    if (w.projectLink.unreported) {
      throw new Error(
        "This session does not report to the lead: the user switched that off. Tell the user here instead.",
      );
    }
  }

  // `text` is what the panel shows, `prompt` what the model reads. Throws
  // when the target cannot take it, so the tool reports the failure.
  deliver(
    target: Workspace,
    text: string,
    from: MessageOrigin,
    prompt: string,
  ): "sent" | "queued" | "steered" {
    if (target.agents.size === 0) throw new Error(`"${target.name}" has no agent`);
    if (!this.host.restoreWorkspace(target)) throw new Error(`"${target.name}" cannot be loaded`);
    const outcome = target.deliver(text, from, prompt);
    this.host.persistWorkspace(target);
    return outcome;
  }

  fromLead(projectId: string, text: string): [MessageOrigin, string] {
    const origin: MessageOrigin = {
      workspaceId: this.leadOf(projectId)?.id ?? "",
      name: "lead",
      role: "lead",
    };
    return [origin, `[From the project lead]\n\n${text}`];
  }
}
