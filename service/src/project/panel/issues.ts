import { z } from "zod";
import type { PanelApi, PanelTool } from "./api";
import { run } from "./shared";
import {
  EVIDENCE,
  ISSUE_STATES,
  ISSUE_TEXT_LIMIT,
  type Evidence,
  type IssueState,
} from "../issues";
const ISSUE_FIELDS = {
  id: z.string().optional().describe("Left out, a new one gets the next MM-DD#N"),
  module: z.string().optional().describe("Required for a new one; another moves it"),
  group: z.string().optional().describe('"" ungroups'),
  state: z.enum(ISSUE_STATES).optional(),
  evidence: z
    .enum([...EVIDENCE, ""])
    .optional()
    .describe('"" clears'),
  tags: z.array(z.string()).optional().describe("The whole list"),
  text: z
    .string()
    .optional()
    .describe(`What goes wrong, how common, where, how to fix (≤${ISSUE_TEXT_LIMIT})`),
  objectives: z.array(z.string()).optional().describe("The whole list"),
};

// The issues' tools, the lead's and its workers' alike; a worker passes its
// session, whose folder's commit dates what it writes.
export function issueTools(api: PanelApi, id: string, sessionId?: string): PanelTool[] {
  return [
    {
      name: "list_issues",
      description: "Open and to-decide issues (unless states) by module and group, one line each.",
      shape: {
        module: z.string().optional(),
        states: z.array(z.enum(ISSUE_STATES)).optional(),
        evidence: z.array(z.enum(EVIDENCE)).optional(),
        tag: z.string().optional(),
        objective: z.string().optional(),
        query: z.string().optional().describe("Words in the id or text"),
      },
      handler: (a) =>
        run(() =>
          api.listIssues(id, {
            ...(typeof a.module === "string" && { module: a.module }),
            ...(Array.isArray(a.states) && { states: a.states as IssueState[] }),
            ...(Array.isArray(a.evidence) && { evidence: a.evidence as Evidence[] }),
            ...(typeof a.tag === "string" && { tag: a.tag }),
            ...(typeof a.objective === "string" && { objective: a.objective }),
            ...(typeof a.query === "string" && { query: a.query }),
          }),
        ),
    },
    {
      name: "read_issue",
      description: "An issue in full, or a module or group with its issues.",
      shape: {
        id: z.string().optional(),
        module: z.string().optional(),
        group: z.string().optional(),
      },
      handler: (a) =>
        run(() =>
          api.readIssue(id, {
            ...(typeof a.id === "string" && { id: a.id }),
            ...(typeof a.module === "string" && { module: a.module }),
            ...(typeof a.group === "string" && { group: a.group }),
          }),
        ),
    },
    {
      name: "write_issues",
      description: [
        "Create or change issues, all or none: only the fields given change. Issues are known defects, one file per module, grouped by what one fix settles.",
        "State: open, decision (whether it is a defect is the user's call), accepted (not fixed until a real user hits it). Evidence: R script repro, V probe, H code reading, S still there on an earlier re-test, C another agent's, unchecked. Confirm H or C and raise its evidence before fixing; a fix brings a regression test.",
      ].join(" "),
      shape: { issues: z.array(z.object(ISSUE_FIELDS).strict()) },
      handler: (a) =>
        run(() =>
          api.writeIssues(
            id,
            (Array.isArray(a.issues) ? a.issues : []).map((x: Record<string, unknown>) => ({
              // An empty id or module is one not given.
              ...(typeof x.id === "string" && x.id && { id: x.id }),
              ...(typeof x.module === "string" && x.module && { module: x.module }),
              ...(typeof x.group === "string" && { group: x.group }),
              ...(typeof x.state === "string" && { state: x.state as IssueState }),
              ...(typeof x.evidence === "string" && { evidence: x.evidence as Evidence | "" }),
              ...(Array.isArray(x.tags) && { tags: x.tags.map(String) }),
              ...(typeof x.text === "string" && { text: x.text }),
              ...(Array.isArray(x.objectives) && { objectives: x.objectives.map(String) }),
            })),
            sessionId,
          ),
        ),
    },
    {
      name: "write_issue_group",
      description:
        "Create or change a module (no group) or a group: title (a new one needs it), notes on what its issues share, objectives for all of them; remove drops an empty one.",
      shape: {
        module: z.string(),
        group: z.string().optional(),
        title: z.string().optional(),
        notes: z.string().optional(),
        objectives: z.array(z.string()).optional().describe("The whole list"),
        remove: z.boolean().optional(),
      },
      handler: (a) =>
        run(() =>
          api.writeIssueGroup(id, {
            module: String(a.module),
            ...(typeof a.group === "string" && a.group && { group: a.group }),
            ...(typeof a.title === "string" && { title: a.title }),
            ...(typeof a.notes === "string" && { notes: a.notes }),
            ...(Array.isArray(a.objectives) && { objectives: a.objectives.map(String) }),
            ...(a.remove === true && { remove: true }),
          }),
        ),
    },
    {
      name: "close_issues",
      description:
        "Delete issues whose fix is merged, or that no longer hold; their text comes back in the result.",
      shape: {
        ids: z.array(z.string()),
        fixed_by: z.string().describe("The PR or commit, or why they no longer hold"),
      },
      handler: (a) =>
        run(() =>
          api.closeIssues(
            id,
            Array.isArray(a.ids) ? a.ids.map(String) : [],
            typeof a.fixed_by === "string" ? a.fixed_by : "",
          ),
        ),
    },
  ];
}
