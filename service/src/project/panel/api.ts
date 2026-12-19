import type { z } from "zod";
import type { EntryKind } from "../../workspace/history-index";
import type { ObjectiveStatus, Priority, TaskState } from "../objectives";
import type { GroupPatch, IssueFilter, IssuePatch } from "../issue-board";

// Tools the panel gives its agents, served in-process by each backend's
// session (setPanelTools: an MCP server for Claude, dynamic tools for Codex,
// custom tools for Cursor). A project's lead
// runs sessions, keeps the objectives and talks to other projects' leads; a
// worker session it started reports back to it.

export interface PanelTool {
  name: string;
  description: string;
  shape: z.ZodRawShape;
  handler: (args: Record<string, unknown>) => Promise<string>;
  // Refused to the session's subagents, which inherit its tools, with this
  // as the reason: the call speaks for the session itself.
  subagentRefusal?: string;
}

export interface PanelToolset {
  instructions: string;
  tools: PanelTool[];
}

export interface StartSessionArgs {
  title: string;
  cwd: string;
  task: string;
  model?: string;
  effort?: string;
  objectiveId?: string;
  taskId?: string;
  isolated?: boolean;
}

// Fields to set on an objective; given lists replace the old ones.
export interface ObjectivePatch {
  id: string;
  title?: string;
  goal?: string;
  status?: ObjectiveStatus;
  priority?: Priority;
  reason?: string;
  context?: string;
  dependsOn?: string[];
  notes?: string;
}

// A task's text and state, or a decision's question and outcome ("" reopens);
// remove deletes the item.
export interface ItemPatch {
  text?: string;
  state?: TaskState;
  outcome?: string;
  remove?: boolean;
}

// What a worker's finish_task also writes: its objective's new context.
export interface FinishPatch {
  context?: string;
  objectiveId?: string;
}

// What the tools do, implemented by the ProjectManager. Errors are thrown
// and reach the model as the tool's error result.
// The calls with an effect elsewhere, which the client shows as lines of
// their own in a reply (webview chat/events.ts, kept alike by a test):
// summary pages keep their text and answer.
export const PANEL_ACTIONS: ReadonlySet<string> = new Set([
  "start_session",
  "message_session",
  "message_project",
  "stop_session",
  "archive_session",
  "report_progress",
  "finish_task",
]);

export interface HistorySearch {
  query?: string;
  regex?: string;
  in?: EntryKind[];
  tool?: string;
  call?: string;
  folder?: string;
  session?: string;
  message?: string;
  since?: number;
  until?: number;
  level?: "main" | "subagents";
  caseSensitive?: boolean;
  project?: string;
  limit: number;
  offset: number;
  lines?: number;
  context?: number;
}

export interface PanelApi {
  projectStatus(projectId: string): Promise<string>;
  startSession(projectId: string, args: StartSessionArgs): string;
  readSession(
    projectId: string,
    sessionId: string,
    count: number,
    around?: string,
    tools?: boolean,
    start?: boolean,
  ): Promise<string>;
  searchHistory(projectId: string, search: HistorySearch): Promise<string>;
  readEntry(
    projectId: string,
    entry: number,
    from: number,
    count: number,
    fromChar: number,
  ): Promise<string>;
  queryHistory(projectId: string, query: string, project?: string): Promise<string>;
  messageSession(projectId: string, sessionId: string, text: string): string;
  stopSession(projectId: string, sessionId: string): string;
  archiveSession(projectId: string, sessionId: string): string;
  listObjectives(
    projectId: string,
    filter: { area?: string; status?: string; archived?: boolean },
  ): string;
  readObjective(projectId: string, id: string): Promise<string>;
  // sessionId: the worker session that made the call, if one did.
  writeObjective(projectId: string, patch: ObjectivePatch, sessionId?: string): Promise<string>;
  addItems(projectId: string, objectiveId: string, tasks: string[], decisions: string[]): string;
  updateItem(
    projectId: string,
    objectiveId: string,
    itemId: string,
    patch: ItemPatch,
    sessionId?: string,
  ): string;
  deleteObjective(projectId: string, id: string): string;
  listIssues(projectId: string, filter: IssueFilter): string;
  readIssue(
    projectId: string,
    target: { id?: string; module?: string; group?: string },
  ): Promise<string>;
  // sessionId: the worker session that made the call, if one did.
  writeIssues(projectId: string, patches: IssuePatch[], sessionId?: string): Promise<string>;
  writeIssueGroup(projectId: string, patch: GroupPatch): string;
  closeIssues(projectId: string, ids: string[], fixedBy: string): string;
  listProjects(projectId: string): string;
  messageProject(projectId: string, targetId: string, text: string): string;
  workerReport(
    workspaceId: string,
    text: string,
    final: boolean,
    finish?: FinishPatch,
  ): Promise<string>;
  currentTask(workspaceId: string, objectiveId?: string): Promise<string>;
  // Throws when the session no longer reports to the lead: its write tools
  // may outlive the switch in a running turn.
  checkReporting(workspaceId: string): void;
}
