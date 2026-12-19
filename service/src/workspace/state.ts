import * as fs from "fs";
import * as path from "path";
import { HistoryDb } from "./history-db";
import type { AgentState, Message, Workspace, WorkspaceState } from "./workspace";
import type { CommandInfo, StreamEvent } from "../session/claude";

const DATA_DIR = ".agent-team";
const CACHE_DIR = "cache";
const LOGS_DIR = "logs";
const INDEX_FILE = "index.json";
const WS_DIR = "workspaces";

interface StateIndex {
  workspaceIds: string[];
}

function ensureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
}

function dataRoot(baseDir: string): string {
  return path.join(baseDir, DATA_DIR);
}

function wsDir(baseDir: string): string {
  return path.join(dataRoot(baseDir), CACHE_DIR, WS_DIR);
}

function indexPath(baseDir: string): string {
  return path.join(dataRoot(baseDir), CACHE_DIR, INDEX_FILE);
}

let tmpCounter = 0;

function writeJson(file: string, data: unknown): void {
  const dir = path.dirname(file);
  ensureDir(dir);
  const tmp = `${file}.${process.pid}-${++tmpCounter}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function readJson<T>(file: string): T | undefined {
  try {
    return JSON.parse(fs.readFileSync(file, "utf-8")) as T;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
}

function readIndex(baseDir: string): string[] {
  const file = indexPath(baseDir);
  try {
    const index = readJson<StateIndex>(file);
    if (index === undefined) return [];
    if (
      !Array.isArray(index?.workspaceIds) ||
      !index.workspaceIds.every((id) => typeof id === "string" && id && path.basename(id) === id)
    ) {
      throw new Error("Invalid workspaceIds");
    }
    return index.workspaceIds;
  } catch (cause) {
    const message = `[state] Cannot read ${file}, leaving the index untouched`;
    console.error(message, cause);
    throw new Error(message, { cause });
  }
}

const unreadable = new Map<string, Set<string>>();

// A workspace is <id>.json, what it is (name, folder, agents), and its
// messages in history.db (history-db.ts), which every workspace shares.
function metaPath(baseDir: string, id: string): string {
  return path.join(wsDir(baseDir), `${id}.json`);
}

export function historyFile(baseDir: string): string {
  return path.join(dataRoot(baseDir), CACHE_DIR, "history.db");
}

// Derived from history.db (history-index.ts); safe to delete.
export function historyIndexFile(baseDir: string): string {
  return path.join(dataRoot(baseDir), CACHE_DIR, "history-index.db");
}

const histories = new Map<string, HistoryDb>();
const recovery = new Map<string, Map<string, (messages: Message[]) => void>>();

export function onHistoryRecovery(
  baseDir: string,
  id: string,
  reconcile: (messages: Message[]) => void,
): void {
  const file = path.resolve(historyFile(baseDir));
  let pending = recovery.get(file);
  if (!pending) {
    pending = new Map();
    recovery.set(file, pending);
  }
  pending.set(id, reconcile);
}

export function historyOf(baseDir: string): HistoryDb {
  const file = path.resolve(historyFile(baseDir));
  let db = histories.get(file);
  if (!db) {
    db = new HistoryDb(file);
    histories.set(file, db);
  }
  return db;
}

export function closeHistory(baseDir: string): void {
  const file = path.resolve(historyFile(baseDir));
  histories.get(file)?.close();
  histories.delete(file);
  recovery.delete(file);
}

// A state without `messages` describes an unloaded (archived) workspace:
// its history stays as it is. `changed` names the messages to write (new
// and removed ones are found anyway); "all" compares every one. True when
// the history changed.
export function saveWorkspace(
  baseDir: string,
  ws: WorkspaceState,
  changed: ReadonlySet<string> | "all" = "all",
): boolean {
  const { messages, ...meta } = ws;
  const wrote = messages ? historyOf(baseDir).save(ws.id, messages, changed) : false;
  writeJson(metaPath(baseDir, ws.id), meta);
  return wrote;
}

// Throws when the history cannot be read: an empty list would be saved
// over it.
export function loadWorkspaceMessages(baseDir: string, workspaceId: string): Message[] {
  const messages = historyOf(baseDir).load(workspaceId);
  const pending = recovery.get(path.resolve(historyFile(baseDir)));
  pending?.get(workspaceId)?.(messages);
  pending?.delete(workspaceId);
  return messages;
}

// The history first: a stop in between leaves a workspace to delete again,
// not rows nothing lists.
export function deleteWorkspaceState(baseDir: string, workspaceId: string): void {
  historyOf(baseDir).delete(workspaceId);
  recovery.get(path.resolve(historyFile(baseDir)))?.delete(workspaceId);
  fs.rmSync(metaPath(baseDir, workspaceId), { force: true });
  const logs = path.join(dataRoot(baseDir), LOGS_DIR, workspaceId);
  fs.rmSync(logs, { recursive: true, force: true });
  ensuredLogDirs.delete(logs);
  unreadable.get(path.resolve(indexPath(baseDir)))?.delete(workspaceId);
}

export function saveIndex(baseDir: string, workspaceIds: string[]): void {
  const file = indexPath(baseDir);
  const retained = unreadable.get(path.resolve(file));
  const ids = new Set(workspaceIds);
  for (const id of readIndex(baseDir)) {
    if (retained?.has(id)) ids.add(id);
  }
  writeJson(file, { workspaceIds: [...ids] });
}

function validTaskNote(note: unknown): boolean {
  if (!note || typeof note !== "object" || Array.isArray(note)) return false;
  const n = note as { id?: unknown; command?: unknown; end?: unknown };
  return (
    typeof n.id === "string" &&
    typeof n.command === "string" &&
    !!n.end &&
    typeof n.end === "object" &&
    !Array.isArray(n.end)
  );
}

function validAgent(agent: AgentState): boolean {
  const config = agent?.session?.config;
  const notes = agent?.session?.pendingTaskNotes;
  const media = agent?.session?.mediaContext;
  return (
    typeof agent?.id === "string" &&
    typeof agent.model === "string" &&
    !!agent.model.trim() &&
    !!config &&
    typeof config === "object" &&
    !Array.isArray(config) &&
    typeof config.cwd === "string" &&
    (config.model === undefined || typeof config.model === "string") &&
    (notes === undefined || (Array.isArray(notes) && notes.every(validTaskNote))) &&
    (media === undefined ||
      (!!media &&
        typeof media === "object" &&
        !Array.isArray(media) &&
        typeof media.bytes === "number" &&
        typeof media.files === "number")) &&
    (agent.delivered === undefined || Array.isArray(agent.delivered?.replies))
  );
}

function readMetadata(file: string, id: string): WorkspaceState | undefined {
  const ws = readJson<WorkspaceState>(file);
  if (ws === undefined) return;
  const link = ws?.projectLink;
  if (
    ws?.id !== id ||
    typeof ws.cwd !== "string" ||
    !Array.isArray(ws.agents) ||
    !ws.agents.every(validAgent) ||
    (link !== undefined &&
      (!link?.projectId ||
        typeof link.projectId !== "string" ||
        (link.role !== "worker" && link.role !== "lead")))
  )
    throw new Error(`Invalid workspace metadata in ${file}`);
  return ws;
}

export function checkWorkspaceMembership(
  baseDir: string,
  workspace: (id: string) => Workspace | undefined,
): void {
  for (const id of readIndex(baseDir)) {
    const live = workspace(id);
    const meta = readMetadata(metaPath(baseDir, id), id);
    if (
      !live ||
      !meta ||
      Array.isArray(meta.messages) ||
      meta.projectLink?.projectId !== live.projectLink?.projectId ||
      meta.projectLink?.role !== live.projectLink?.role
    ) {
      throw new Error(`Cannot determine project membership of workspace ${id}`);
    }
  }
}

export function loadAll(baseDir: string): WorkspaceState[] {
  const ids = readIndex(baseDir);
  const failed = new Set<string>();

  const results: WorkspaceState[] = [];
  for (const id of ids) {
    const file = metaPath(baseDir, id);
    let ws: WorkspaceState | undefined;
    try {
      ws = readMetadata(file, id);
      if (!ws) continue;
    } catch (e) {
      failed.add(id);
      console.error(
        `[state] Cannot read ${file}, keeping its index entry`,
        e instanceof SyntaxError ? "Malformed JSON" : e,
      );
      continue;
    }
    // Saved before history.db: loaded as it is, the first save would drop
    // the history.
    if (Array.isArray(ws.messages)) {
      throw new Error(`${file} still holds its messages, from before history.db`);
    }
    if (ws.messages !== undefined) {
      console.error(`[state] Ignoring invalid messages field in ${file}`);
      delete ws.messages;
    }
    if (stripProviderEnv(ws)) writeJson(file, ws);
    else if ((fs.statSync(file).mode & 0o077) !== 0) fs.chmodSync(file, 0o600);
    // Archived histories stay on disk until opened.
    if (!ws.archivedAt) {
      try {
        ws.messages = loadWorkspaceMessages(baseDir, id);
      } catch (e) {
        // Left unloaded, so nothing saves an empty history over it.
        console.error(`[state] ${id}: history unreadable`, e);
      }
    }
    results.push(ws);
  }
  const key = path.resolve(indexPath(baseDir));
  if (failed.size) unreadable.set(key, failed);
  else unreadable.delete(key);
  return results;
}

// Older builds persisted account tokens and provider keys with the agents.
function stripProviderEnv(ws: WorkspaceState): number {
  let removed = 0;
  for (const a of ws.agents ?? []) {
    if (a.session?.config && "providerEnv" in a.session.config) {
      delete a.session.config.providerEnv;
      removed++;
    }
  }
  return removed;
}

// Thinking fragments are live-view only: the finished block is logged, and
// so are the empty markers of a block's start and end, which date a long
// think or a stalled request.
export function isLoggedEvent(event: StreamEvent): boolean {
  return event.kind !== "thinking_delta" || !event.content;
}

// appendLog runs on every stream event; only stat the directory once per workspace.
const ensuredLogDirs = new Set<string>();

export function appendLog(baseDir: string, workspaceId: string, entry: unknown): void {
  const dir = path.join(dataRoot(baseDir), LOGS_DIR, workspaceId);
  if (!ensuredLogDirs.has(dir)) {
    ensureDir(dir);
    ensuredLogDirs.add(dir);
  }
  const file = path.join(dir, "stream.jsonl");
  fs.appendFileSync(file, JSON.stringify(entry) + "\n");
}

// Small runtime settings persisted outside config.toml (which stays
// user-owned): currently just the default-account override.
export interface RuntimeSettings {
  defaultAccount?: string | null;
  // Last slash-command list reported by the Claude SDK (see Server.commands).
  commands?: CommandInfo[];
}

function settingsPath(baseDir: string): string {
  return path.join(dataRoot(baseDir), CACHE_DIR, "settings.json");
}

export function loadSettings(baseDir: string): RuntimeSettings {
  try {
    return readJson<RuntimeSettings>(settingsPath(baseDir)) ?? {};
  } catch {
    return {};
  }
}

export function saveSettings(baseDir: string, settings: RuntimeSettings): void {
  writeJson(settingsPath(baseDir), settings);
}
