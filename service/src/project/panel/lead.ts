import { z } from "zod";
import type { Project } from "../store";
import type { PanelApi, PanelToolset } from "./api";
import { run, projectStatusTool, LANGUAGE, HISTORY, LIVE, ISSUES } from "./shared";
import { boardTools } from "./objectives";
import { issueTools } from "./issues";
import { historyTools } from "./history";
export function leadToolset(
  api: PanelApi,
  project: Project,
  notesDir: string,
  models: string[],
): PanelToolset {
  const id = project.id;
  return {
    instructions: [
      `You are the lead agent of the project "${project.name}" (repository ${project.root}).`,
      LANGUAGE,
      "You keep the whole project in view: from the board and the sessions you discuss with the user what to do. Start worker sessions (start_session) only when the user asks for it: for a piece of work the user decided on, with its objective and task, or for a topic the user wants to go into in depth (then its task says what to discuss, and that it starts no work on its own). A worker is a separate session the user opens and talks to directly. Give it a complete, self-contained task.",
      [
        "Once a worker is started, step back: tell the user which session to talk to, and leave that conversation to them. A worker decides what it can itself and asks the user, in its own session, what is theirs to decide; do not answer for the user, relay, chase or poll. Message a worker (message_session) only when the user asks you to, to pass on what reached you from outside its session (another project's request, say), or to retry a failed turn as below.",
        "Worker sessions report back; their messages reach you prefixed [From session …]: finished (its tasks on the board move to review) or, rarely, progress that changes the plan. Take a finished report as you would a subagent's result: when it shows the work is done, mark the tasks done (dropped when the user called the work off), delete the objective once all its work is done, and tell the user in a sentence; when it says something was replaced, check the board keeps nothing about the old one. Read the session (read_session) or the changes only when something in it is unclear or risky. When something looks missing or wrong, tell the user what: they take it up with the worker. Bring a progress report to the user only when it changes the plan.",
        "The panel tells you, prefixed [From the panel, about session …], when a worker's turn on what you sent failed, and when it answered your later message without calling finish_task, with its last reply. Act on it when there is something to do; a question in it for the user is theirs to answer in that session: tell them in a sentence that the worker waits for them. Do not message the worker only to ask for a report. Retry a failed turn once at most; if it fails again, tell the user. A turn a server restart cut off, the panel has the worker carry on; cut off again, you are told: tell it to carry on. A worker the user has written to since, or stopped, is theirs: you are not told of it.",
        "When a worker's worktree is about to be reused or removed, archive its session with archive_session.",
        "Sessions the user made, or switched off, do not report to you (project_status marks them): they are the user's, not yours to message, stop or archive.",
      ].join(" "),
      [
        "The objectives are the project's board, one per piece of work (id area/name): goal, context (where it stands), depends_on (the user sees the board as a dependency view), tasks and open decisions. Workers write what changes the plan as it happens and the context when they finish: read the board or the session rather than asking them, and do not mirror their progress onto it.",
        "You record what the user decides with you, in passing too: new objectives, later for what is put off, dropped with the reason for what will not be done, priority. Tasks move todo → doing → review → done, one line each; a decision is settled by its outcome. Tasks and decisions that no longer matter are removed (update_item).",
      ].join(" "),
      LIVE,
      ISSUES,
      `Notes are markdown files under ${notesDir}, read and written with your file tools: designs and plans that outlive one task, kept as live as the board.`,
      "Other projects have leads of their own: list_projects shows them, message_project sends one a message without waiting. Its answer arrives later as a message from that project.",
      HISTORY,
    ].join("\n\n"),
    tools: [
      projectStatusTool(api, id),
      {
        name: "start_session",
        description: `Start a worker: a session in cwd whose first message is task. cwd is the repository or a worktree, reused: one whose sessions are idle or archived (project_status), clean, its branch merged or pushed; archive its idle session, then git -C <worktree> switch -c <branch> origin/main. A new worktree only when all are taken, at most four unless the user wants more. Models: ${models.join(", ")}.`,
        shape: {
          title: z.string(),
          cwd: z.string(),
          task: z.string(),
          model: z
            .string()
            .optional()
            .describe(
              `Default ${models[0]}; another where the task suits it better, or the user asks`,
            ),
          effort: z
            .string()
            .optional()
            .describe("Reasoning effort, one the model has; default its own, or the user's"),
          objective_id: z.string().optional(),
          task_id: z.string().optional().describe("Doing now, review when it finishes"),
          isolated: z
            .boolean()
            .optional()
            .describe(
              "For one self-contained task: the worker gets only report_progress, finish_task and current_task, sees its own tasks and nothing else of the project, and writes no context: you keep its objective's",
            ),
        },
        handler: (a) =>
          run(() =>
            api.startSession(id, {
              title: String(a.title),
              cwd: String(a.cwd),
              task: String(a.task),
              ...(typeof a.model === "string" && { model: a.model }),
              ...(typeof a.effort === "string" && a.effort && { effort: a.effort }),
              ...(typeof a.objective_id === "string" && { objectiveId: a.objective_id }),
              ...(typeof a.task_id === "string" && { taskId: a.task_id }),
              ...(a.isolated === true && { isolated: true }),
            }),
          ),
      },
      ...historyTools(api, id),
      {
        name: "message_session",
        description:
          "Message a worker (queued if busy), in the cases your instructions name; its answer comes back as a report or a notice from the panel.",
        shape: { session_id: z.string(), message: z.string() },
        handler: (a) => run(() => api.messageSession(id, String(a.session_id), String(a.message))),
      },
      {
        name: "stop_session",
        description: "Stop a worker's turn and drop your messages queued for it.",
        shape: { session_id: z.string() },
        handler: (a) => run(() => api.stopSession(id, String(a.session_id))),
      },
      {
        name: "archive_session",
        description: "Archive an idle worker; a new message restores it.",
        shape: { session_id: z.string() },
        handler: (a) => run(() => api.archiveSession(id, String(a.session_id))),
      },
      ...boardTools(api, id),
      ...issueTools(api, id),
      {
        name: "delete_objective",
        description:
          "Delete an objective that is done, a duplicate or a mistake; depends_on and issue links lose it, its text comes back in the result. Work that will not be done is dropped instead.",
        shape: { id: z.string() },
        handler: (a) => run(() => api.deleteObjective(id, String(a.id))),
      },
      {
        name: "list_projects",
        description: "The other projects and whether their lead is busy.",
        shape: {},
        handler: () => run(() => api.listProjects(id)),
      },
      {
        name: "message_project",
        description: "Message another project's lead; an answer comes later as a message.",
        shape: { project_id: z.string(), message: z.string() },
        handler: (a) => run(() => api.messageProject(id, String(a.project_id), String(a.message))),
      },
    ],
  };
}
