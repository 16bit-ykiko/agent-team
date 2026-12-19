import * as os from "os";
import * as path from "path";
import {
  AGENT_PRESETS,
  MODEL_OPTIONS,
  effortLevelsForModel,
  type Backend,
} from "../config/presets";
import { resolveWorkspacePath } from "../repo/dirs";
import { gitHead, repositoryRoot } from "../repo/git";
import { checkWorkspaceMembership, onHistoryRecovery } from "../workspace/state";
import type { Workspace } from "../workspace/workspace";
import { ProjectStore, type Project } from "./store";
import type { Stamp } from "./objectives";
import { locate, type IssueModule, type ModuleEntry } from "./issues";
import {
  leadToolset,
  workerToolset,
  type PanelApi,
  type PanelToolset,
  type StartSessionArgs,
} from "./tools";
import { requireProject, type ProjectHost, type ProjectInfo } from "./project-host";
import { sessionState } from "./session-format";
import { ProjectSessions } from "./project-sessions";
import { HistoryTools } from "./history-tools";
import { BoardRegistry } from "./board-registry";
import { WorkerScheduler } from "./worker-scheduler";
import { WorkerReports } from "./worker-reports";
import { ObjectiveFormat } from "./objective-format";
import { ObjectiveService } from "./objective-service";

export type { ProjectHost, ProjectInfo } from "./project-host";
export { START_SPACING_MS, SETTLE_MS, awaitsUser } from "./worker-scheduler";

// A long-lived lead has the whole project in its context.
export const LEAD_MODEL = "agy/gemini-4-neon";

// Two leads can keep answering each other with nobody watching; past this
// many messages between two projects within the window, message_project is
// refused until it calms down.
const PEER_LIMIT = 6;
const PEER_WINDOW_MS = 10 * 60_000;

// Projects: a lead workspace per repository that starts worker sessions
// through the panel tools, keeps the objectives, and talks to other
// projects' leads. Every message between sessions goes through the normal
// send path, shown with its sender (Message.from).
export class ProjectManager {
  private store: ProjectStore;
  private peerLog = new Map<string, number[]>();

  private sessions: ProjectSessions;
  private registry: BoardRegistry;
  private history: HistoryTools;
  private scheduler: WorkerScheduler;
  private reports: WorkerReports;
  private format: ObjectiveFormat;
  private objectives: ObjectiveService;

  constructor(
    private baseDir: string,
    private host: ProjectHost,
  ) {
    this.store = new ProjectStore(baseDir);

    this.sessions = new ProjectSessions(host, this.store);
    this.registry = new BoardRegistry(this.store, host);
    this.history = new HistoryTools(host, this.store, this.sessions);
    this.scheduler = new WorkerScheduler(host, this.store, this.sessions);
    this.format = new ObjectiveFormat(host, this.store, this.registry, this.sessions);
    this.objectives = new ObjectiveService(this.registry, this.sessions, (pid, sid) =>
      this.stamp(pid, sid),
    );
    this.reports = new WorkerReports(host, this.sessions, this.registry, this.objectives);
  }

  get(id: string): Project | undefined {
    return this.store.get(id);
  }

  // Where its board's paths lead: the repository and the notes.
  paths(id: string): { root: string; notesDir: string } | undefined {
    const p = this.store.get(id);
    return p && { root: p.root, notesDir: this.store.notesDir(id) };
  }

  close(): void {
    this.scheduler.close();
    this.registry.close();
  }

  list(): ProjectInfo[] {
    return this.registry.list();
  }

  issueSets(): Record<string, ModuleEntry[]> {
    return this.registry.issueSets();
  }

  workerIdle(w: Workspace): void {
    this.scheduler.workerIdle(w);
  }

  awaitsUser(w: Workspace): boolean {
    return this.scheduler.awaitsUser(w);
  }

  showAwaiting(w: Workspace): void {
    this.scheduler.showAwaiting(w);
  }

  showAllAwaiting(): void {
    this.scheduler.showAllAwaiting();
  }

  takeStartSlot(earliest = 0): number {
    return this.scheduler.takeStartSlot(earliest);
  }

  recheckWorkers(): void {
    this.scheduler.recheckWorkers();
  }

  private enabledModels(): string[] {
    return panelModels(this.host.projectDefaults?.()?.disabled_backends);
  }

