import type { ObjectiveStatus, TaskState } from "../state/useServer";

// A worker session as the board shows it.
export interface SessionInfo {
  name: string;
  state: "working" | "idle" | "archived";
}

export const STATUSES: ObjectiveStatus[] = ["active", "later", "done", "dropped"];

export const STATUS_LABEL: Record<ObjectiveStatus, string> = {
  active: "Active",
  later: "Later",
  done: "Done",
  dropped: "Dropped",
};

export const TASK_MARK: Record<TaskState, string> = {
  todo: "○",
  doing: "◐",
  review: "◎",
  done: "●",
  dropped: "⊘",
};

// Brings the element for `id` into view inside its scroller.
export function reveal(root: HTMLElement | null, id: string | null): void {
  if (!root || !id) return;
  const el = [...root.querySelectorAll<HTMLElement>("[data-objective]")].find(
    (e) => e.dataset.objective === id,
  );
  el?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
}
