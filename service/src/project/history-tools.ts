import * as path from "path";
import { gitWorktrees } from "../repo/git";
import type { EntryInfo, EntryKind, SessionRow, SqlValue } from "../workspace/history-index";
import { originLabel, type Workspace } from "../workspace/workspace";
import type { ProjectStore, Project } from "./store";
import type { HistorySearch } from "./tools";
import { type ProjectHost, requireProject } from "./project-host";
import { sessionState, oneLine } from "./session-format";
import type { ProjectSessions } from "./project-sessions";

// Of the history tools' output: characters per line and in all of
// read_entry, per cell of query_history; rows of query_history; entries per
// message of read_session.
const LINE_CAP = 4000;
const OUTPUT_CAP = 60_000;
const CELL_CAP = 1000;
const SQL_ROWS = 200;
const ENTRIES_SHOWN = 60;

export class HistoryTools {
  constructor(
    private host: Pick<ProjectHost, "workspaces" | "workspace" | "history" | "loadWorkspace">,
    private store: Pick<ProjectStore, "get" | "list">,
    private sessions: Pick<ProjectSessions, "members">,
  ) {}

  // Any session, by its id: one is only known from a search or a message.
  private readable(sessionId: string): Workspace {
    const w = this.host.workspace(sessionId);
    if (!w) throw new Error(`No session ${sessionId}`);
    return w;
  }

  // Archived sessions that belong to no project, in the project's folders
  // (the repository, folders in it, its worktrees).
  private async history(projectId: string): Promise<Workspace[]> {
    const roots = await gitWorktrees(requireProject(this.store, projectId).root);
    const inside = (cwd: string) => roots.some((r) => cwd === r || cwd.startsWith(`${r}/`));
    return [...this.host.workspaces()].filter(
      (w) => w.isArchived && !w.projectLink && inside(w.cwd),
    );
  }

  // The project a history tool reads: its own, another by name or id, or
  // none for every session ("*").
  private target(projectId: string, project?: string): Project | null {
    if (project === undefined) return requireProject(this.store, projectId);
    if (project === "*") return null;
    const all = this.store.list();
    const byId = all.find((p) => p.id === project);
    if (byId) return byId;
    const named = all.filter((p) => p.name.toLowerCase() === project.toLowerCase());
    if (named.length === 1) return named[0];
    const list = all.map((p) => `${p.id} "${p.name}"`).join(", ");
    throw new Error(
      named.length
        ? `"${project}" names ${named.length} projects; give the id: ${list}`
        : `No project "${project}": ${list}`,
    );
  }

  // What the history tools reach: a project's sessions, its lead's included,
  // and the archived ones of no project in its folders; or every session.
  private async scope(projectId: string, project?: string, session?: string) {
    if (session) return [this.readable(session)];
    const target = this.target(projectId, project);
    const sessions = target
      ? [...new Set([...this.sessions.members(target.id), ...(await this.history(target.id))])]
      : [...this.host.workspaces()];
    return sessions.sort((a, b) => b.lastActivityAt - a.lastActivityAt);
  }