  // The model leads, and workers started without one, run on: the
  // configured one where enabled, else LEAD_MODEL if enabled, else the
  // first enabled model; its effort where it has it.
  private defaultModel(): { model: string; effort?: string } {
    const { model, effort } = this.host.projectDefaults?.() ?? {};
    const allowed = this.enabledModels();
    if (model && allowed.includes(model)) {
      return { model, ...(effort && effortLevelsForModel(model).includes(effort) && { effort }) };
    }
    return { model: allowed.includes(LEAD_MODEL) ? LEAD_MODEL : allowed[0] };
  }

  create(name: string, root: string, model?: string): Project {
    const defaults = this.defaultModel();
    model ??= defaults.model;
    if (!this.enabledModels().includes(model)) {
      throw new Error(`Unknown model for a lead: ${model}`);
    }
    const taken = this.store.list().find((p) => p.root === root);
    if (taken) throw new Error(`${root} is already the project "${taken.name}"`);
    const project = this.store.create(name, root);
    let lead: Workspace | undefined;
    try {
      lead = this.host.createWorkspace(`${name} · lead`, root, {
        projectId: project.id,
        role: "lead",
      });
      project.leadWorkspaceId = lead.id;
      this.store.save(project);
      this.registry.issues(project.id);
      const preset = AGENT_PRESETS[0];
      const effort = model === defaults.model ? defaults.effort : undefined;
      this.host.addAgent(lead, "Lead", model, preset.avatar, preset.color, effort);
      this.registry.changed(project.id);
    } catch (e) {
      try {
        if (lead) this.host.removeWorkspace(lead.id);
      } finally {
        this.removeProject(project.id);
      }
      throw e;
    }
    return project;
  }

  // Every folder is part of a project, the one of its repository (a git
  // worktree's is the checkout it was added to); the first workspace there
  // brings the project and its lead into being, named `name` or after the
  // folder. The lead runs nothing until it is written to.
  ensureFor(cwd: string, name?: string): Project {
    const root = repositoryRoot(cwd);
    const project =
      this.store.list().find((p) => p.root === root) ??
      this.create(name?.trim() || path.basename(root) || root, root);
    // Work there again brings an archived project back.
    if (project.archivedAt) this.setArchived(project.id, false);
    return project;
  }

  // Every workspace is a session of its folder's project: those from before
  // projects join theirs (made for them if need be) as archived or live
  // sessions, as they are. A project made only for archived ones starts
  // archived itself.
  adoptAll(): void {
    const byRoot = new Map<string, Workspace[]>();
    const roots = new Map<string, string>();
    for (const w of this.host.workspaces()) {
      const link = w.projectLink;
      if (link) {
        const deleted = this.store.isDeleted(link.projectId);
        if (deleted || (link.role === "worker" && link.unreported)) {
          this.reconcileRestored(w, deleted);
        }
        continue;
      }
      let root = roots.get(w.cwd);
      if (root === undefined) roots.set(w.cwd, (root = repositoryRoot(w.cwd)));
      byRoot.set(root, [...(byRoot.get(root) ?? []), w]);
    }
    for (const [root, list] of byRoot) {
      let project = this.store.list().find((p) => p.root === root);
      if (!project) {
        project = this.create(path.basename(root) || root, root);
        if (list.every((w) => w.isArchived)) this.setArchived(project.id, true);
      }
      for (const w of list) {
        w.projectLink = { projectId: project.id, role: "worker", unreported: true };
        const tools = this.toolsFor(w);
        for (const a of w.agents.values()) a.session.setPanelTools?.(tools);
        this.host.saveWorkspaceNow(w);
      }
      this.registry.changed(project.id);
    }
  }

  private reconcileRestored(w: Workspace, deleted: boolean): void {
    if (!w.messagesLoaded) {
      // The retry timer or a later unarchive can be the first caller to read
      // a repaired or lazily loaded history.
      onHistoryRecovery(this.baseDir, w.id, (messages) => {
        for (const message of messages) delete message.steering;
        w.setMessages(messages);
        this.reconcileRestored(w, deleted);
        messages.splice(0, messages.length, ...w.messages);
        if (deleted) this.host.workspaceChanged(w);
        if (!w.isArchived) this.scheduler.scheduleQueued(w);
      });
      return;
    }
    if (deleted) w.projectLink = undefined;
    if (!this.reports.dropLeadWork(w) && !deleted) return;
    try {
      this.host.saveWorkspaceNow(w);
    } catch (e) {
      console.error(`[projects] ${w.id}: could not save reconciled workspace`, e);
    }
  }

