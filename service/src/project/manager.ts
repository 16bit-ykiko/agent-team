import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  AGENT_PRESETS,
  MODEL_OPTIONS,
  effortLevelsForModel,
  type Backend,
} from "../config/presets";
import { resolveWorkspacePath } from "../repo/dirs";
import { gitCommitsSince, gitHead, gitStatus, gitWorktrees, repositoryRoot } from "../repo/git";
import type { EntryInfo, EntryKind, SessionRow, SqlValue } from "../workspace/history-index";
import type { HistoryService } from "../workspace/history-service";
import {
  originLabel,
  type Message,
  type MessageOrigin,
  type ProjectLink,
  type Workspace,
} from "../workspace/workspace";
import { ProjectStore, type Project } from "./store";
import {
  LIMITS,
  OBJECTIVE_STATUSES,
  ObjectiveStore,
  checkId,
  checkLength,
  checkTask,
  dependencies,
  cycleThrough,
  isTombstone,
  type BrokenObjective,
  type Objective,
  type Stamp,
  type Task,
} from "./objectives";
import { IssueStore, locate, type IssueModule, type ModuleEntry } from "./issues";
import { IssueBoard } from "./issue-board";
import {
  leadToolset,
  workerToolset,
  type FinishPatch,
  type ItemPatch,
  type ObjectivePatch,
  type PanelApi,
  type HistorySearch,
  type PanelToolset,
  type StartSessionArgs,
} from "./tools";

// Of the history tools' output: characters per line and in all of
// read_entry, per cell of query_history; rows of query_history; entries per
// message of read_session.
const LINE_CAP = 4000;
const OUTPUT_CAP = 60_000;
const CELL_CAP = 1000;
const SQL_ROWS = 200;
const ENTRIES_SHOWN = 60;
// Open issues read_objective lists, and current_task.
const ISSUES_SHOWN = 30;
const TASK_ISSUES_SHOWN = 10;
// Commits whose distance from HEAD one read counts; past them a text shows
// its commit only.
const AGES_COUNTED = 40;

// A long-lived lead has the whole project in its context.
export const LEAD_MODEL = "agy/gemini-4-neon";

// A lead asked to start everything at once must not spawn a burst of CLI
// sessions on the user's account: worker tasks go out this far apart.
export const START_SPACING_MS = 15_000;

// A worker has had nothing to run for this long before the lead is told it
// went idle without reporting: a finished background task starts the turn
// that reads its output a second or two after the task is gone.
export const SETTLE_MS = 15_000;

// Two leads can keep answering each other with nobody watching; past this
// many messages between two projects within the window, message_project is
// refused until it calms down.
const PEER_LIMIT = 6;
const PEER_WINDOW_MS = 10 * 60_000;

// What the manager needs from the server that owns the workspaces.
export interface ProjectHost {
  workspaces(): Iterable<Workspace>;
  workspace(id: string): Workspace | undefined;
  createWorkspace(name: string, cwd: string, link: ProjectLink): Workspace;
  addAgent(
    workspace: Workspace,
    name: string,
    model: string,
    avatar: string,
    color: string,
    effort?: string,
  ): void;
  // config.toml's [projects]: the model and effort leads default to, and any
  // disabled backends excluded from project leads / start_session.
  projectDefaults?(): { model?: string; effort?: string; disabled_backends?: string[] };
  // Deletes a workspace without the project bookkeeping of a user delete.
  removeWorkspace(id: string): void;
  // False when the workspace is still busy.
  archiveWorkspace(workspace: Workspace): boolean;
  // Unarchives and loads the history; false when it cannot be read.
  restoreWorkspace(workspace: Workspace): boolean;
  loadWorkspace(workspace: Workspace): boolean;
  history: HistoryService;
  persistWorkspace(workspace: Workspace): void;
  // Right away: a shutdown drops pending debounced saves of unloaded
  // (archived) workspaces.
  saveWorkspaceNow(workspace: Workspace): void;
  // Its name or project link changed.
  workspaceChanged(workspace: Workspace): void;
  broadcast(msg: unknown): void;
}

export type ProjectInfo = Project & { objectives: Array<Objective | BrokenObjective> };

// Projects: a lead workspace per repository that starts worker sessions
// through the panel tools, keeps the objectives, and talks to other
// projects' leads. Every message between sessions goes through the normal
// send path, shown with its sender (Message.from).
export class ProjectManager {
  private store: ProjectStore;
  // Times handed out by takeStartSlot that are not long past.
  private slots: number[] = [];
  private peerLog = new Map<string, number[]>();
  private timers = new Set<ReturnType<typeof setTimeout>>();
  private boards = new Map<string, ObjectiveStore>();
  private issueStores = new Map<string, IssueStore>();
  private settling = new Map<string, ReturnType<typeof setTimeout>>();
  private carrying = new Set<string>();
  private awaiting = new Set<string>();
  private closed = false;

  constructor(
    baseDir: string,
    private host: ProjectHost,
  ) {
    this.store = new ProjectStore(baseDir);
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
    this.closed = true;
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    this.settling.clear();
    for (const b of this.boards.values()) b.close();
    this.boards.clear();
    for (const s of this.issueStores.values()) s.close();
    this.issueStores.clear();
  }

  list(): ProjectInfo[] {
    return this.store.list().map((p) => ({ ...p, objectives: this.board(p.id).list() }));
  }

