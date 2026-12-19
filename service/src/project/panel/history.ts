import { z } from "zod";
import type { PanelApi, PanelTool } from "./api";
import { run } from "./shared";
import { ENTRY_KINDS, type EntryKind } from "../../workspace/history-index";
// UTC unless the time says otherwise, as the history prints them.
function time(name: string, value: string): number {
  const t = Date.parse(/T\d\d:\d\d(:\d\d(\.\d+)?)?$/.test(value) ? `${value}Z` : value);
  if (Number.isNaN(t)) throw new Error(`${name}: not a date or time: ${value}`);
  return t;
}

const PROJECT_SCOPE = z
  .string()
  .optional()
  .describe('Another project\'s sessions, by name or id; "*" every session there is');

// Reading the project's sessions and history, the lead's and its workers'
// alike: nothing here acts on another session.
export function historyTools(api: PanelApi, id: string): PanelTool[] {
  return [
    {
      name: "read_session",
      description:
        "A session's messages, any project's, live or archived: the last ones, the first (start) or those around a message id; with tools, their tool calls by entry.",
      shape: {
        session_id: z.string(),
        last: z.number().int().min(1).max(50).optional().describe("How many (6)"),
        start: z.boolean().optional(),
        around: z.string().optional(),
        tools: z.boolean().optional(),
      },
      handler: (a) =>
        run(() =>
          api.readSession(
            id,
            String(a.session_id),
            Number(a.last ?? 6),
            typeof a.around === "string" ? a.around : undefined,
            a.tools === true,
            a.start === true,
          ),
        ),
    },
    {
      name: "search_history",
      description:
        "Grep the project's recorded sessions, newest first: a hit is an entry with its matching lines and the ids for read_entry and read_session. Without words or a pattern it lists entries.",
      shape: {
        query: z
          .string()
          .optional()
          .describe('Words all in the entry, any case; "a phrase" keeps its spaces'),
        regex: z
          .string()
          .optional()
          .describe("JavaScript, any case unless case_sensitive; ^ and $ at lines"),
        in: z
          .array(z.enum(ENTRY_KINDS as [EntryKind, ...EntryKind[]]))
          .optional()
          .describe("Default said; with tool, tool_call and tool_output; with call, tool_output"),
        tool: z.string().optional().describe("Bash, Edit, …, or an MCP tool's own name"),
        call: z.string().optional().describe("Outputs of calls holding this text"),
        folder: z.string().optional(),
        session: z.string().optional(),
        message: z.string().optional().describe("A message id in that session"),
        since: z.string().optional().describe("ISO, UTC unless it says"),
        until: z.string().optional(),
        level: z.enum(["main", "subagents"]).optional(),
        lines: z.number().int().min(1).max(50).optional().describe("Per hit (3)"),
        context: z.number().int().min(0).max(20).optional().describe("Around each line (0)"),
        case_sensitive: z.boolean().optional(),
        project: PROJECT_SCOPE,
        limit: z.number().int().min(1).max(100).optional().describe("(20)"),
        offset: z.number().int().min(0).optional(),
      },
      handler: (a) =>
        run(() =>
          api.searchHistory(id, {
            ...(typeof a.query === "string" && { query: a.query }),
            ...(typeof a.regex === "string" && { regex: a.regex }),
            ...(Array.isArray(a.in) && a.in.length > 0 && { in: a.in as EntryKind[] }),
            ...(typeof a.tool === "string" && { tool: a.tool }),
            ...(typeof a.call === "string" && { call: a.call }),
            ...(typeof a.folder === "string" && { folder: a.folder }),
            ...(typeof a.session === "string" && { session: a.session }),
            ...(typeof a.message === "string" && { message: a.message }),
            ...(typeof a.since === "string" && { since: time("since", a.since) }),
            ...(typeof a.until === "string" && { until: time("until", a.until) }),
            ...((a.level === "main" || a.level === "subagents") && { level: a.level }),
            ...(typeof a.lines === "number" && { lines: a.lines }),
            ...(typeof a.context === "number" && { context: a.context }),
            caseSensitive: a.case_sensitive === true,
            ...(typeof a.project === "string" && { project: a.project }),
            limit: Number(a.limit ?? 20),
            offset: Number(a.offset ?? 0),
          }),
        ),
    },
    {
      name: "read_entry",
      description:
        "An entry in full, or some of its lines; from_char reads on in a line that was cut.",
      shape: {
        entry: z.number().int(),
        from_line: z.number().int().min(1).optional(),
        lines: z.number().int().min(1).max(2000).optional().describe("(200)"),
        from_char: z.number().int().min(0).optional(),
      },
      handler: (a) =>
        run(() =>
          api.readEntry(
            id,
            Number(a.entry),
            Number(a.from_line ?? 1),
            Number(a.lines ?? 200),
            Number(a.from_char ?? 0),
          ),
        ),
    },
    {
      name: "query_history",
      description: [
        "One read-only SQLite statement over the sessions search_history reaches, at most 200 rows: for counts, grouping, listing sessions.",
        "Tables: sessions(id, name, cwd, project, role, created_at, last_active, archived_at); entries(id, session, message, ts, kind, role, tool, depth, lines, call, duration_ms, text), call being a tool_output's tool_call id; messages(session, id, seq, ts, kind, status, hash, body JSON).",
        "entries_fts: trigram index of entries.text, rowid = entries.id, for words of 3+ characters (shorter: instr). regexp(pattern, text) and iregexp take JavaScript patterns. Times: ms since the epoch.",
      ].join(" "),
      shape: { sql: z.string(), project: PROJECT_SCOPE },
      handler: (a) =>
        run(() =>
          api.queryHistory(
            id,
            String(a.sql),
            typeof a.project === "string" ? a.project : undefined,
          ),
        ),
    },
  ];
}