  // A project is archived with its sessions, none of which may be busy, and
  // comes back with its lead; its workers stay archived until opened.
  setArchived(id: string, archived: boolean): void {
    const project = this.require(id);
    const live = this.sessions.members(id).filter((w) => !w.isArchived);
    const busy = live.filter((w) => !w.isIdle);
    if (archived && busy.length) {
      throw new Error(`Still busy: ${busy.map((w) => `"${w.name}"`).join(", ")}; stop them first`);
    }
    project.archivedAt = archived ? Date.now() : null;
    this.store.save(project);
    const lead = this.sessions.leadOf(id);
    if (archived) for (const w of live) this.host.archiveWorkspace(w);
    else if (lead?.isArchived) this.host.restoreWorkspace(lead);
    this.registry.changed(id);
    for (const w of this.sessions.members(id)) this.showAwaiting(w);
  }

  // At startup: an archived project keeps none of its idle sessions live.
  archiveShelved(): void {
    for (const project of this.store.list()) {
      if (!project.archivedAt) continue;
      for (const w of this.sessions.members(project.id)) {
        if (!w.isArchived) this.host.archiveWorkspace(w);
      }
    }
  }

  // An unarchived session: one of an archived project brings the project
  // back; a workspace from before projects joins its folder's.
  restored(w: Workspace): void {
    if (w.projectLink) {
      const id = w.projectLink.projectId;
      if (this.store.get(id)?.archivedAt) this.setArchived(id, false);
      return;
    }
    const project = this.ensureFor(w.cwd);
    w.projectLink = { projectId: project.id, role: "worker", unreported: true };
    const tools = this.toolsFor(w);
    for (const a of w.agents.values()) a.session.setPanelTools?.(tools);
    this.host.saveWorkspaceNow(w);
    this.host.workspaceChanged(w);
  }

  rename(id: string, name: string): void {
    const project = this.require(id);
    const trimmed = name.trim();
    if (!trimmed) throw new Error("A project needs a name");
    project.name = trimmed;
    this.store.save(project);
    const lead = this.sessions.leadOf(id);
    if (lead) {
      lead.name = `${trimmed} · lead`;
      this.host.saveWorkspaceNow(lead);
      this.host.workspaceChanged(lead);
    }
    // The tools' instructions carry the name.
    for (const w of this.sessions.members(id)) {
      const tools = this.toolsFor(w);
      for (const a of w.agents.values()) a.session.setPanelTools?.(tools);
    }
    this.registry.changed(id);
  }

  // Deletes the project with its lead and its memory (objectives, notes).
  // Its worker sessions stay, as plain workspaces.
  delete(id: string): void {
    const project = this.require(id);
    checkWorkspaceMembership(this.baseDir, (wid) => this.host.workspace(wid));
    const members = this.sessions.members(id);
    const leads = members.filter((w) => w.projectLink?.role === "lead");
    if (leads.length !== 1 || leads[0].id !== project.leadWorkspaceId) {
      throw new Error(`Cannot determine the lead of project ${id}`);
    }
    const lead = leads[0];
    const workers = members.filter((w) => w.projectLink?.role === "worker");
    for (const w of workers) {
      this.requireWorkerHistory(w);
    }
    for (const w of workers) {
      const prevLink = w.projectLink;
      w.projectLink = undefined;
      for (const a of w.agents.values()) a.session.setPanelTools?.(null);
      try {
        this.reports.dropLeadWork(w);
        this.host.saveWorkspaceNow(w);
      } catch (e) {
        w.projectLink = prevLink;
        const tools = this.toolsFor(w);
        for (const a of w.agents.values()) a.session.setPanelTools?.(tools);
        throw e;
      }
      this.host.workspaceChanged(w);
    }
    this.host.removeWorkspace(lead.id);
    this.removeProject(id);
    this.host.broadcast({ type: "project_deleted", projectId: id });
  }

  private requireWorkerHistory(w: Workspace): void {
    if (!w.messagesLoaded && !this.host.loadWorkspace(w)) {
      throw new Error(`"${w.name}" cannot be loaded`);
    }
  }

  private removeProject(id: string): void {
    this.registry.dispose(id);
    this.store.remove(id);
  }