  // Each project's issues, for a client that connects; those with none are
  // left out.
  issueSets(): Record<string, ModuleEntry[]> {
    const out: Record<string, ModuleEntry[]> = {};
    for (const p of this.store.list()) {
      // A connect must never fail over one project's files.
      try {
        const modules = this.issues(p.id).list();
        if (modules.length) out[p.id] = modules;
      } catch (e) {
        console.error(`[projects] ${p.id}: issues not read`, e);
      }
    }
    return out;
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
      this.issues(project.id);
      const preset = AGENT_PRESETS[0];
      const effort = model === defaults.model ? defaults.effort : undefined;
      this.host.addAgent(lead, "Lead", model, preset.avatar, preset.color, effort);
    } catch (e) {
      try {
        if (lead) this.host.removeWorkspace(lead.id);
      } finally {
        this.removeProject(project.id);
      }
      throw e;
    }
    this.changed(project.id);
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
      if (w.projectLink) continue;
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
      this.changed(project.id);
    }
  }

  // A project is archived with its sessions, none of which may be busy, and
  // comes back with its lead; its workers stay archived until opened.
  setArchived(id: string, archived: boolean): void {
    const project = this.require(id);
    const live = this.members(id).filter((w) => !w.isArchived);
    const busy = live.filter((w) => !w.isIdle);
    if (archived && busy.length) {
      throw new Error(`Still busy: ${busy.map((w) => `"${w.name}"`).join(", ")}; stop them first`);
    }
    project.archivedAt = archived ? Date.now() : null;
    this.store.save(project);
    const lead = this.leadOf(id);
    if (archived) for (const w of live) this.host.archiveWorkspace(w);
    else if (lead?.isArchived) this.host.restoreWorkspace(lead);
    this.changed(id);
    for (const w of this.members(id)) this.showAwaiting(w);
  }

  // At startup: an archived project keeps none of its idle sessions live.
  archiveShelved(): void {
    for (const project of this.store.list()) {
      if (!project.archivedAt) continue;
      for (const w of this.members(project.id)) {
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
    const lead = this.leadOf(id);
    if (lead) {
      lead.name = `${trimmed} · lead`;
      this.host.saveWorkspaceNow(lead);
      this.host.workspaceChanged(lead);
    }
    // The tools' instructions carry the name.
    for (const w of this.members(id)) {
      const tools = this.toolsFor(w);
      for (const a of w.agents.values()) a.session.setPanelTools?.(tools);
    }
    this.changed(id);
  }

  // Deletes the project with its lead and its memory (objectives, notes).
  // Its worker sessions stay, as plain workspaces.
  delete(id: string): void {
    this.require(id);
    for (const w of this.members(id)) {
      if (w.projectLink?.role === "lead") {
        this.host.removeWorkspace(w.id);
        continue;
      }
      w.projectLink = undefined;
      for (const a of w.agents.values()) a.session.setPanelTools?.(null);
      this.dropQueuedFromLead(w);
      w.dropLeadRetries();
      this.markAnswered(w);
      this.host.saveWorkspaceNow(w);
      this.host.workspaceChanged(w);
    }
    this.removeProject(id);
    this.host.broadcast({ type: "project_deleted", projectId: id });
  }

  private removeProject(id: string): void {
    this.boards.get(id)?.close();
    this.boards.delete(id);
    this.issueStores.get(id)?.close();
    this.issueStores.delete(id);
    this.store.remove(id);
  }

  // A worker session is being deleted: the objectives stop pointing at it,
  // and what it was doing goes back to todo. Never fails the delete itself.
  forget(workspace: Workspace): void {
    const id = workspace.projectLink?.projectId;
    if (!id || !this.store.get(id)) return;
    this.rewrite(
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

  // Applies `change` to every objective on the board `match` picks, each
  // read fresh from disk right before it is written; one that fails is
  // logged and skipped. Returns the ids written.
  private rewrite(
    projectId: string,
    match: (o: Objective) => boolean,
    change: (o: Objective) => Objective,
  ): string[] {
    const board = this.board(projectId);
    const written: string[] = [];
    for (const listed of this.objectives(projectId)) {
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
    if (written.length) this.changed(projectId);
    return written;
  }

  // The project's objectives, watched so hand edits reach the board too.
  private board(id: string): ObjectiveStore {
    let board = this.boards.get(id);
    if (!board) {
      if (this.closed) throw new Error("The server is shutting down");
      // A tool that awaited while its project was deleted must not bring
      // the project's folder back.
      this.require(id);
      board = new ObjectiveStore(this.store.objectivesDir(id));
      board.watch(() => this.changed(id));
      this.boards.set(id, board);
    }
    return board;
  }

  // The project's issues, watched like its objectives; they go to the
  // clients in messages of their own.
  private issues(id: string): IssueStore {
    let issues = this.issueStores.get(id);
    if (!issues) {
      if (this.closed) throw new Error("The server is shutting down");
      this.require(id);
      issues = new IssueStore(this.store.issuesDir(id));
      issues.watch(() => this.issuesChanged(id));
      this.issueStores.set(id, issues);
    }
    return issues;
  }

  private issueBoard(id: string): IssueBoard {
    this.require(id);
    return new IssueBoard(this.issues(id), () => this.objectives(id));
  }

  // When a text is written, and the commit of its writer's folder: a
  // worker's, or the repository for the lead.
  private async stamp(projectId: string, sessionId?: string): Promise<Stamp> {
    const root = this.require(projectId).root;
    const commit = await gitHead((sessionId && this.host.workspace(sessionId)?.cwd) || root);
    return { at: Date.now(), ...(commit && { commit }) };
  }

  // How old texts are, "" for one that does not say: how long ago it was
  // written, and how many commits the repository's checkout has had since
  // its commit (`commits`: the ones to be shown).
  private async ages(
    projectId: string,
    commits: Array<string | undefined>,
  ): Promise<(at?: number, commit?: string) => string> {
    const root = this.require(projectId).root;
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

  // The clients hear of it even when a write failed halfway.
  private changingIssues(id: string, change: (board: IssueBoard) => string): string {
    const board = this.issueBoard(id);
    try {
      return change(board);
    } finally {
      this.issuesChanged(id);
    }
  }

  private issuesChanged(id: string): void {
    if (!this.store.get(id)) return;
    this.host.broadcast({ type: "project_issues", projectId: id, modules: this.issues(id).list() });
  }

  private objectives(id: string): Objective[] {
    return this.board(id)
      .list()
      .filter((o): o is Objective => !("error" in o));
  }

  private objective(projectId: string, id: string): Objective {
    checkId(id);
    const o = this.board(projectId).get(id);
    if (!o) throw new Error(`No objective ${id}`);
    return o;
  }

  // The archive is read and deleted, never written.
  private saveObjective(projectId: string, o: Objective): void {
    if (o.archived) throw new Error(`${o.id} is in the archive: read-only`);
    this.board(projectId).write({ ...o, updatedAt: Date.now() });
    this.changed(projectId);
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
    const { unreported: _, ...rest } = link;
    w.projectLink = reports ? rest : { ...rest, unreported: true };
    // What a running turn already took stays: the switch stops nothing.
    // The board no longer says it works on the lead's tasks.
    if (!reports) {
      this.dropQueuedFromLead(w, false);
      w.dropLeadRetries();
      this.markAnswered(w);
      this.forget(w);
    }
    const tools = this.toolsFor(w);
    for (const a of w.agents.values()) a.session.setPanelTools?.(tools);
    this.host.saveWorkspaceNow(w);
    this.host.workspaceChanged(w);
    this.changed(link.projectId);
  }

  // A worker's turn ended or its agent went idle: the check waits until it
  // has stayed so for SETTLE_MS.
  workerIdle(w: Workspace): void {
    if (w.projectLink?.role !== "worker") return;
    this.showAwaiting(w);
    this.settleAfter(w, SETTLE_MS);
  }

  // Whether the clients are to show the worker as waiting for the user,
  // noted as what they were all last sent: only for what goes to all of
  // them (see showAllAwaiting for one that connects).
  awaitsUser(w: Workspace): boolean {
    const awaits = this.waits(w);
    if (awaits) this.awaiting.add(w.id);
    else this.awaiting.delete(w.id);
    return awaits;
  }

  // Tells the clients when it changed.
  showAwaiting(w: Workspace): void {
    if (this.waits(w) !== this.awaiting.has(w.id)) this.host.workspaceChanged(w);
  }

  // Before a client that connects gets the list: the others are told first
  // what changed unseen (a stop, an archive), so all hold the same.
  showAllAwaiting(): void {
    for (const w of this.host.workspaces()) {
      if (w.projectLink?.role === "worker") this.showAwaiting(w);
    }
  }

  private waits(w: Workspace): boolean {
    const link = w.projectLink;
    return !!link && !this.store.get(link.projectId)?.archivedAt && awaitsUser(w);
  }

  // After a restart: workers that still owe their lead a word (a turn the
  // restart cut off, a notice that was still waiting) are checked again,
  // spaced out like starts so the leads do not all wake at once.
  recheckWorkers(): void {
    let delay = SETTLE_MS;
    for (const w of this.host.workspaces()) {
      const link = w.projectLink;
      if (link?.role !== "worker" || link.unreported || w.isArchived) continue;
      const lead = this.leadOf(link.projectId);
      const messages = w.getMessages();
      const owed = w
        .lastDelivered()
        .some((d) => fromLead(asked(messages, d.input), lead) && !d.answered);
      if (!owed) continue;
      this.settleAfter(w, delay);
      delay += START_SPACING_MS;
    }
  }

  // The first time `earliest` ms from now or later that is START_SPACING_MS
  // clear of every other start: worker tasks, the lead's messages that wake
  // a worker, rate-limit retries and a restart's queued messages each take
  // one, so no two sessions start together. Returns its delay.
  takeStartSlot(earliest = 0): number {
    const now = Date.now();
    this.slots = this.slots.filter((t) => t > now - START_SPACING_MS).sort((a, b) => a - b);
    let at = now + earliest;
    for (const t of this.slots) {
      if (at <= t - START_SPACING_MS) break;
      if (at < t + START_SPACING_MS) at = t + START_SPACING_MS;
    }
    this.slots.push(at);
    return at - now;
  }

  private settleAfter(w: Workspace, ms: number): void {
    const pending = this.settling.get(w.id);
    if (pending) {
      clearTimeout(pending);
      this.timers.delete(pending);
    }
    const t = this.later(ms, () => {
      this.settling.delete(w.id);
      this.tellIfSilent(w.id);
      this.showAwaiting(w);
    });
    if (t) this.settling.set(w.id, t);
  }

  // A worker the lead sent something went quiet without reporting on it. A
  // turn a restart cut off, the panel tells it to carry on. The lead hears
  // it once, with how the turn ended and the last reply, when it failed or
  // when it answered a later message of the lead's. A task that ended in a
  // question waits for the user, as do the turns the user took over or
  // stopped.
  private tellIfSilent(workspaceId: string): void {
    const w = this.host.workspace(workspaceId);
    const link = w?.projectLink;
    if (!w || link?.role !== "worker" || link.unreported || w.isArchived) return;
    if (!w.messagesLoaded || !w.isQuiet) return;
    const project = this.store.get(link.projectId);
    const lead = this.leadOf(link.projectId);
    if (!project || project.archivedAt || !lead || lead.isArchived) return;
    const messages = w.getMessages();
    const task = taskOf(messages);
    for (const { input: got, replies, stopped, answered, since } of w.lastDelivered()) {
      const input = asked(messages, got);
      if (!fromLead(input, lead) || answered) continue;
      const last = replies[replies.length - 1];
      const failed = last?.status === "error";
      if (since || stopped === "user" || (input.id === task?.id && !stopped && !failed)) {
        w.markAnswered(got.id);
        this.host.persistWorkspace(w);
        continue;
      }
      // Carried on once already: someone has to look at what keeps cutting it.
      if (stopped === "restart" && got.from?.role !== "panel") {
        this.carryOn(w, got);
        continue;
      }
      const error = last?.events?.filter((e) => e.kind === "error").pop();
      const text = replies
        .map((m) =>
          (m.content.endsWith(INTERRUPTED)
            ? m.content.slice(0, -INTERRUPTED.length)
            : m.content
          ).trim(),
        )
        .filter(Boolean)
        .pop();
      const how =
        stopped === "restart"
          ? "a server restart cut it off again after it carried on"
          : failed
            ? `its turn failed: ${oneLine(error?.content ?? "", 500)}`
            : "its turn ended";
      const body = [
        `No report on your message "${oneLine(input.content, 80)}" (${how}).`,
        text ? `Its last reply:\n\n${text.length > 1500 ? `…${text.slice(-1500)}` : text}` : "",
      ]
        .filter(Boolean)
        .join("\n\n");
      this.deliver(
        lead,
        body,
        { workspaceId: w.id, name: w.name, role: "panel" },
        `[From the panel, about session "${w.name}" (${w.id}). Act on it if there is something to do; no reply to the session is needed.]\n\n${body}`,
      );
      w.markAnswered(got.id);
      this.host.persistWorkspace(w);
    }
  }

  // A turn on what the lead sent that a server restart cut off goes on
  // without the lead, in a start slot of its own; what comes of it counts as
  // the answer to that. Not if the user wrote to the worker meanwhile.
  private carryOn(w: Workspace, cut: { id: string }): void {
    if (this.carrying.has(w.id)) return;
    const delay = this.takeStartSlot();
    if (delay === 0) return this.carryOnNow(w, cut);
    this.carrying.add(w.id);
    const t = this.later(delay, () => {
      this.carrying.delete(w.id);
      this.carryOnNow(w, cut);
    });
    if (!t) this.carrying.delete(w.id);
  }

  private carryOnNow(w: Workspace, cut: { id: string }): void {
    if (this.host.workspace(w.id) !== w || w.isArchived || !w.isQuiet) return;
    const d = w.lastDelivered().find((x) => x.input.id === cut.id);
    if (!d || d.since || d.answered) return;
    w.markAnswered(cut.id);
    const text = "A server restart cut your turn off. Carry on where you left off.";
    this.deliver(
      w,
      text,
      { workspaceId: w.id, name: w.name, role: "panel" },
      `[From the panel] ${text}`,
    );
  }

  private markAnswered(w: Workspace): void {
    for (const { input } of w.lastDelivered()) {
      if (input.from?.role === "lead" || input.from?.role === "panel") w.markAnswered(input.id);
    }
    this.host.persistWorkspace(w);
  }

  // What the lead said that has not run yet (a task still waiting for its
  // start slot, follow-ups queued behind a turn or steered into it unread),
  // and the panel's word to carry on.
  private dropQueuedFromLead(w: Workspace, evenSteered = true): void {
    const queued = w.messages.filter(
      (m) => m.status === "queued" && (m.from?.role === "lead" || m.from?.role === "panel"),
    );
    for (const m of queued) {
      if (w.cancelQueued(m.id, evenSteered)) {
        this.host.broadcast({ type: "message_removed", workspaceId: w.id, messageId: m.id });
      }
    }
  }

  // A throw in a timer would take the server down.
  private later(ms: number, fn: () => void): ReturnType<typeof setTimeout> | undefined {
    if (this.closed) return undefined;
    const t = setTimeout(() => {
      this.timers.delete(t);
      try {
        fn();
      } catch (e) {
        console.error("[projects]", e);
      }
    }, ms);
    this.timers.add(t);
    return t;
  }

  private changed(id: string): void {
    const project = this.store.get(id);
    if (!project) return;
    this.host.broadcast({
      type: "project_updated",
      project: { ...project, objectives: this.board(id).list() },
    });
  }

  private require(id: string): Project {
    const project = this.store.get(id);
    if (!project) throw new Error(`No project ${id}`);
    return project;
  }

  private members(id: string): Workspace[] {
    return [...this.host.workspaces()].filter((w) => w.projectLink?.projectId === id);
  }

  private workers(id: string): Workspace[] {
    return this.members(id).filter((w) => w.projectLink?.role === "worker");
  }

  private leadOf(id: string): Workspace | undefined {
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

  private checkReporting(w: Workspace | undefined): void {
    if (w?.projectLink?.unreported) {
      throw new Error(
        "This session does not report to the lead: the user switched that off. Tell the user here instead.",
      );
    }
  }

  // A session the lead may send work to, stop or archive.
  private managed(projectId: string, sessionId: string): Workspace {
    const w = this.session(projectId, sessionId);
    if (w.projectLink?.unreported) {
      throw new Error(
        `"${w.name}" does not report to the lead: it is the user's own session, not yours to message, stop or archive`,
      );
    }
    return w;
  }

  // `text` is what the panel shows, `prompt` what the model reads. Throws
  // when the target cannot take it, so the tool reports the failure.
  private deliver(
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

  private fromLead(projectId: string, text: string): [MessageOrigin, string] {
    const origin: MessageOrigin = {
      workspaceId: this.leadOf(projectId)?.id ?? "",
      name: "lead",
      role: "lead",
    };
    return [origin, `[From the project lead]\n\n${text}`];
  }

  private async status(projectId: string): Promise<string> {
    const project = this.require(projectId);
    const out = [
      `# ${project.name}`,
      `Repository: ${project.root}`,
      `Notes: ${this.store.notesDir(projectId)}`,
      "",
      "## Worktrees",
    ];
    const sessions = this.workers(projectId);
    for (const wt of await gitWorktrees(project.root)) {
      const git = await gitStatus(wt);
      // Which live sessions work there: a worktree no one uses can be reused.
      const users = this.members(projectId).filter((w) => !w.isArchived && w.cwd === wt);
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
    out.push("", "## Issues", this.issueBoard(projectId).summary());
    out.push("", "## Size", await this.size(projectId));
    return out.join("\n");
  }

  // How much the board and the notes hold: what every agent reading them
  // reads.
  private async size(projectId: string): Promise<string> {
    const { board, archive } = this.board(projectId).sizes();
    const issues = this.issues(projectId).size();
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
    const objective = a.objectiveId ? this.objective(projectId, a.objectiveId) : undefined;
    if (objective?.archived) throw new Error(`${objective.id} is in the archive: read-only`);
    if (objective?.status === "dropped") {
      throw new Error(`${objective.id} is dropped: make it active first`);
    }
    if (a.taskId && !objective) throw new Error("task_id needs objective_id");
    if (a.taskId && !objective!.tasks.some((t) => t.id === a.taskId)) {
      throw new Error(`No task ${a.taskId} in ${objective!.id}`);
    }

    const effort = a.effort ?? (model === defaults.model ? defaults.effort : undefined);
    const preset = AGENT_PRESETS[this.workers(projectId).length % AGENT_PRESETS.length];
    const w = this.host.createWorkspace(a.title, cwd, {
      projectId,
      role: "worker",
      ...(a.isolated && { isolated: true }),
    });
    try {
      this.host.addAgent(w, preset.name, model, preset.avatar, preset.color, effort);
      if (objective) {
        this.saveObjective(projectId, {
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
    const delay = this.spaceStart(w);
    this.deliver(w, a.task, ...this.fromLead(projectId, a.task));
    const started = `Started session ${w.id} ("${a.title}") in ${cwd} on ${model}.`;
    return delay === 0
      ? started
      : `${started} Its task goes out in ${Math.ceil(delay / 1000)} s: starts are spaced out.`;
  }

  // A lead's message that starts a worker's turn goes out spaced from the
  // others: it waits as a queued message (saved, shown, ahead of any
  // follow-up) behind a pause on the worker's agent; after a restart the
  // server's spaced dequeue sends it. Returns the wait.
  private spaceStart(w: Workspace): number {
    const agent = w.resolveAgent();
    const now = Date.now();
    const waits =
      !agent ||
      agent.session.isRunning ||
      agent.retryPending ||
      (agent.pausedUntil !== undefined && now < agent.pausedUntil) ||
      w.messages.some((m) => m.status === "queued" && m.queuedFor === agent.info.id);
    if (waits) return 0;
    const delay = this.takeStartSlot();
    if (delay > 0) {
      const agentId = agent.info.id;
      w.pauseAgent(agentId, now + delay);
      this.later(delay, () => {
        if (this.host.workspace(w.id) === w) w.endPause(agentId);
      });
    }
    return delay;
  }

  // Any session, by its id: one is only known from a search or a message.
  private readable(sessionId: string): Workspace {
    const w = this.host.workspace(sessionId);
    if (!w) throw new Error(`No session ${sessionId}`);
    return w;
  }

  // Archived sessions that belong to no project, in the project's folders
  // (the repository, folders in it, its worktrees).
  private async history(projectId: string): Promise<Workspace[]> {
    const roots = await gitWorktrees(this.require(projectId).root);
    const inside = (cwd: string) => roots.some((r) => cwd === r || cwd.startsWith(`${r}/`));
    return [...this.host.workspaces()].filter(
      (w) => w.isArchived && !w.projectLink && inside(w.cwd),
    );
  }

  // The project a history tool reads: its own, another by name or id, or
  // none for every session ("*").
  private target(projectId: string, project?: string): Project | null {
    if (project === undefined) return this.require(projectId);
    if (project === "*") return null;
    const all = this.store.list();
    const byId = all.find((p) => p.id === project);
    if (byId) return byId;
    const named = all.filter((p) => p.name.toLowerCase() === project.toLowerCase());
    if (named.length === 1) return named[0];
    const list = all.map((p) => `${p.id} "${p.name}"`).join(", ");
    throw new Error(
      named.length
        ? `"${project}" names ${named.length} projects; give the id: ${list}`
        : `No project "${project}": ${list}`,
    );
  }

  // What the history tools reach: a project's sessions, its lead's included,
  // and the archived ones of no project in its folders; or every session.
  private async scope(projectId: string, project?: string, session?: string) {
    if (session) return [this.readable(session)];
    const target = this.target(projectId, project);
    const sessions = target
      ? [...new Set([...this.members(target.id), ...(await this.history(target.id))])]
      : [...this.host.workspaces()];
    return sessions.sort((a, b) => b.lastActivityAt - a.lastActivityAt);
  }

  private async searchHistory(projectId: string, a: HistorySearch): Promise<string> {
    const base = this.target(projectId, a.project) ?? this.require(projectId);
    const folder = a.folder && path.resolve(base.root, a.folder);
    const sessions = (await this.scope(projectId, a.project, a.session)).filter(
      (w) => !folder || w.cwd === folder || w.cwd.startsWith(`${folder}/`),
    );
    const names = new Map(sessions.map((w) => [w.id, w.name]));
    const kinds: EntryKind[] =
      a.in ?? (a.call ? ["tool_output"] : a.tool ? ["tool_call", "tool_output"] : ["said"]);
    const terms = queryTerms(a.query ?? "");
    const result = await this.host.history.search({
      terms,
      regex: a.regex,
      caseSensitive: a.caseSensitive,
      kinds,
      tool: a.tool,
      call: a.call,
      sessions: sessions.map((w) => w.id),
      message: a.message,
      since: a.since,
      until: a.until,
      depth: a.level,
      limit: a.limit,
      offset: a.offset,
      lines: a.lines,
      context: a.context,
    });
    const listed = terms.length === 0 && !a.regex;
    const out = result.hits.map((h) => {
      const lines: string[] = [];
      let last = -1;
      for (const l of h.lines) {
        if (a.context && last >= 0 && l.n > last + 1) lines.push("  --");
        lines.push(`  ${l.n}${l.match || listed ? ":" : "-"} ${l.text}`);
        last = l.n;
      }
      const call = h.call ? ` · output of #${h.call.entry}: ${oneLine(h.call.head, 100)}` : "";
      const more = h.moreLines
        ? [`  (+${h.moreLines} more ${listed ? "lines" : "matching lines"})`]
        : [];
      return [`- ${entryHeader(h, names.get(h.session))}${call}`, ...lines, ...more].join("\n");
    });
    if (result.more) out.push(`(more: offset ${a.offset + a.limit})`);
    if (out.length === 0) {
      out.push(`(nothing matches in ${kinds.join(", ")})`);
      const elsewhere = Object.entries(result.elsewhere ?? {});
      if (elsewhere.length) {
        out.push(
          `(it does in ${elsewhere.map(([k, n]) => `${n} ${k}`).join(", ")} entries: ask with in)`,
        );
      }
      if (result.tools) {
        out.push(`(the tools used there: ${result.tools.join(", ") || "none"})`);
      }
    }
    if (result.pending) {
      out.push(`(the index is catching up: ${result.pending} messages are not searchable yet)`);
    }
    return out.join("\n");
  }

  private async readEntry(
    projectId: string,
    entry: number,
    from: number,
    count: number,
    fromChar: number,
  ): Promise<string> {
    const e = await this.host.history.read(entry, from, count, fromChar);
    if (!e) throw new Error(`No entry #${entry}`);
    const w = this.readable(e.session);
    if (e.lines.length === 0) return `#${e.entry} has ${e.lineCount} lines`;
    const out: string[] = [];
    let size = 0;
    let n = e.from;
    for (const [i, line] of e.lines.entries()) {
      const offset = i === 0 ? fromChar : 0;
      const piece =
        line.length > LINE_CAP
          ? `${line.slice(0, LINE_CAP)}…(the line goes on: from_line ${n} from_char ${offset + LINE_CAP})`
          : line;
      if (out.length && size + piece.length > OUTPUT_CAP) break;
      out.push(`${n}: ${piece}`);
      size += piece.length;
      n++;
    }
    const last = n - 1;
    return [
      `${entryHeader(e, w.name)} — lines ${e.from}–${last} of ${e.lineCount}`,
      ...out,
      ...(last < e.lineCount ? [`(more: from_line ${last + 1})`] : []),
    ].join("\n");
  }

  private async readSession(
    projectId: string,
    sessionId: string,
    count: number,
    around?: string,
    tools = false,
    start = false,
  ): Promise<string> {
    const w = this.readable(sessionId);
    if (!this.host.loadWorkspace(w)) throw new Error(`"${w.name}" cannot be loaded`);
    const agents = new Map([...w.agents.values()].map((a) => [a.info.id, a.info.name]));
    const messages = w.getMessages().filter((x) => x.kind !== "system");
    const at = around ? messages.findIndex((m) => m.id === around) : -1;
    if (around && at < 0) throw new Error(`No message ${around} in "${w.name}"`);
    const shown =
      at >= 0
        ? messages.slice(Math.max(0, at - 5), at + 6)
        : start
          ? messages.slice(0, count)
          : messages.slice(-count);
    const out = [
      `Session ${w.id} "${w.name}" in ${w.cwd} — ${w.isArchived ? "archived" : sessionState(w)} · ${messages.length} messages`,
    ];
    const entries = new Map<string, Array<EntryInfo & { head: string }>>();
    for (const e of await this.host.history.entries(
      w.id,
      shown.map((m) => m.id),
    )) {
      const list = entries.get(e.message) ?? [];
      list.push(e);
      entries.set(e.message, list);
    }
    for (const m of shown) {
      const who = m.from
        ? originLabel(m.from)
        : m.kind === "user"
          ? "user"
          : (agents.get(m.agentId ?? "") ?? "agent");
      const calls = (m.events ?? []).filter((e) => e.kind === "tool_use").length;
      const list = entries.get(m.id);
      const said = list?.find((e) => e.kind === "said" && e.depth === 0);
      out.push(
        "",
        `--- ${who} · ${new Date(m.timestamp).toISOString()} · ${m.status}${calls ? ` · ${calls} tool calls` : ""} · ${m.id}`,
        m.content.length > 3000
          ? `${m.content.slice(0, 3000)} …(truncated${said ? `: read_entry #${said.entry}` : ""})`
          : m.content,
      );
      if (!tools) continue;
      const others = list?.filter((e) => e !== said) ?? [];
      if (!list && m.events?.length) {
        out.push("  (not indexed yet)");
        continue;
      }
      for (const e of others.slice(0, ENTRIES_SHOWN)) {
        out.push(
          `  #${e.entry} ${entryLabel(e)} · ${e.lineCount} lines${e.head ? ` · ${oneLine(e.head, 120)}` : ""}`,
        );
      }
      if (others.length > ENTRIES_SHOWN) {
        out.push(
          `  (+${others.length - ENTRIES_SHOWN} more: search_history with session ${w.id} and message ${m.id})`,
        );
      }
    }
    return out.join("\n");
  }

  // One read-only SQL statement over the histories search_history reaches.
  private async queryHistory(projectId: string, query: string, project?: string): Promise<string> {
    const sessions: SessionRow[] = (await this.scope(projectId, project)).map((w) => ({
      id: w.id,
      name: w.name,
      cwd: w.cwd,
      project: w.projectLink ? (this.store.get(w.projectLink.projectId)?.name ?? null) : null,
      role: w.projectLink?.role ?? null,
      created_at: w.createdAt,
      last_active: w.lastActivityAt,
      archived_at: w.archivedAt,
    }));
    const r = await this.host.history.sql(query, sessions, SQL_ROWS);
    if (r.rows.length === 0) return "(no rows)";
    const cell = (v: SqlValue): string => {
      if (v == null) return "NULL";
      const t = String(v).replace(/\t/g, "  ").replace(/\n/g, "\\n");
      return t.length > CELL_CAP ? `${t.slice(0, CELL_CAP)}…(${t.length - CELL_CAP} more)` : t;
    };
    return [
      r.columns.join("\t"),
      ...r.rows.map((row) => r.columns.map((c) => cell(row[c])).join("\t")),
      `(${r.rows.length} rows${r.truncated ? `, stopped at ${SQL_ROWS}: narrow it or page with limit/offset` : ""})`,
    ].join("\n");
  }

  private listProjects(projectId: string): string {
    const others = this.store.list().filter((p) => p.id !== projectId);
    if (others.length === 0) return "(no other projects)";
    return others
      .map((p) => {
        const lead = this.leadOf(p.id);
        return `- ${p.id} "${p.name}" — ${p.root} — lead ${lead ? sessionState(lead) : "missing"}${p.archivedAt ? " — archived" : ""}`;
      })
      .join("\n");
  }

  private messageProject(projectId: string, targetId: string, text: string): string {
    if (targetId === projectId) throw new Error("That is this project; use message_session");
    const self = this.require(projectId);
    const other = this.require(targetId);
    const lead = this.leadOf(targetId);
    if (!lead) throw new Error(`Project "${other.name}" has no lead`);
    const pair = [projectId, targetId].sort().join(" ");
    const now = Date.now();
    const recent = (this.peerLog.get(pair) ?? []).filter((t) => now - t < PEER_WINDOW_MS);
    if (recent.length >= PEER_LIMIT) {
      throw new Error(
        `${recent.length} messages with "${other.name}" in the last ${PEER_WINDOW_MS / 60_000} minutes; stop here and tell the user`,
      );
    }
    this.deliver(
      lead,
      text,
      { workspaceId: this.leadOf(projectId)?.id ?? "", name: self.name, role: "peer", projectId },
      `[From the lead of project "${self.name}" (${projectId}). If they ask for something, answer with message_project; otherwise no reply is needed.]\n\n${text}`,
    );
    this.peerLog.set(pair, [...recent, now]);
    return `Sent to the lead of "${other.name}". An answer, if any, arrives later as a message from that project.`;
  }

  private listObjectives(
    projectId: string,
    filter: { area?: string; status?: string; archived?: boolean },
  ): string {
    const all = this.board(projectId).list();
    const objectives = all.filter((o): o is Objective => !("error" in o));
    const deps = dependencies(objectives);
    const inView = objectives.filter((o) => !!o.archived === !!filter.archived);
    const shown = inView.filter(
      (o) =>
        (!filter.area || o.area === filter.area) && (!filter.status || o.status === filter.status),
    );
    const broken = all.filter((o): o is BrokenObjective => "error" in o);
    const issues = this.issueBoard(projectId).linked();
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

  private async readObjective(projectId: string, id: string): Promise<string> {
    const age = await this.ages(projectId, [this.objective(projectId, id).contextCommit]);
    return this.describeObjective(projectId, id, age, false);
  }

  // One objective in full, read in one go; `forTask` (a worker's
  // current_task) leaves out what is not its work: who needs it, its
  // sessions, more than a few issues.
  private describeObjective(
    projectId: string,
    id: string,
    age: (at?: number, commit?: string) => string,
    forTask: boolean,
  ): string {
    const o = this.objective(projectId, id);
    if (isTombstone(o)) {
      return [
        `${o.id} — ${o.title}`,
        `status: dropped${o.archived ? " (archived)" : ""} — ${o.reason ?? ""}`,
      ].join("\n");
    }
    const objectives = this.objectives(projectId);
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
    const issues = this.issueBoard(projectId).linked().get(o.id);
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

  // A worker's new objective names its session, as start_session's would.
  // Done is not a status to write: a done objective is deleted. Dropped
  // shrinks it to its title and the reason.
  private async writeObjective(
    projectId: string,
    patch: ObjectivePatch,
    sessionId?: string,
  ): Promise<string> {
    checkId(patch.id);
    if (patch.status === "done") {
      throw new Error(
        sessionId
          ? "An objective whose work is done is deleted, by the lead: report your part with finish_task"
          : "An objective whose work is done is deleted, not marked done: delete_objective; the history keeps it",
      );
    }
    // Text sent back as it is is not new: neither refused nor dated anew.
    const before = this.board(projectId).get(patch.id);
    if (patch.context !== before?.context)
      checkLength("The context", patch.context, LIMITS.context);
    if (patch.notes !== before?.notes) {
      checkLength("notes", patch.notes, LIMITS.notes, "links to design docs, not their content");
    }
    const stamp =
      patch.context && patch.context !== before?.context
        ? await this.stamp(projectId, sessionId)
        : undefined;
    const board = this.board(projectId);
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
    const others = this.objectives(projectId).filter((o) => o.id !== next.id);
    const cycle = cycleThrough([...others, next], next.id);
    if (cycle) throw new Error(`That makes a dependency cycle: ${cycle.join(" → ")}`);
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
  private updateItem(
    projectId: string,
    oid: string,
    itemId: string,
    patch: ItemPatch,
    sessionId?: string,
  ): string {
    const o = this.objective(projectId, oid);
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

  // What a worker session is on, for when its own context no longer holds
  // it: the task as the lead gave it, the lead's later messages, and its
  // objectives on the board as they are now (an isolated worker's own tasks
  // in them only).
  private async currentTask(workspaceId: string, objectiveId?: string): Promise<string> {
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
    const mine = this.objectivesOf(projectId, w.id);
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

  // The objective a worker's finished context goes to: the one named, or
  // the one it works on.
  private contextTarget(projectId: string, sessionId: string, named?: string): Objective {
    let id = named;
    if (!id) {
      const mine = this.objectivesOf(projectId, sessionId).filter((o) => !o.archived);
      if (mine.length !== 1) {
        throw new Error(
          mine.length
            ? `you work on ${mine.map((o) => o.id).join(", ")}; objective_id says which`
            : "no objective on the board names this session",
        );
      }
      id = mine[0].id;
    }
    const o = this.objective(projectId, id);
    if (o.archived || o.status === "dropped") {
      throw new Error(`${o.id} is ${o.archived ? "in the archive" : "dropped"}`);
    }
    return o;
  }

  // The objectives a worker session works on.
  private objectivesOf(projectId: string, sessionId: string): Objective[] {
    return this.objectives(projectId).filter(
      (o) => o.sessions.includes(sessionId) || o.tasks.some((t) => t.session === sessionId),
    );
  }

  // A worker's report to its lead. Finishing writes its objective's new
  // context first (a refused one sends nothing) and moves the tasks it was
  // doing to review.
  private async workerReport(
    workspaceId: string,
    text: string,
    final: boolean,
    finish: FinishPatch = {},
  ): Promise<string> {
    const w = this.host.workspace(workspaceId);
    const projectId = w?.projectLink?.role === "worker" ? w.projectLink.projectId : undefined;
    const lead = projectId ? this.leadOf(projectId) : undefined;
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
          await this.writeObjective(projectId, { id: target.id, context: finish.context }, w.id);
        } catch (e) {
          unwritten = notWritten(e);
        }
      }
    }
    // The user may switch it off while the context is written.
    this.checkReporting(w);
    const body = `${final ? "Finished" : "Progress"}:\n\n${text}`;
    this.deliver(
      lead,
      body,
      { workspaceId: w.id, name: w.name, role: "worker" },
      `[From session "${w.name}" (${w.id})]\n\n${body}`,
    );
    if (final) {
      this.markAnswered(w);
      const doing = (t: { session?: string; state: string }) =>
        t.session === w.id && t.state === "doing";
      this.rewrite(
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

  private api: PanelApi = {
    projectStatus: (pid) => this.status(pid),
    startSession: (pid, a) => this.startSession(pid, a),
    readSession: (pid, sid, count, around, tools, start) =>
      this.readSession(pid, sid, count, around, tools, start),
    searchHistory: (pid, a) => this.searchHistory(pid, a),
    readEntry: (pid, entry, from, count, fromChar) =>
      this.readEntry(pid, entry, from, count, fromChar),
    queryHistory: (pid, query, project) => this.queryHistory(pid, query, project),
    messageSession: (pid, sid, text) => {
      const w = this.managed(pid, sid);
      const delay = this.spaceStart(w);
      const outcome = this.deliver(w, text, ...this.fromLead(pid, text));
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
      const w = this.managed(pid, sid);
      this.dropQueuedFromLead(w);
      this.markAnswered(w);
      w.abortAll();
      this.host.persistWorkspace(w);
      return `Stopped "${w.name}".`;
    },
    archiveSession: (pid, sid) => {
      const w = this.managed(pid, sid);
      if (w.isArchived) return `"${w.name}" is already archived.`;
      if (!this.host.archiveWorkspace(w)) {
        throw new Error(`"${w.name}" is still working or has queued messages; stop it first`);
      }
      return `Archived "${w.name}".`;
    },
    listObjectives: (pid, filter) => {
      this.require(pid);
      return this.listObjectives(pid, filter);
    },
    readObjective: (pid, id) => {
      this.require(pid);
      return this.readObjective(pid, id);
    },
    currentTask: (wid, oid) => this.currentTask(wid, oid),
    writeObjective: (pid, patch, sid) => {
      this.require(pid);
      return this.writeObjective(pid, patch, sid);
    },
    addItems: (pid, oid, tasks, decisions) => {
      this.require(pid);
      for (const t of tasks) checkTask(t);
      for (const d of decisions)
        checkLength("A question", d, LIMITS.decision, "the question alone");
      const o = this.objective(pid, oid);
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
    },
    updateItem: (pid, oid, itemId, patch, sid) => {
      this.require(pid);
      return this.updateItem(pid, oid, itemId, patch, sid);
    },
    // What depended on it no longer does: done or a mistake, it is not
    // waited for.
    // What it said goes back in the result, so the call keeps it findable in
    // the history.
    deleteObjective: (pid, id) => {
      this.require(pid);
      const o = this.objective(pid, id);
      const said = this.describeObjective(pid, o.id, () => "", false);
      this.board(pid).remove(o.id);
      const dependents = this.rewrite(
        pid,
        (x) => x.dependsOn.includes(o.id),
        (x) => ({ ...x, dependsOn: x.dependsOn.filter((d) => d !== o.id) }),
      );
      this.changed(pid);
      let links = 0;
      try {
        this.changingIssues(pid, (b) => String((links = b.unlink(o.id))));
      } catch (e) {
        console.error(`[projects] issues still link ${o.id}`, e);
      }
      return (
        [
          `Deleted ${o.id}.`,
          ...(dependents.length
            ? [`Taken out of the depends_on of ${dependents.join(", ")}.`]
            : []),
          ...(links ? [`Taken out of ${links} issue link${links === 1 ? "" : "s"}.`] : []),
        ].join(" ") + `\n\n${said}`
      );
    },
    listIssues: (pid, filter) => this.issueBoard(pid).list(filter),
    readIssue: async (pid, t) => {
      // The commits of the issues the read shows, counted first.
      const modules = this.issues(pid)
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
      const age = await this.ages(
        pid,
        shown.map((x) => x?.commit),
      );
      return this.issueBoard(pid).read(t.id, t.module, t.group, (x) => age(x.written, x.commit));
    },
    writeIssues: async (pid, patches, sid) => {
      this.require(pid);
      const stamp = await this.stamp(pid, sid);
      return this.changingIssues(pid, (b) => b.write(patches, stamp));
    },
    writeIssueGroup: (pid, patch) => this.changingIssues(pid, (b) => b.writeGroup(patch)),
    closeIssues: (pid, ids, fixedBy) => this.changingIssues(pid, (b) => b.close(ids, fixedBy)),
    listProjects: (pid) => {
      this.require(pid);
      return this.listProjects(pid);
    },
    messageProject: (pid, target, text) => this.messageProject(pid, target, text),
    workerReport: (wsId, text, final, finish) => this.workerReport(wsId, text, final, finish),
    checkReporting: (wsId) => this.checkReporting(this.host.workspace(wsId)),
  };
}

// How the workspace marks a turn cut off (a stop, a restart).
const INTERRUPTED = "*\\[interrupted\\]*";

// A worker the lead started that stopped on the user: its last turn, on the
// task or on what the user wrote since, ended without calling finish_task.
// Not what it answered the lead later, nor a turn that failed or was cut off.
export function awaitsUser(w: Workspace): boolean {
  const link = w.projectLink;
  if (link?.role !== "worker" || link.unreported) return false;
  if (w.isArchived || !w.messagesLoaded || !w.isQuiet) return false;
  const messages = w.getMessages();
  const task = taskOf(messages);
  if (!task) return false;
  return w.lastTurns().some(({ input, replies, stopped }) => {
    const from = asked(messages, input);
    if (from.from && from.id !== task.id) return false;
    const last = replies[replies.length - 1];
    if (stopped || last?.status !== "done" || last.content.endsWith(INTERRUPTED)) return false;
    // A refused finish_task (a context too long, say) reported nothing.
    return !replies.some((m) =>
      m.events?.some((e) => e.toolName === "mcp__panel__finish_task" && !e.toolResultIsError),
    );
  });
}

// The task a worker was started with: its first message, from the lead (a
// session the user started has none).
function taskOf(messages: Message[]): Message | undefined {
  const first = messages.find((m) => m.kind !== "system");
  return first?.from?.role === "lead" ? first : undefined;
}

// What a message to a worker answers to. The panel's word to carry on stands
// for the message whose turn it carries on (the last one from another
// session: what the user typed meanwhile was a command the panel answered,
// or for another agent); the lead's word right after a turn that failed or
// was cut off (a retry), for the message that turn was on.
function asked(messages: Message[], input: Message): Message {
  let m = input;
  let i = messages.indexOf(input);
  while (i > 0) {
    let j = i - 1;
    if (m.from?.role === "panel") {
      while (j >= 0 && !(messages[j].kind === "user" && messages[j].from)) j--;
    } else if (m.from?.role === "lead") {
      while (j >= 0 && messages[j].kind !== "user") j--;
      const last = messages
        .slice(j + 1, i)
        .filter((x) => x.kind === "agent")
        .pop();
      const cut = last?.status === "error" || !!last?.content.endsWith(INTERRUPTED);
      if (!cut || !messages[j]?.from) break;
    } else {
      break;
    }
    if (j < 0) break;
    m = messages[j];
    i = j;
  }
  return m;
}

// A message the project's current lead sent (not one from before the project
// was deleted and the worker adopted again).
function fromLead(m: { from?: MessageOrigin }, lead: Workspace | undefined): boolean {
  return m.from?.role === "lead" && !!lead && m.from.workspaceId === lead.id;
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

function sessionState(w: Workspace): "archived" | "working" | "waiting to start" | "idle" {
  if (w.isArchived) return "archived";
  if ([...w.agents.values()].some((a) => a.session.isRunning)) return "working";
  return w.messages.some((m) => m.status === "queued") ? "waiting to start" : "idle";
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

function oneLine(s: string, max: number): string {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > max ? t.slice(0, max) + "…" : t;
}

// Words, and "quoted phrases" kept whole.
function queryTerms(query: string): string[] {
  return [...query.matchAll(/"([^"]+)"|(\S+)/g)].map((m) => m[1] ?? m[2]);
}

// What an entry of the history is, on one line.
function entryLabel(e: Pick<EntryInfo, "kind" | "role" | "tool" | "depth">): string {
  const what =
    e.kind === "said" ? `said by ${e.role ?? "?"}` : e.tool ? `${e.kind} ${e.tool}` : e.kind;
  return e.depth > 0 ? `${what}, in a subagent` : what;
}

function entryHeader(e: EntryInfo, name: string | undefined): string {
  return `#${e.entry} · ${e.session} "${name ?? "?"}" · ${new Date(e.ts).toISOString()} · ${entryLabel(e)} · message ${e.message}`;
}