  async searchHistory(projectId: string, a: HistorySearch): Promise<string> {
    const base = this.target(projectId, a.project) ?? requireProject(this.store, projectId);
    const folder = a.folder && path.resolve(base.root, a.folder);
    const sessions = (await this.scope(projectId, a.project, a.session)).filter(
      (w) => !folder || w.cwd === folder || w.cwd.startsWith(`${folder}/`),
    );
    const names = new Map(sessions.map((w) => [w.id, w.name]));
    const kinds: EntryKind[] =
      a.in ?? (a.call ? ["tool_output"] : a.tool ? ["tool_call", "tool_output"] : ["said"]);
    const terms = queryTerms(a.query ?? "");
    const result = await this.host.history.search({
      terms,
      regex: a.regex,
      caseSensitive: a.caseSensitive,
      kinds,
      tool: a.tool,
      call: a.call,
      sessions: sessions.map((w) => w.id),
      message: a.message,
      since: a.since,
      until: a.until,
      depth: a.level,
      limit: a.limit,
      offset: a.offset,
      lines: a.lines,
      context: a.context,
    });
    const listed = terms.length === 0 && !a.regex;
    const out = result.hits.map((h) => {
      const lines: string[] = [];
      let last = -1;
      for (const l of h.lines) {
        if (a.context && last >= 0 && l.n > last + 1) lines.push("  --");
        lines.push(`  ${l.n}${l.match || listed ? ":" : "-"} ${l.text}`);
        last = l.n;
      }
      const call = h.call ? ` · output of #${h.call.entry}: ${oneLine(h.call.head, 100)}` : "";
      const more = h.moreLines
        ? [`  (+${h.moreLines} more ${listed ? "lines" : "matching lines"})`]
        : [];
      return [`- ${entryHeader(h, names.get(h.session))}${call}`, ...lines, ...more].join("\n");
    });
    if (result.more) out.push(`(more: offset ${a.offset + a.limit})`);
    if (out.length === 0) {
      out.push(`(nothing matches in ${kinds.join(", ")})`);
      const elsewhere = Object.entries(result.elsewhere ?? {});
      if (elsewhere.length) {
        out.push(
          `(it does in ${elsewhere.map(([k, n]) => `${n} ${k}`).join(", ")} entries: ask with in)`,
        );
      }
      if (result.tools) {
        out.push(`(the tools used there: ${result.tools.join(", ") || "none"})`);
      }
    }
    if (result.pending) {
      out.push(`(the index is catching up: ${result.pending} messages are not searchable yet)`);
    }
    return out.join("\n");
  }

  async readEntry(
    projectId: string,
    entry: number,
    from: number,
    count: number,
    fromChar: number,
  ): Promise<string> {
    const e = await this.host.history.read(entry, from, count, fromChar);
    if (!e) throw new Error(`No entry #${entry}`);
    const w = this.readable(e.session);
    if (e.lines.length === 0) return `#${e.entry} has ${e.lineCount} lines`;
    const out: string[] = [];
    let size = 0;
    let n = e.from;
    for (const [i, line] of e.lines.entries()) {
      const offset = i === 0 ? fromChar : 0;
      const piece =
        line.length > LINE_CAP
          ? `${line.slice(0, LINE_CAP)}…(the line goes on: from_line ${n} from_char ${offset + LINE_CAP})`
          : line;
      if (out.length && size + piece.length > OUTPUT_CAP) break;
      out.push(`${n}: ${piece}`);
      size += piece.length;
      n++;
    }
    const last = n - 1;
    return [
      `${entryHeader(e, w.name)} — lines ${e.from}–${last} of ${e.lineCount}`,
      ...out,
      ...(last < e.lineCount ? [`(more: from_line ${last + 1})`] : []),
    ].join("\n");
  }