  // A worker session is being deleted: the objectives stop pointing at it,
  // and what it was doing goes back to todo. Never fails the delete itself.
  forget(workspace: Workspace): void {
    const id = workspace.projectLink?.projectId;
    if (!id || !this.store.get(id)) return;
    this.objectives.rewrite(
      id,
      (o) => o.sessions.includes(workspace.id) || o.tasks.some((t) => t.session === workspace.id),
      (o) => ({
        ...o,
        sessions: o.sessions.filter((s) => s !== workspace.id),
        tasks: o.tasks.map((t) =>
          t.session === workspace.id
            ? { ...t, session: undefined, state: t.state === "doing" ? ("todo" as const) : t.state }
            : t,
        ),
      }),
    );
  }

  // When a text is written, and the commit of its writer's folder: a
  // worker's, or the repository for the lead.
  private async stamp(projectId: string, sessionId?: string): Promise<Stamp> {
    const root = this.require(projectId).root;
    const commit = await gitHead((sessionId && this.host.workspace(sessionId)?.cwd) || root);
    return { at: Date.now(), ...(commit && { commit }) };
  }

  // What a lead may start workers on, its default first.
  private workerModels(): string[] {
    const first = this.defaultModel().model;
    return [first, ...this.enabledModels().filter((m) => m !== first)];
  }

  // The tools a project workspace's agents get: the lead's or a worker's.
  toolsFor(workspace: Workspace): PanelToolset | null {
    const link = workspace.projectLink;
    const project = link && this.store.get(link.projectId);
    // On restore the server schedules retries after attaching tools, before adoptAll.
    if (link && (link.unreported || (!project && this.store.isDeleted(link.projectId)))) {
      workspace.dropLeadRetries();
    }
    if (!link || !project) return null;
    return link.role === "lead"
      ? leadToolset(this.api, project, this.store.notesDir(project.id), this.workerModels())
      : workerToolset(
          this.api,
          workspace.id,
          project,
          this.store.notesDir(project.id),
          link.isolated === true,
          link.unreported === true,
        );
  }

  // The user switches whether a worker session reports to the lead. One
  // that stops loses what the lead had queued for it.
  setReporting(workspaceId: string, reports: boolean): void {
    const w = this.host.workspace(workspaceId);
    const link = w?.projectLink;
    if (!w || link?.role !== "worker")
      throw new Error("Only a project's sessions report to its lead");
    if (!reports === (link.unreported === true)) return;
    if (!reports) {
      this.requireWorkerHistory(w);
      if (w.projectLink !== link) return;
    }
    const { unreported: _, ...rest } = link;
    w.projectLink = reports ? rest : { ...rest, unreported: true };
    // What a running turn already took stays: the switch stops nothing.
    // The board no longer says it works on the lead's tasks.
    if (!reports) {
      this.reports.dropLeadWork(w, false);
      this.forget(w);
    }
    const tools = this.toolsFor(w);
    for (const a of w.agents.values()) a.session.setPanelTools?.(tools);
    this.host.saveWorkspaceNow(w);
    this.host.workspaceChanged(w);
    this.registry.changed(link.projectId);
  }

  private require(id: string): Project {
    return requireProject(this.store, id);
  }

