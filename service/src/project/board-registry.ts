import type { ProjectStore } from "./store";
import { ObjectiveStore, checkId, type Objective } from "./objectives";
import { IssueStore, type ModuleEntry } from "./issues";
import { IssueBoard } from "./issue-board";
import { type ProjectHost, type ProjectInfo, requireProject } from "./project-host";

export class BoardRegistry {
  private boards = new Map<string, ObjectiveStore>();
  private issueStores = new Map<string, IssueStore>();
  private closed = false;

  constructor(
    private store: Pick<ProjectStore, "get" | "list" | "objectivesDir" | "issuesDir">,
    private host: Pick<ProjectHost, "broadcast">,
  ) {}

  close(): void {
    this.closed = true;
    for (const b of this.boards.values()) b.close();
    this.boards.clear();
    for (const s of this.issueStores.values()) s.close();
    this.issueStores.clear();
  }

  dispose(id: string): void {
    this.boards.get(id)?.close();
    this.boards.delete(id);
    this.issueStores.get(id)?.close();
    this.issueStores.delete(id);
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

  // The project's objectives, watched so hand edits reach the board too.
  board(id: string): ObjectiveStore {
    let board = this.boards.get(id);
    if (!board) {
      if (this.closed) throw new Error("The server is shutting down");
      // A tool that awaited while its project was deleted must not bring
      // the project's folder back.
      requireProject(this.store, id);
      board = new ObjectiveStore(this.store.objectivesDir(id));
      board.watch(() => this.changed(id));
      this.boards.set(id, board);
    }
    return board;
  }

  // The project's issues, watched like its objectives; they go to the
  // clients in messages of their own.
  issues(id: string): IssueStore {
    let issues = this.issueStores.get(id);
    if (!issues) {
      if (this.closed) throw new Error("The server is shutting down");
      requireProject(this.store, id);
      issues = new IssueStore(this.store.issuesDir(id));
      issues.watch(() => this.issuesChanged(id));
      this.issueStores.set(id, issues);
    }
    return issues;
  }

  issueBoard(id: string): IssueBoard {
    requireProject(this.store, id);
    return new IssueBoard(this.issues(id), () => this.objectives(id));
  }

  // The clients hear of it even when a write failed halfway.
  changingIssues(id: string, change: (board: IssueBoard) => string): string {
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

  objectives(id: string): Objective[] {
    return this.board(id)
      .list()
      .filter((o): o is Objective => !("error" in o));
  }

  objective(projectId: string, id: string): Objective {
    checkId(id);
    const o = this.board(projectId).get(id);
    if (!o) throw new Error(`No objective ${id}`);
    return o;
  }

  // The objectives a worker session works on.
  objectivesOf(projectId: string, sessionId: string): Objective[] {
    return this.objectives(projectId).filter(
      (o) => o.sessions.includes(sessionId) || o.tasks.some((t) => t.session === sessionId),
    );
  }

  changed(id: string): void {
    const project = this.store.get(id);
    if (!project) return;
    const objectives = this.board(id).list();
    try {
      this.host.broadcast({ type: "project_updated", project: { ...project, objectives } });
    } catch (e) {
      console.error(`[projects] ${id}: update not broadcast`, e);
    }
  }
}
