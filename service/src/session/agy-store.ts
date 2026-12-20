import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { DatabaseSync } from "node:sqlite";

// The conversation agy runs a subagent in. ACP names none (invoke_subagent
// returns at once, session/list leaves subagents out), but agy keeps each
// conversation as `~/.gemini/antigravity-cli/conversations/<id>.db`, and a
// subagent's first step holds the call that started it (agy 1.5.13, snap
// fixture agy/subagent). Read only; a conversation found is then loaded
// over ACP like any other.
const CONVERSATIONS = () => path.join(os.homedir(), ".gemini", "antigravity-cli", "conversations");
const BRAIN_DIR = () => path.join(os.homedir(), ".gemini", "antigravity-cli", "brain");

// Strip agy's "Created At / Completed At" envelope and the "The search for
// ... returned the following summary:" header from a transcript GENERIC step.
export function extractWebSearchSummary(content: string, query: string): string | null {
  const body = content.replace(/^(?:Created At|Completed At):[^\n]*\n/gm, "").trim();
  const prefix = `The search for "${query}" returned the following summary:`;
  if (body.startsWith(prefix)) {
    return body.slice(prefix.length).trim() || null;
  }
  const m = /^The search for "([\s\S]*?)" returned the following summary:\s*\n([\s\S]+)$/.exec(
    body,
  );
  if (m && m[1].trim() === query.trim()) {
    return m[2].trim() || null;
  }
  return null;
}

// agy acp omits rawOutput and content from search_web tool_call_update, but
// writes the full markdown summary and sources to the conversation's
// transcript_full.jsonl as a GENERIC step (agy/search-web).
export function readWebSearchSummary(
  conversationId: string,
  query: string,
  sinceMs?: number,
  brainDir = BRAIN_DIR(),
): string | null {
  if (!conversationId || !query.trim()) return null;
  const logsDir = path.join(brainDir, conversationId, ".system_generated", "logs");
  for (const file of ["transcript_full.jsonl", "transcript.jsonl"]) {
    let raw: string;
    try {
      raw = fs.readFileSync(path.join(logsDir, file), "utf8");
    } catch {
      continue;
    }
    const lines = raw.split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (!line) continue;
      let entry: { type?: string; content?: unknown; created_at?: string };
      try {
        entry = JSON.parse(line) as { type?: string; content?: unknown; created_at?: string };
      } catch {
        continue;
      }
      if (entry.type !== "GENERIC" || typeof entry.content !== "string") continue;
      if (sinceMs && entry.created_at) {
        const ts = Date.parse(entry.created_at);
        if (Number.isFinite(ts) && ts < sinceMs - 10_000) break;
      }
      const summary = extractWebSearchSummary(entry.content, query);
      if (summary) return summary;
    }
  }
  return null;
}

export function findSubagentConversation(callId: string, since: number): string | null {
  let names: string[];
  try {
    names = fs.readdirSync(CONVERSATIONS()).filter((n) => n.endsWith(".db"));
  } catch {
    return null;
  }
  const needle = Buffer.from(callId);
  for (const name of names) {
    const file = path.join(CONVERSATIONS(), name);
    try {
      // Created before the call: not its subagent.
      const st = fs.statSync(file);
      // Where the file system keeps no birth time, its last write.
      if ((st.birthtimeMs || st.mtimeMs) < since - 5_000) continue;
    } catch {
      continue;
    }
    let db: DatabaseSync | null = null;
    try {
      db = new DatabaseSync(file, { readOnly: true });
      const row = db.prepare("SELECT step_payload FROM steps WHERE idx = 0").get() as
        { step_payload: Uint8Array | null } | undefined;
      if (row?.step_payload && Buffer.from(row.step_payload).includes(needle)) {
        return name.slice(0, -".db".length);
      }
    } catch {
      // not one of agy's, or being written
    } finally {
      db?.close();
    }
  }
  return null;
}