  private startSession(projectId: string, a: StartSessionArgs): string {
    const project = this.require(projectId);
    const input =
      a.cwd === "~" || a.cwd.startsWith("~/") ? path.join(os.homedir(), a.cwd.slice(1)) : a.cwd;
    const cwd = resolveWorkspacePath(path.resolve(project.root, input));
    if (!cwd) {
      throw new Error(
        `Not a directory: ${a.cwd}. Create it first (a worktree: git -C ${project.root} worktree add <path> -b <branch>).`,
      );
    }
    const models = this.workerModels();
    if (a.model && !models.includes(a.model)) {
      throw new Error(`Unknown model ${a.model}; one of: ${models.join(", ")}`);
    }
    const defaults = this.defaultModel();
    const model = a.model ?? defaults.model;
    const levels = effortLevelsForModel(model);
    if (a.effort && !levels.includes(a.effort)) {
      throw new Error(
        levels.length
          ? `${model} has no effort ${a.effort}; one of: ${levels.join(", ")}`
          : `${model} takes no effort level`,
      );
    }
    const objective = a.objectiveId ? this.registry.objective(projectId, a.objectiveId) : undefined;
    if (objective?.archived) throw new Error(`${objective.id} is in the archive: read-only`);
    if (objective?.status === "dropped") {
      throw new Error(`${objective.id} is dropped: make it active first`);
    }
    if (a.taskId && !objective) throw new Error("task_id needs objective_id");
    if (a.taskId && !objective!.tasks.some((t) => t.id === a.taskId)) {
      throw new Error(`No task ${a.taskId} in ${objective!.id}`);
    }

    const effort = a.effort ?? (model === defaults.model ? defaults.effort : undefined);
    const preset = AGENT_PRESETS[this.sessions.workers(projectId).length % AGENT_PRESETS.length];
    const w = this.host.createWorkspace(a.title, cwd, {
      projectId,
      role: "worker",
      ...(a.isolated && { isolated: true }),
    });
    try {
      this.host.addAgent(w, preset.name, model, preset.avatar, preset.color, effort);
      if (objective) {
        this.objectives.saveObjective(projectId, {
          ...objective,
          sessions: [...objective.sessions, w.id],
          tasks: objective.tasks.map((t) =>
            t.id === a.taskId
              ? { ...t, session: w.id, state: t.state === "todo" ? ("doing" as const) : t.state }
              : t,
          ),
        });
      }
    } catch (e) {
      this.host.removeWorkspace(w.id);
      throw e;
    }
    const delay = this.scheduler.spaceStart(w);
    this.sessions.deliver(w, a.task, ...this.sessions.fromLead(projectId, a.task));
    const started = `Started session ${w.id} ("${a.title}") in ${cwd} on ${model}.`;
    return delay === 0
      ? started
      : `${started} Its task goes out in ${Math.ceil(delay / 1000)} s: starts are spaced out.`;
  }

  private listProjects(projectId: string): string {
    const others = this.store.list().filter((p) => p.id !== projectId);
    if (others.length === 0) return "(no other projects)";
    return others
      .map((p) => {
        const lead = this.sessions.leadOf(p.id);
        return `- ${p.id} "${p.name}" — ${p.root} — lead ${lead ? sessionState(lead) : "missing"}${p.archivedAt ? " — archived" : ""}`;
      })
      .join("\n");
  }

  private messageProject(projectId: string, targetId: string, text: string): string {
    if (targetId === projectId) throw new Error("That is this project; use message_session");
    const self = this.require(projectId);
    const other = this.require(targetId);
    const lead = this.sessions.leadOf(targetId);
    if (!lead) throw new Error(`Project "${other.name}" has no lead`);
    const pair = [projectId, targetId].sort().join(" ");
    const now = Date.now();
    const recent = (this.peerLog.get(pair) ?? []).filter((t) => now - t < PEER_WINDOW_MS);
    if (recent.length >= PEER_LIMIT) {
      throw new Error(
        `${recent.length} messages with "${other.name}" in the last ${PEER_WINDOW_MS / 60_000} minutes; stop here and tell the user`,
      );
    }
    this.sessions.deliver(
      lead,
      text,
      {
        workspaceId: this.sessions.leadOf(projectId)?.id ?? "",
        name: self.name,
        role: "peer",
        projectId,
      },
      `[From the lead of project "${self.name}" (${projectId}). If they ask for something, answer with message_project; otherwise no reply is needed.]\n\n${text}`,
    );
    this.peerLog.set(pair, [...recent, now]);
    return `Sent to the lead of "${other.name}". An answer, if any, arrives later as a message from that project.`;
  }

