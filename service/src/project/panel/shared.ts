import type { PanelApi, PanelTool } from "./api";
export const run = (fn: () => string | Promise<string>) => new Promise<string>((ok) => ok(fn()));

// What the history tools reach, the lead's and its workers' alike.
export const HISTORY =
  "When you or the user refer to past work, search_history finds it in every recorded session; read_entry and read_session read on from a hit.";

// What the board and the notes hold, the lead's and its workers' alike.
export const LIVE =
  "The board and the notes hold only what is live: what is being worked on, what is left, what is undecided; the history keeps everything said and done, git what changed. Write state, not events: a context says in a few lines where things stand and is rewritten, never extended with dates, PR chronicles or what came before. Copy nothing the code, git or CI can tell; a settled decision that shapes the code goes in the repository too. Delete what is obsolete, keeping nothing as legacy or history; done work goes with its objective, which the lead deletes; a dropped objective keeps its title and reason only. Contexts and issues say when and at which commit they were written: check them against the code before acting on them.";

export const ISSUES =
  "Known defects are the project's issues; write_issues says how they are kept and fixed.";

// How the panel's agents talk to the user.
export const LANGUAGE =
  "Write to the user in 简体中文: replies, questions, summaries. Code, identifiers, commit messages and the files you write stay in English.";

export function projectStatusTool(api: PanelApi, id: string): PanelTool {
  return {
    name: "project_status",
    description:
      "Worktrees, worker sessions, active objectives, issues, and the size of the board and notes.",
    shape: {},
    handler: () => run(() => api.projectStatus(id)),
  };
}
