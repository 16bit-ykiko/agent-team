export type ProjectRole = "lead" | "worker";

export interface ProjectLink {
  projectId: string;
  role: ProjectRole;
  isolated?: boolean;
  unreported?: boolean;
}

// A project's objectives (server: project/objectives.ts).
export type ObjectiveStatus = "active" | "later" | "done" | "dropped";
export type Priority = "high" | "normal" | "low";
export type TaskState = "todo" | "doing" | "review" | "done" | "dropped";

export interface ObjectiveTask {
  id: string;
  text: string;
  state: TaskState;
  session?: string;
}

export interface ObjectiveDecision {
  id: string;
  question: string;
  outcome?: string;
}

export interface Objective {
  id: string;
  area: string;
  title: string;
  goal: string;
  status: ObjectiveStatus;
  priority: Priority;
  reason?: string;
  // Where it stands, and when and at which commit that was written.
  context?: string;
  contextWritten?: number;
  contextCommit?: string;
  dependsOn: string[];
  tasks: ObjectiveTask[];
  decisions: ObjectiveDecision[];
  sessions: string[];
  // Links to design docs.
  notes?: string;
  updatedAt: number;
  // In the archive, out of the board's main view.
  archived?: boolean;
}

// A file the server could not read.
export interface BrokenObjective {
  id: string;
  error: string;
  archived?: boolean;
}

// A project's issues, one module per file (server: project/issues.ts).
export type IssueState = "open" | "decision" | "accepted";
export type Evidence = "R" | "V" | "H" | "S" | "C";

export interface Issue {
  id: string;
  state: IssueState;
  evidence?: Evidence;
  tags: string[];
  // When its text was written, and at which commit.
  text: string;
  written?: number;
  commit?: string;
  objectives: string[];
}

export interface IssueGroup {
  id: string;
  title: string;
  notes?: string;
  objectives: string[];
  issues: Issue[];
}

export interface IssueModule {
  id: string;
  title: string;
  notes?: string;
  objectives: string[];
  issues: Issue[];
  groups: IssueGroup[];
  updatedAt: number;
}

// A module file the server could not read.
export interface BrokenIssueModule {
  id: string;
  error: string;
}

export type IssueModules = Array<IssueModule | BrokenIssueModule>;

export interface Project {
  id: string;
  name: string;
  root: string;
  leadWorkspaceId: string | null;
  createdAt: number;
  // Filed away: listed apart in the sidebar.
  archivedAt?: number | null;
  objectives: Array<Objective | BrokenObjective>;
}