  private api: PanelApi = {
    projectStatus: (pid) => this.format.status(pid),
    startSession: (pid, a) => this.startSession(pid, a),
    readSession: (pid, sid, count, around, tools, start) =>
      this.history.readSession(pid, sid, count, around, tools, start),
    searchHistory: (pid, a) => this.history.searchHistory(pid, a),
    readEntry: (pid, entry, from, count, fromChar) =>
      this.history.readEntry(pid, entry, from, count, fromChar),
    queryHistory: (pid, query, project) => this.history.queryHistory(pid, query, project),
    messageSession: (pid, sid, text) => {
      const w = this.sessions.managed(pid, sid);
      const delay = this.scheduler.spaceStart(w);
      const outcome = this.sessions.deliver(w, text, ...this.sessions.fromLead(pid, text));
      if (delay > 0) {
        return `Sent to "${w.name}"; it goes out in ${Math.ceil(delay / 1000)} s: starts are spaced out.`;
      }
      const note =
        outcome === "queued"
          ? " (queued: it is busy)"
          : outcome === "steered"
            ? " (it is working: the message goes into its running turn)"
            : "";
      return `Sent to "${w.name}"${note}.`;
    },
    stopSession: (pid, sid) => {
      const w = this.sessions.managed(pid, sid);
      this.reports.dropQueuedFromLead(w);
      this.reports.markAnswered(w);
      w.abortAll();
      this.host.persistWorkspace(w);
      return `Stopped "${w.name}".`;
    },
    archiveSession: (pid, sid) => {
      const w = this.sessions.managed(pid, sid);
      if (w.isArchived) return `"${w.name}" is already archived.`;
      if (!this.host.archiveWorkspace(w)) {
        throw new Error(`"${w.name}" is still working or has queued messages; stop it first`);
      }
      return `Archived "${w.name}".`;
    },
    listObjectives: (pid, filter) => {
      this.require(pid);
      return this.format.listObjectives(pid, filter);
    },
    readObjective: (pid, id) => {
      this.require(pid);
      return this.format.readObjective(pid, id);
    },
    currentTask: (wid, oid) => this.format.currentTask(wid, oid),
    writeObjective: (pid, patch, sid) => {
      this.require(pid);
      return this.objectives.writeObjective(
        pid,
        patch,
        sid === undefined ? undefined : this.sessions.managed(pid, sid),
      );
    },
    addItems: (pid, oid, tasks, decisions) => {
      this.require(pid);
      return this.objectives.addItems(pid, oid, tasks, decisions);
    },
    updateItem: (pid, oid, itemId, patch, sid) => {
      this.require(pid);
      return this.objectives.updateItem(pid, oid, itemId, patch, sid);
    },
    deleteObjective: (pid, id) => {
      this.require(pid);
      const said = this.format.describeObjective(pid, id, () => "", false);
      return this.objectives.deleteObjective(pid, id, said);
    },
    listIssues: (pid, filter) => this.registry.issueBoard(pid).list(filter),
    readIssue: async (pid, t) => {
      // The commits of the issues the read shows, counted first.
      const modules = this.registry
        .issues(pid)
        .list()
        .filter((m): m is IssueModule => !("error" in m));
      const shown = t.id
        ? [locate(modules).byId.get(t.id)?.issue]
        : modules
            .filter((m) => m.id === t.module)
            .flatMap((m) =>
              t.group === undefined
                ? [...m.issues, ...m.groups.flatMap((g) => g.issues)]
                : (m.groups.find((g) => g.id === t.group)?.issues ?? []),
            );
      const age = await this.format.ages(
        pid,
        shown.map((x) => x?.commit),
      );
      return this.registry
        .issueBoard(pid)
        .read(t.id, t.module, t.group, (x) => age(x.written, x.commit));
    },
    writeIssues: async (pid, patches, sid) => {
      this.require(pid);
      const worker = sid === undefined ? undefined : this.sessions.managed(pid, sid);
      const stamp = await this.stamp(pid, sid);
      if (worker) this.sessions.checkReporting(worker, pid);
      return this.registry.changingIssues(pid, (b) => b.write(patches, stamp));
    },
    writeIssueGroup: (pid, patch) => this.registry.changingIssues(pid, (b) => b.writeGroup(patch)),
    closeIssues: (pid, ids, fixedBy) =>
      this.registry.changingIssues(pid, (b) => b.close(ids, fixedBy)),
    listProjects: (pid) => {
      this.require(pid);
      return this.listProjects(pid);
    },
    messageProject: (pid, target, text) => this.messageProject(pid, target, text),
    workerReport: (wsId, text, final, finish) =>
      this.reports.workerReport(wsId, text, final, finish),
    checkReporting: (wsId) => this.sessions.checkReporting(this.host.workspace(wsId)),
  };
}

// Match the UI model picker's backend order so leads see active backends first.
const BACKEND_ORDER: readonly Backend[] = ["agy", "codex", "claude", "cursor"];

// The models a project's lead and the workers it starts may run on: every
// backend's session takes the panel's tools. Ordered agy → codex → claude →
// cursor, with any configured disabled_backends omitted (unless all would be
// excluded).
function panelModels(disabledBackends?: readonly string[]): string[] {
  const disabled = new Set((disabledBackends ?? []).map((b) => b.toLowerCase()));
  const ordered = [...MODEL_OPTIONS].sort(
    (a, b) => BACKEND_ORDER.indexOf(a.backend) - BACKEND_ORDER.indexOf(b.backend),
  );
  const allowed = ordered.filter((m) => !disabled.has(m.backend));
  return (allowed.length > 0 ? allowed : ordered).map((m) => m.id);
}
