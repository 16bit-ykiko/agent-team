import type { IssueModules, Project } from "./types";
interface ProjectState {
  projects: Project[];
  issues: Record<string, IssueModules>;
}
export function projectReducer(state: ProjectState, msg: Record<string, unknown>): ProjectState {
  const { projects, issues } = state;
  switch (msg.type) {
    case "init":
      return {
        projects: (msg.projects as Project[] | undefined) ?? [],
        issues: (msg.issues as ProjectState["issues"] | undefined) ?? {},
      };
    case "project_deleted":
      return {
        projects: projects.filter((p) => p.id !== msg.projectId),
        issues: Object.fromEntries(Object.entries(issues).filter(([id]) => id !== msg.projectId)),
      };
    case "project_issues":
      return {
        projects,
        issues: { ...issues, [msg.projectId as string]: msg.modules as IssueModules },
      };
    case "project_updated": {
      const project = msg.project as Project;
      return {
        issues,
        projects: projects.some((p) => p.id === project.id)
          ? projects.map((p) => (p.id === project.id ? project : p))
          : [...projects, project],
      };
    }
    default:
      return state;
  }
}
