import type { HistoryService } from "../workspace/history-service";
import type { ProjectLink, Workspace } from "../workspace/workspace";
import type { ProjectStore, Project } from "./store";
import type { BrokenObjective, Objective } from "./objectives";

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

export function requireProject(store: Pick<ProjectStore, "get">, id: string): Project {
  const project = store.get(id);
  if (!project) throw new Error(`No project ${id}`);
  return project;
}