  async readSession(
    projectId: string,
    sessionId: string,
    count: number,
    around?: string,
    tools = false,
    start = false,
  ): Promise<string> {
    const w = this.readable(sessionId);
    if (!this.host.loadWorkspace(w)) throw new Error(`"${w.name}" cannot be loaded`);
    const agents = new Map([...w.agents.values()].map((a) => [a.info.id, a.info.name]));
    const messages = w.getMessages().filter((x) => x.kind !== "system");
    const at = around ? messages.findIndex((m) => m.id === around) : -1;
    if (around && at < 0) throw new Error(`No message ${around} in "${w.name}"`);
    const shown =
      at >= 0
        ? messages.slice(Math.max(0, at - 5), at + 6)
        : start
          ? messages.slice(0, count)
          : messages.slice(-count);
    const out = [
      `Session ${w.id} "${w.name}" in ${w.cwd} — ${w.isArchived ? "archived" : sessionState(w)} · ${messages.length} messages`,
    ];
    const entries = new Map<string, Array<EntryInfo & { head: string }>>();
    for (const e of await this.host.history.entries(
      w.id,
      shown.map((m) => m.id),
    )) {
      const list = entries.get(e.message) ?? [];
      list.push(e);
      entries.set(e.message, list);
    }
    for (const m of shown) {
      const who = m.from
        ? originLabel(m.from)
        : m.kind === "user"
          ? "user"
          : (agents.get(m.agentId ?? "") ?? "agent");
      const calls = (m.events ?? []).filter((e) => e.kind === "tool_use").length;
      const list = entries.get(m.id);
      const said = list?.find((e) => e.kind === "said" && e.depth === 0);
      out.push(
        "",
        `--- ${who} · ${new Date(m.timestamp).toISOString()} · ${m.status}${calls ? ` · ${calls} tool calls` : ""} · ${m.id}`,
        m.content.length > 3000
          ? `${m.content.slice(0, 3000)} …(truncated${said ? `: read_entry #${said.entry}` : ""})`
          : m.content,
      );
      if (!tools) continue;
      const others = list?.filter((e) => e !== said) ?? [];
      if (!list && m.events?.length) {
        out.push("  (not indexed yet)");
        continue;
      }
      for (const e of others.slice(0, ENTRIES_SHOWN)) {
        out.push(
          `  #${e.entry} ${entryLabel(e)} · ${e.lineCount} lines${e.head ? ` · ${oneLine(e.head, 120)}` : ""}`,
        );
      }
      if (others.length > ENTRIES_SHOWN) {
        out.push(
          `  (+${others.length - ENTRIES_SHOWN} more: search_history with session ${w.id} and message ${m.id})`,
        );
      }
    }
    return out.join("\n");
  }

  // One read-only SQL statement over the histories search_history reaches.
  async queryHistory(projectId: string, query: string, project?: string): Promise<string> {
    const sessions: SessionRow[] = (await this.scope(projectId, project)).map((w) => ({
      id: w.id,
      name: w.name,
      cwd: w.cwd,
      project: w.projectLink ? (this.store.get(w.projectLink.projectId)?.name ?? null) : null,
      role: w.projectLink?.role ?? null,
      created_at: w.createdAt,
      last_active: w.lastActivityAt,
      archived_at: w.archivedAt,
    }));
    const r = await this.host.history.sql(query, sessions, SQL_ROWS);
    if (r.rows.length === 0) return "(no rows)";
    const cell = (v: SqlValue): string => {
      if (v == null) return "NULL";
      const t = String(v).replace(/\t/g, "  ").replace(/\n/g, "\\n");
      return t.length > CELL_CAP ? `${t.slice(0, CELL_CAP)}…(${t.length - CELL_CAP} more)` : t;
    };
    return [
      r.columns.join("\t"),
      ...r.rows.map((row) => r.columns.map((c) => cell(row[c])).join("\t")),
      `(${r.rows.length} rows${r.truncated ? `, stopped at ${SQL_ROWS}: narrow it or page with limit/offset` : ""})`,
    ].join("\n");
  }
}

// Words, and "quoted phrases" kept whole.
function queryTerms(query: string): string[] {
  return [...query.matchAll(/"([^"]+)"|(\S+)/g)].map((m) => m[1] ?? m[2]);
}

// What an entry of the history is, on one line.
function entryLabel(e: Pick<EntryInfo, "kind" | "role" | "tool" | "depth">): string {
  const what =
    e.kind === "said" ? `said by ${e.role ?? "?"}` : e.tool ? `${e.kind} ${e.tool}` : e.kind;
  return e.depth > 0 ? `${what}, in a subagent` : what;
}

function entryHeader(e: EntryInfo, name: string | undefined): string {
  return `#${e.entry} · ${e.session} "${name ?? "?"}" · ${new Date(e.ts).toISOString()} · ${entryLabel(e)} · message ${e.message}`;
}
