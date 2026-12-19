import { z } from "zod";
import type { PanelApi, PanelTool } from "./api";
import { run } from "./shared";
import {
  LIMITS,
  OBJECTIVE_STATUSES,
  PRIORITIES,
  TASK_STATES,
  type ObjectiveStatus,
  type Priority,
  type TaskState,
} from "../objectives";
// The board's tools, the lead's and its workers' alike. A worker passes its
// session: an objective it creates names it, a task it takes up is its.
export function boardTools(api: PanelApi, id: string, sessionId?: string): PanelTool[] {
  return [
    {
      name: "list_objectives",
      description:
        "The board by area: status, priority, progress, open decisions, blockers; archived lists the old archive, read-only (delete_objective clears it).",
      shape: {
        area: z.string().optional(),
        status: z.enum(OBJECTIVE_STATUSES).optional(),
        archived: z.boolean().optional(),
      },
      handler: (a) =>
        run(() =>
          api.listObjectives(id, {
            ...(typeof a.area === "string" && { area: a.area }),
            ...(typeof a.status === "string" && { status: a.status }),
            ...(a.archived === true && { archived: true }),
          }),
        ),
    },
    {
      name: "read_objective",
      description: "One objective in full.",
      shape: { id: z.string() },
      handler: (a) => run(() => api.readObjective(id, String(a.id))),
    },
    {
      name: "write_objective",
      description:
        'Create an objective (title, goal) or change one: only the fields given change, "" clears. Dropped, with its reason, keeps only its title and the reason.',
      shape: {
        id: z.string().describe("area/name"),
        title: z.string().optional(),
        goal: z.string().optional().describe("A sentence or two"),
        status: z.enum(OBJECTIVE_STATUSES).optional().describe("Done work is deleted instead"),
        priority: z.enum(PRIORITIES).optional(),
        reason: z
          .string()
          .optional()
          .describe("For the status or priority; a new one without it clears it"),
        context: z.string().optional().describe(`Where it stands now (≤${LIMITS.context})`),
        depends_on: z.array(z.string()).optional().describe("The whole list"),
        notes: z.string().optional().describe(`Links to design docs (≤${LIMITS.notes})`),
      },
      handler: (a) =>
        run(() =>
          api.writeObjective(
            id,
            {
              id: String(a.id),
              ...(typeof a.title === "string" && { title: a.title }),
              ...(typeof a.goal === "string" && { goal: a.goal }),
              ...(typeof a.status === "string" && { status: a.status as ObjectiveStatus }),
              ...(typeof a.priority === "string" && { priority: a.priority as Priority }),
              ...(typeof a.reason === "string" && { reason: a.reason }),
              ...(typeof a.context === "string" && { context: a.context }),
              ...(Array.isArray(a.depends_on) && { dependsOn: a.depends_on.map(String) }),
              ...(typeof a.notes === "string" && { notes: a.notes }),
            },
            sessionId,
          ),
        ),
    },
    {
      name: "add_items",
      description: "Add tasks and decisions (questions) to an objective.",
      shape: {
        objective_id: z.string(),
        tasks: z.array(z.string()).optional().describe(`One line each (≤${LIMITS.task})`),
        decisions: z.array(z.string()).optional().describe(`≤${LIMITS.decision}`),
      },
      handler: (a) =>
        run(() =>
          api.addItems(
            id,
            String(a.objective_id),
            Array.isArray(a.tasks) ? a.tasks.map(String) : [],
            Array.isArray(a.decisions) ? a.decisions.map(String) : [],
          ),
        ),
    },
    {
      name: "update_item",
      description:
        'Change a task (text, state) or a decision (text, outcome; "" reopens), or remove one that no longer matters.',
      shape: {
        objective_id: z.string(),
        item_id: z.string().describe("t1… or d1…"),
        text: z.string().optional(),
        state: z.enum(TASK_STATES).optional(),
        outcome: z.string().optional().describe(`≤${LIMITS.decision}`),
        remove: z.boolean().optional(),
      },
      handler: (a) =>
        run(() =>
          api.updateItem(
            id,
            String(a.objective_id),
            String(a.item_id),
            {
              ...(typeof a.text === "string" && { text: a.text }),
              ...(typeof a.state === "string" && { state: a.state as TaskState }),
              ...(typeof a.outcome === "string" && { outcome: a.outcome }),
              ...(a.remove === true && { remove: true }),
            },
            sessionId,
          ),
        ),
    },
  ];
}
