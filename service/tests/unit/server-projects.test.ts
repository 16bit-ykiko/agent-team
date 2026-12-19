// The real Server in-process over a seeded data dir. The Claude SDK is a fake
// that records the options each query starts with and the prompts sent to it,
// and yields only the frames a test emits, so no CLI is spawned; the quota
// probe is stubbed so no API request is made.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import WebSocket from "ws";
import type { Message, WorkspaceState, AgentState } from "../../src/workspace/workspace";
import type { Project } from "../../src/project/store";
import type { Objective } from "../../src/project/objectives";

vi.mock("../../src/server/quota", () => ({
  QuotaMonitor: class {
    entries = [];
    refreshIfStale() {}
    invalidate() {}
    noteCodex() {}
  },
}));

import { Server } from "../../src/server/server";
import { ProjectManager } from "../../src/project/manager";
import { closeHistory, historyOf, saveIndex, saveWorkspace } from "../../src/workspace/state";
import { ClaudeSession, MCP_TEXT_LIMIT } from "../../src/session/claude";
import { CodexSession } from "../../src/session/codex";
import type { RpcMessage } from "../../src/session/codex-rpc";

interface FakeTool {
  name: string;
  handler: (args: Record<string, unknown>) => Promise<{ content: Array<{ text: string }> }>;
}
interface Launch {
  cwd: string | undefined;
  model?: string;
  effort?: string;
  panel?: { instructions: string; tools: FakeTool[] };
  env?: Record<string, string | undefined>;
  prompts: string[];
  emit: (frame: unknown) => void;
}

let launches: Launch[] = [];
const ENV_KEYS = ["HOME", "https_proxy", "HTTPS_PROXY", "http_proxy", "HTTP_PROXY"];
let savedEnv: Record<string, string | undefined>;

beforeEach(() => {
  // Keys are restored one by one: replacing process.env itself detaches it
  // from the real environment os.homedir() reads.
  savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ["https_proxy", "HTTPS_PROXY", "http_proxy", "HTTP_PROXY"]) delete process.env[k];
  launches = [];
  ClaudeSession.sdk = {
    query: ({
      prompt,
      options,
    }: {
      prompt: AsyncIterable<{ message: { content: string } }>;
      options: Record<string, unknown>;
    }) => {
      const servers = options.mcpServers as Record<string, Launch["panel"]> | undefined;
      const frames: unknown[] = [];
      let wake = () => {};
      let closed = false;
      const launch: Launch = {
        cwd: options.cwd as string | undefined,
        model: options.model as string | undefined,
        effort: options.effort as string | undefined,
        panel: servers?.panel,
        env: options.env as Launch["env"],
        prompts: [],
        emit: (frame) => {
          frames.push(frame);
          wake();
        },
      };
      launches.push(launch);
      void (async () => {
        for await (const m of prompt) launch.prompts.push(m.message.content);
      })();
      const next = async (): Promise<IteratorResult<unknown>> => {
        while (!frames.length && !closed) await new Promise<void>((r) => (wake = r));
        return closed ? { value: undefined, done: true } : { value: frames.shift(), done: false };
      };
      return {
        [Symbol.asyncIterator]: () => ({ next }),
        close: () => {
          closed = true;
          wake();
        },
        supportedCommands: () => Promise.resolve([]),
        stopTask: () => Promise.resolve(),
        getContextUsage: () => Promise.resolve(null),
        interrupt: () => Promise.resolve(),
      };
    },
    createSdkMcpServer: (o: { instructions: string; tools: FakeTool[] }) => ({
      instructions: o.instructions,
      tools: o.tools,
    }),
    tool: (name: string, _d: string, _s: unknown, handler: FakeTool["handler"]) => ({
      name,
      handler,
    }),
  } as unknown as typeof ClaudeSession.sdk;
});

afterEach(() => {
  vi.useRealTimers();
  ClaudeSession.sdk = null;
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

const realSetTimeout = globalThis.setTimeout;
const until = async (cond: () => boolean, what: string) => {
  for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => realSetTimeout(r, 10));
  if (!cond()) throw new Error(`timed out waiting for ${what}`);
};

function agent(id: string, name: string, cwd: string): AgentState {
  return {
    id,
    name,
    model: "claude-opus-5-5[1m]",
    avatar: "A",
    color: "#fff",
    isDefault: true,
    session: {
      sessionId: null,
      config: { cwd, backend: "claude", model: "claude-opus-5-5[1m]" },
      usage: {
        input_tokens: 0,
        output_tokens: 0,
        cache_read_tokens: 0,
        cache_creation_tokens: 0,
        turns: 0,
        duration_ms: 0,
      },
    },
  };
}

const HISTORY: Message[] = [
  { id: "h1", kind: "user", agentId: null, content: "old prompt", timestamp: 1000, status: "done" },
  {
    id: "h2",
    kind: "agent",
    agentId: "a-w",
    content: "old reply",
    timestamp: 1001,
    status: "done",
  },
];

// A project "demo" with its lead, one archived worker with history, one live
// worker, and a workspace still linked to a project that no longer exists.
// livePaused, orphanPaused: ms from now (past or future) to the reset the
// live worker's and the orphan's pending rate-limit retries wait for (the
// orphan's is the live one's unless given); liveQueued: a message still queued
// for the live worker.
function seed(
  opts: {
    leadArchived?: boolean;
    livePaused?: number;
    orphanPaused?: number;
    liveQueued?: boolean;
    liveCodex?: boolean;
  } = {},
) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "agent-team-server-projects-"));
  const root = path.join(base, "repo");
  const web = path.join(base, "web");
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(web, { recursive: true });
  fs.mkdirSync(path.join(base, "home"));
  fs.writeFileSync(path.join(web, "index.html"), "<html></html>");
  fs.writeFileSync(path.join(base, "config.toml"), "");
  process.env.HOME = path.join(base, "home");

  const pdir = path.join(base, ".agent-team", "projects", "proj-1");
  fs.mkdirSync(path.join(pdir, "notes"), { recursive: true });
  const project: Project = {
    id: "proj-1",
    name: "demo",
    root,
    leadWorkspaceId: "ws-lead",
    createdAt: 1,
  };
  fs.writeFileSync(path.join(pdir, "project.json"), JSON.stringify(project));
  fs.mkdirSync(path.join(pdir, "objectives", "core"), { recursive: true });
  fs.writeFileSync(
    path.join(pdir, "objectives", "core", "o.toml"),
    'title = "o"\ngoal = "g"\nsessions = ["ws-w", "ws-live"]\n',
  );

  const now = Date.now();
  const paused = (ms?: number) =>
    ms !== undefined && { pausedUntil: now + ms, lastPrompt: "carry on" };
  const cache = path.join(base, ".agent-team", "cache");
  fs.mkdirSync(path.join(cache, "workspaces"), { recursive: true });
  const states: WorkspaceState[] = [
    {
      id: "ws-lead",
      name: "demo · lead",
      project: "repo",
      hostId: "local",
      cwd: root,
      agents: [agent("a-lead", "Lead", root)],
      createdAt: 1,
      archivedAt: opts.leadArchived ? 5 : null,
      messages: [],
      projectLink: { projectId: "proj-1", role: "lead" },
    },
    {
      id: "ws-w",
      name: "worker",
      project: "repo",
      hostId: "local",
      cwd: root,
      agents: [agent("a-w", "Worker", root)],
      createdAt: 1,
      archivedAt: 5,
      messages: HISTORY,
      projectLink: { projectId: "proj-1", role: "worker" },
    },
    {
      id: "ws-live",
      name: "live",
      project: "repo",
      hostId: "local",
      cwd: root,
      agents: [
        {
          ...agent("a-live", "Live", root),
          ...paused(opts.livePaused),
          ...(opts.liveCodex && {
            model: "gpt-6-astra",
            session: {
              sessionId: null,
              config: { cwd: root, backend: "codex" as const, model: "gpt-6-astra" },
              usage: agent("a-live", "Live", root).session.usage,
            },
          }),
        },
      ],
      createdAt: now,
      messages: opts.liveQueued
        ? [
            {
              id: "q1",
              kind: "user",
              agentId: null,
              content: "go on",
              timestamp: now,
              status: "queued",
              queuedFor: "a-live",
              queuedPrompt: "go on",
            },
          ]
        : [],
      projectLink: { projectId: "proj-1", role: "worker" },
    },
    {
      id: "ws-orphan",
      name: "orphan",
      project: "repo",
      hostId: "local",
      cwd: root,
      agents: [{ ...agent("a-o", "O", root), ...paused(opts.orphanPaused ?? opts.livePaused) }],
      createdAt: now,
      messages: [],
      projectLink: { projectId: "proj-gone", role: "worker" },
    },
  ];
  for (const s of states) saveWorkspace(base, s);
  saveIndex(
    base,
    states.map((s) => s.id),
  );
  closeHistory(base);
  return { base, root, web };
}

async function start(base: string, web: string) {
  const server = new Server(0, base, web);
  const port = await server.listening;
  const ws = new WebSocket(`ws://127.0.0.1:${port}/`);
  const frames: Array<Record<string, unknown>> = [];
  ws.on("message", (raw: Buffer) => frames.push(JSON.parse(raw.toString()) as never));
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
  await until(() => frames.some((f) => f.type === "init"), "init");
  const send = (msg: Record<string, unknown>) => ws.send(JSON.stringify(msg));
  const stop = () => {
    ws.close();
    server.close();
  };
  return { server, port, frames, send, stop };
}

// A workspace as saved: what it is, and its history.
const readState = (base: string, id: string): WorkspaceState => {
  const dir = path.join(base, ".agent-team", "cache", "workspaces");
  const meta = JSON.parse(fs.readFileSync(path.join(dir, `${id}.json`), "utf-8")) as WorkspaceState;
  const messages = historyOf(base).load(id);
  closeHistory(base);
  return { ...meta, messages };
};

describe("server restart with projects", () => {
  it("keeps links to projects whose metadata can be repaired", async () => {
    const { base, web } = seed();
    const dir = path.join(base, ".agent-team/projects/proj-gone");
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "project.json"), "{");
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { stop } = await start(base, web);
      stop();
      expect(readState(base, "ws-orphan").projectLink).toEqual({
        projectId: "proj-gone",
        role: "worker",
      });
      expect(log).toHaveBeenCalled();
    } finally {
      log.mockRestore();
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it.each(["index", "unrestored worker", "worker file", "duplicate lead"])(
    "refuses deletion before touching the lead with a broken %s",
    async (broken) => {
      const { base, web } = seed();
      const file = path.join(
        base,
        ".agent-team/cache",
        broken === "index" ? "index.json" : "workspaces/ws-live.json",
      );
      const original = fs.readFileSync(file);
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      if (broken === "unrestored worker") fs.writeFileSync(file, "{");
      if (broken === "duplicate lead") {
        const state = readState(base, "ws-live");
        state.projectLink!.role = "lead";
        saveWorkspace(base, state);
        closeHistory(base);
      }
      const { send, frames, stop } = await start(base, web);
      try {
        if (broken === "index" || broken === "worker file") fs.writeFileSync(file, "{");
        const damaged = fs.readFileSync(file, "utf8");
        send({ type: "delete_project", projectId: "proj-1" });
        await until(
          () => frames.some((f) => f.type === "error" || f.type === "project_deleted"),
          "delete result",
        );
        expect(frames.some((f) => f.type === "error")).toBe(true);
        expect(
          frames.some((f) => f.type === "workspace_deleted" || f.type === "project_deleted"),
        ).toBe(false);
        expect(fs.existsSync(path.join(base, ".agent-team/projects/proj-1/project.json"))).toBe(
          true,
        );
        expect(fs.existsSync(path.join(base, ".agent-team/cache/workspaces/ws-lead.json"))).toBe(
          true,
        );
        expect(fs.readFileSync(file, "utf8")).toBe(damaged);
        send({ type: "send_message", workspaceId: "ws-lead", content: "still here" });
        await until(() => launches.length === 1, "intact lead");
        expect(launches[0].panel).toBeDefined();
      } finally {
        fs.writeFileSync(file, original);
        stop();
        log.mockRestore();
        fs.rmSync(base, { recursive: true, force: true });
      }
    },
  );

  it.each(["delayed history", "future retry", "reporting switch"])(
    "runs the orphan's queued user prompt without retrying obsolete work with a %s",
    async (scenario) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      const { base, web } = seed({ orphanPaused: scenario === "future retry" ? 3600_000 : -1 });
      const state = readState(base, "ws-orphan");
      state.agents[0].delivered = { id: "sent", replies: [] };
      state.messages = [
        { ...HISTORY[0], id: "sent", from: { workspaceId: "old", name: "old", role: "lead" } },
        {
          ...HISTORY[0],
          id: "stale",
          from: { workspaceId: "old", name: "old", role: "panel" },
          status: "queued",
          queuedFor: "a-o",
          queuedPrompt: "stale",
        },
        {
          ...HISTORY[0],
          id: "user",
          status: "queued",
          queuedFor: "a-o",
          queuedPrompt: "user prompt",
          steering: scenario === "delayed history",
        },
      ];
      saveWorkspace(base, state);
      closeHistory(base);
      const db = historyOf(base);
      const load = db.load.bind(db);
      let unavailable = scenario !== "future retry";
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      vi.spyOn(db, "load").mockImplementation((id) => {
        if (unavailable && id === state.id) throw new Error("temporarily offline");
        return load(id);
      });
      const { stop, send, frames } = await start(base, web);
      try {
        unavailable = false;
        if (scenario === "reporting switch") {
          send({ type: "set_reporting", workspaceId: state.id, reports: false });
          await until(
            () =>
              frames.some(
                (f) =>
                  f.type === "workspace_updated" && (f.workspace as WorkspaceState).id === state.id,
              ),
            "recovered workspace",
          );
          const file = path.join(base, ".agent-team/cache/workspaces/ws-orphan.json");
          expect(
            (JSON.parse(fs.readFileSync(file, "utf8")) as WorkspaceState).projectLink,
          ).toBeUndefined();
        }
        await vi.advanceTimersByTimeAsync(1000);
        expect(launches).toHaveLength(1);
        await until(() => launches[0].prompts.length > 0, "queued user prompt");
        expect(launches[0].prompts).toEqual(["user prompt"]);
      } finally {
        stop();
        log.mockRestore();
        fs.rmSync(base, { recursive: true, force: true });
      }
    },
  );

  it("removes only lead and panel work across two restarts after deletion or reporting was switched off", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { base, web } = seed({ livePaused: -1 });
    const ids = ["ws-live", "ws-orphan"];
    for (const id of ids) {
      const state = readState(base, id);
      if (id === "ws-live") state.projectLink!.unreported = true;
      const agent = state.agents[0];
      agent.delivered = { id: "sent", replies: [] };
      const lead = { workspaceId: "ws-lead", name: "lead", role: "lead" as const };
      const queued: Message = {
        id: "user",
        kind: "user",
        agentId: null,
        content: id,
        timestamp: Date.now(),
        status: "queued",
        queuedFor: agent.id,
        queuedPrompt: id,
      };
      state.messages = [
        { ...HISTORY[0], id: "sent", from: lead },
        { ...queued, id: "steered", from: lead, steering: true, queuedPrompt: "stale" },
        { ...queued, id: "panel", from: { ...lead, role: "panel" }, queuedPrompt: "stale" },
        queued,
      ];
      saveWorkspace(base, state);
    }
    closeHistory(base);
    try {
      const first = await start(base, web);
      first.stop();
      vi.clearAllTimers();
      expect(readState(base, "ws-orphan").projectLink).toBeUndefined();
      for (const id of ids) {
        const saved = readState(base, id);
        expect(saved.agents[0].pausedUntil).toBeUndefined();
        expect(saved.agents[0].delivered?.answered).toBe(true);
        expect(saved.messages!.map((m) => m.id)).toEqual(["sent", "user"]);
      }
      const second = await start(base, web);
      try {
        await vi.advanceTimersByTimeAsync(32000);
        await until(() => launches.flatMap((l) => l.prompts).length >= 2, "both user prompts");
        expect(launches.flatMap((l) => l.prompts).sort()).toEqual(ids);
      } finally {
        second.stop();
      }
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it("keeps the lead intact when a worker save fails during project deletion so retry succeeds", async () => {
    const { base, web } = seed();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const { server, frames, send, stop } = await start(base, web);
    try {
      const projects = (server as unknown as { projects: ProjectManager }).projects;
      const projId = projects.list()[0].id;
      const host = (
        projects as unknown as { host: { saveWorkspaceNow: (w: { id: string }) => void } }
      ).host;
      const realSave = host.saveWorkspaceNow.bind(host);
      let failedOnce = false;
      const spy = vi.spyOn(host, "saveWorkspaceNow").mockImplementation((w) => {
        if (!failedOnce && w.id === "ws-live") {
          failedOnce = true;
          throw new Error("simulated worker save failure");
        }
        realSave(w);
      });
      try {
        send({ type: "delete_project", projectId: projId });
        await until(
          () =>
            frames.some(
              (f) => f.type === "error" && String(f.message).includes("simulated worker save"),
            ),
          "deletion error",
        );
      } finally {
        spy.mockRestore();
      }
      // Lead must still be alive so a subsequent delete_project succeeds cleanly.
      expect(projects.list().map((p) => p.id)).toEqual([projId]);
      expect(
        (server as unknown as { workspaces: Map<string, unknown> }).workspaces.has("ws-lead"),
      ).toBe(true);
      send({ type: "delete_project", projectId: projId });
      await until(
        () => frames.some((f) => f.type === "project_deleted" && f.projectId === projId),
        "retry project deletion",
      );
      expect(projects.list()).toEqual([]);
    } finally {
      stop();
      log.mockRestore();
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it("reconciles archived orphan workers on restore and schedules surviving user work after delayed recovery", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { base, web } = seed({ livePaused: -1 });
    const lead = { workspaceId: "ws-lead", name: "lead", role: "lead" as const };

    // 1) Archived worker belonging to a deleted project with stale queued lead instruction.
    const archivedState = readState(base, "ws-w");
    archivedState.projectLink = { projectId: "proj-deleted", role: "worker" };
    archivedState.messages = [
      {
        id: "arch-lead",
        kind: "user",
        agentId: null,
        content: "RUN OLD ARCHIVED TASK",
        timestamp: Date.now(),
        status: "queued",
        queuedFor: archivedState.agents[0].id,
        queuedPrompt: "RUN OLD ARCHIVED TASK",
        from: lead,
      },
    ];
    saveWorkspace(base, archivedState);

    // 2) Live orphan worker whose SQLite history starts unreadable, then recovers via
    // load_messages while holding a far-future obsolete lead retry AND a surviving user prompt.
    const liveState = readState(base, "ws-orphan");
    liveState.agents[0].pausedUntil = Date.now() + 3_600_000;
    liveState.agents[0].lastPrompt = "OLD LEAD RETRY";
    liveState.agents[0].delivered = { id: "sent-lead", replies: [] };
    liveState.messages = [
      { ...HISTORY[0], id: "sent-lead", from: lead },
      {
        id: "user-kept",
        kind: "user",
        agentId: null,
        content: "SURVIVING USER PROMPT",
        timestamp: Date.now(),
        status: "queued",
        queuedFor: liveState.agents[0].id,
        queuedPrompt: "SURVIVING USER PROMPT",
      },
    ];
    saveWorkspace(base, liveState);

    // Corrupt ws-orphan's first row so startup load fails and arms delayed recovery.
    const db = historyOf(base);
    const goodRow = JSON.stringify(liveState.messages[0]);
    const sqlite = (
      db as unknown as { db: { prepare: (sql: string) => { run: (...a: unknown[]) => void } } }
    ).db;
    sqlite
      .prepare("update messages set body = ? where session = ? and id = ?")
      .run("{", "ws-orphan", "sent-lead");
    closeHistory(base);

    const errLog = vi.spyOn(console, "error").mockImplementation(() => {});
    const { frames, send, stop } = await start(base, web);
    try {
      // Repair ws-orphan's history row and open it from the UI before the 1h retry timer.
      const db2 = historyOf(base);
      const sqlite2 = (
        db2 as unknown as { db: { prepare: (sql: string) => { run: (...a: unknown[]) => void } } }
      ).db;
      sqlite2
        .prepare("update messages set body = ? where session = ? and id = ?")
        .run(goodRow, "ws-orphan", "sent-lead");

      send({ type: "load_messages", workspaceId: "ws-orphan" });
      await until(
        () => frames.some((f) => f.type === "workspace_messages" && f.workspaceId === "ws-orphan"),
        "ws-orphan history recovered",
      );
      await vi.advanceTimersByTimeAsync(20_000);
      await until(
        () => launches.flatMap((l) => l.prompts).includes("SURVIVING USER PROMPT"),
        "surviving user prompt scheduled after delayed recovery",
      );
      expect(launches.flatMap((l) => l.prompts)).not.toContain("OLD LEAD RETRY");

      // Unarchive the archived orphan worker and send a fresh user message:
      // obsolete lead task must be stripped on load and never executed.
      send({ type: "unarchive_workspace", workspaceId: "ws-w" });
      send({ type: "send_message", workspaceId: "ws-w", content: "FRESH USER" });
      await until(
        () => launches.flatMap((l) => l.prompts).includes("FRESH USER"),
        "fresh user turn on restored archived worker",
      );
      expect(launches.flatMap((l) => l.prompts)).not.toContain("RUN OLD ARCHIVED TASK");
    } finally {
      stop();
      errLog.mockRestore();
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it("re-attaches the panel tools and delivers to an archived worker without losing its history", async () => {
    const { base, root, web } = seed();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { frames, send, stop } = await start(base, web);
    try {
      const init = frames.find((f) => f.type === "init")!;
      const infos = init.workspaces as Array<{
        id: string;
        projectLink?: unknown;
        archivedAt: number | null;
      }>;
      // Idle far past archive_after_days, but a lead is never auto-archived.
      expect(infos.find((w) => w.id === "ws-lead")).toMatchObject({
        projectLink: { projectId: "proj-1", role: "lead" },
        archivedAt: null,
      });
      expect(infos.find((w) => w.id === "ws-orphan")!.projectLink).toBeUndefined();
      expect((init.projects as Project[]).map((p) => p.id)).toEqual(["proj-1"]);

      send({ type: "send_message", workspaceId: "ws-lead", content: "hello" });
      await until(() => launches.length === 1, "lead query");
      const lead = launches[0].panel;
      expect(lead, "lead launched without the panel MCP server after restart").toBeDefined();
      expect(lead!.instructions).toContain('project "demo"');
      // Past the 2048 characters the CLI would cut them at.
      expect(lead!.instructions.length).toBeGreaterThan(2048);
      expect(launches[0].env?.CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH).toBe(String(MCP_TEXT_LIMIT));
      const tools = Object.fromEntries(lead!.tools.map((t) => [t.name, t]));
      expect(Object.keys(tools)).toEqual(expect.arrayContaining(["message_session"]));

      const reply = await tools.message_session.handler({
        session_id: "ws-w",
        message: "please rebase",
      });
      expect(reply.content[0].text).toBe('Sent to "worker".');
      await until(() => launches.length === 2, "worker query");
      expect(launches[1].cwd).toBe(root);
      expect(launches[1].panel?.tools.map((t) => t.name)).toEqual([
        "report_progress",
        "finish_task",
        "current_task",
        "list_objectives",
        "write_objective",
        "add_items",
        "update_item",
        "list_issues",
        "read_issue",
        "write_issues",
        "write_issue_group",
        "close_issues",
        "project_status",
        "read_session",
        "search_history",
        "read_entry",
        "query_history",
      ]);
      await until(
        () => frames.some((f) => f.type === "new_message" && f.workspaceId === "ws-w"),
        "delivered frame",
      );
      expect(frames).toContainEqual({ type: "workspace_unarchived", workspaceId: "ws-w" });
      const delivered = frames.find((f) => f.type === "new_message" && f.workspaceId === "ws-w")!
        .message as Message;
      expect(delivered).toMatchObject({
        content: "please rebase",
        status: "done",
        from: { workspaceId: "ws-lead", role: "lead" },
      });
    } finally {
      stop();
      log.mockRestore();
    }
    const saved = readState(base, "ws-w");
    expect(saved.archivedAt).toBeNull();
    expect(saved.messages!.map((m) => m.id).slice(0, 2)).toEqual(["h1", "h2"]);
    expect(saved.messages!.some((m) => m.from?.role === "lead")).toBe(true);
    fs.rmSync(base, { recursive: true, force: true });
  });

  it("shows a worker waiting for the user to a client that connects, and once restored", async () => {
    const { base, web } = seed();
    const waiting = (agentId: string): Message[] => [
      {
        id: `${agentId}-t`,
        kind: "user",
        agentId: null,
        content: "do it",
        timestamp: 1000,
        status: "done",
        from: { workspaceId: "ws-lead", name: "lead", role: "lead" },
      },
      {
        id: `${agentId}-r`,
        kind: "agent",
        agentId,
        content: "Which branch?",
        timestamp: 1001,
        status: "done",
      },
    ];
    historyOf(base).save("ws-live", waiting("a-live"), "all");
    historyOf(base).save("ws-w", waiting("a-w"), "all");
    closeHistory(base);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { frames, send, stop, port } = await start(base, web);
    try {
      const infos = frames.find((f) => f.type === "init")!.workspaces as Array<{
        id: string;
        awaitsUser?: boolean;
      }>;
      expect(infos.find((w) => w.id === "ws-live")!.awaitsUser).toBe(true);
      expect(infos.find((w) => w.id === "ws-w")!.awaitsUser).toBeUndefined();
      expect(infos.find((w) => w.id === "ws-lead")!.awaitsUser).toBeUndefined();

      // The user writes to it: what a client that connects now gets, the
      // first is told too.
      send({ type: "send_message", workspaceId: "ws-live", content: "main" });
      await until(() => launches.length === 1, "the turn");
      const other = new WebSocket(`ws://127.0.0.1:${port}/`);
      const got: Array<Record<string, unknown>> = [];
      other.on("message", (raw: Buffer) => got.push(JSON.parse(raw.toString()) as never));
      await until(() => got.some((f) => f.type === "init"), "the second client's list");
      other.close();
      const live = (got.find((f) => f.type === "init")!.workspaces as typeof infos).find(
        (w) => w.id === "ws-live",
      )!;
      expect(live.awaitsUser).toBeUndefined();
      const told = () => {
        const updates = frames
          .filter((f) => f.type === "workspace_updated")
          .map((f) => f.workspace as { id: string; awaitsUser?: boolean })
          .filter((w) => w.id === "ws-live");
        return updates.length > 0 && updates[updates.length - 1].awaitsUser === undefined;
      };
      await until(told, "the first client told it no longer waits");

      send({ type: "unarchive_workspace", workspaceId: "ws-w" });
      const updated = () =>
        frames
          .filter((f) => f.type === "workspace_updated")
          .map((f) => f.workspace as { id: string; awaitsUser?: boolean })
          .filter((w) => w.id === "ws-w");
      await until(() => updated().length > 0, "the restored worker's update");
      expect(updated()[0].awaitsUser).toBe(true);
    } finally {
      stop();
      log.mockRestore();
    }
    fs.rmSync(base, { recursive: true, force: true });
  });

  it("has the projects check a worker whose turn ended or who went idle", async () => {
    const { base, web } = seed();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const idle = vi.spyOn(ProjectManager.prototype, "workerIdle");
    const { send, stop } = await start(base, web);
    try {
      send({ type: "abort", workspaceId: "ws-live" });
      await until(() => idle.mock.calls.length > 0, "the check");
      expect(idle.mock.calls[0][0].id).toBe("ws-live");
    } finally {
      stop();
      idle.mockRestore();
      log.mockRestore();
    }
    fs.rmSync(base, { recursive: true, force: true });
  });

  it("saves a worker's turn a shutdown cut off as cut by the restart, and what drove it", async () => {
    const { base, web } = seed();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { send, stop } = await start(base, web);
    try {
      send({ type: "send_message", workspaceId: "ws-lead", content: "hello" });
      await until(() => launches.length === 1, "lead query");
      const tools = Object.fromEntries(launches[0].panel!.tools.map((t) => [t.name, t]));
      await tools.message_session.handler({ session_id: "ws-live", message: "build it" });
      await until(() => launches.length === 2, "worker query");
    } finally {
      stop();
      log.mockRestore();
    }
    const saved = readState(base, "ws-live");
    const asked = saved.messages!.find((m) => m.content === "build it")!;
    expect(saved.agents[0].delivered).toMatchObject({ id: asked.id, stopped: "restart" });
    fs.rmSync(base, { recursive: true, force: true });
  });

  it("retries the turns a rate limit paused before the restart, one at a time", async () => {
    // Both wait for the same reset, still to come.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { base, web, root } = seed({ livePaused: 7000 });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { stop } = await start(base, web);
    try {
      await vi.advanceTimersByTimeAsync(6999);
      expect(launches).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1);
      await until(() => launches.length === 1, "the first retry");
      expect(launches[0].cwd).toBe(root);
      // The other one waits for its own slot.
      await vi.advanceTimersByTimeAsync(14_999);
      expect(launches).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      await until(() => launches.length === 2, "the second start");
      expect(launches[0].panel).toBeDefined();
      expect(launches[1].panel).toBeUndefined();
    } finally {
      stop();
      log.mockRestore();
    }
    expect(readState(base, "ws-live").agents[0].pausedUntil).toBeUndefined();
    fs.rmSync(base, { recursive: true, force: true });
  });

  it("retries a turn whose limit has reset without waiting behind another's retry hours away", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { base, web } = seed({ livePaused: 3600_000, orphanPaused: -1000 });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { stop } = await start(base, web);
    try {
      await vi.advanceTimersByTimeAsync(1000);
      await until(() => launches.length === 1, "the due retry");
    } finally {
      stop();
      log.mockRestore();
    }
    fs.rmSync(base, { recursive: true, force: true });
  });

  it("starts a queued message and a due retry one slot apart", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { base, web } = seed({ liveQueued: true, orphanPaused: -1000 });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { stop } = await start(base, web);
    try {
      await vi.advanceTimersByTimeAsync(1000);
      await until(() => launches.length === 1, "the first start");
      await vi.advanceTimersByTimeAsync(14_999);
      expect(launches).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      await until(() => launches.length === 2, "the second start");
      expect(launches[0].panel).toBeDefined();
      expect(launches[1].panel).toBeUndefined();
    } finally {
      stop();
      log.mockRestore();
    }
    fs.rmSync(base, { recursive: true, force: true });
  });

  it("runs no retry for a worker archived while it waited for it", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { base, web } = seed({ livePaused: -1000 });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { frames, send, stop } = await start(base, web);
    try {
      send({ type: "archive_workspace", workspaceId: "ws-live" });
      send({ type: "archive_workspace", workspaceId: "ws-orphan" });
      await until(
        () => frames.filter((f) => f.type === "workspace_archived").length === 2,
        "archived workers",
      );
      await vi.advanceTimersByTimeAsync(20_000);
      expect(launches).toEqual([]);
    } finally {
      stop();
      log.mockRestore();
    }
    expect(readState(base, "ws-live").agents[0].pausedUntil).toBeUndefined();
    fs.rmSync(base, { recursive: true, force: true });
  });

  it("archives a lead only with its project, which a session opened again brings back", async () => {
    const { base, web } = seed();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { frames, send, stop } = await start(base, web);
    const archived = () =>
      frames.filter((f) => f.type === "workspace_archived").map((f) => f.workspaceId);
    const project = () =>
      frames.filter((f) => f.type === "project_updated").at(-1)?.project as { archivedAt?: number };
    try {
      send({ type: "archive_workspace", workspaceId: "ws-lead" });
      await until(() => frames.some((f) => f.type === "error"), "the refusal");
      expect(frames.find((f) => f.type === "error")!.message).toBe(
        "A lead goes with its project: archive the project",
      );
      expect(archived()).toEqual([]);

      send({ type: "archive_project", projectId: "proj-1", archived: true });
      await until(() => archived().length === 2, "the project's sessions archived");
      expect(archived().sort()).toEqual(["ws-lead", "ws-live"]);
      expect(project().archivedAt).toBeGreaterThan(0);

      send({ type: "unarchive_workspace", workspaceId: "ws-w" });
      await until(() => project().archivedAt === null, "the project back");
      const unarchived = frames
        .filter((f) => f.type === "workspace_unarchived")
        .map((f) => f.workspaceId);
      expect(unarchived.sort()).toEqual(["ws-lead", "ws-w"]);
    } finally {
      stop();
      log.mockRestore();
    }
    expect(readState(base, "ws-lead").archivedAt).toBeNull();
    expect(readState(base, "ws-live").archivedAt).toBeGreaterThan(0);
    fs.rmSync(base, { recursive: true, force: true });
  });

  it("archives at startup the sessions an archived project still had live", async () => {
    const { base, web } = seed();
    const file = path.join(base, ".agent-team", "projects", "proj-1", "project.json");
    const saved = JSON.parse(fs.readFileSync(file, "utf-8")) as Record<string, unknown>;
    fs.writeFileSync(file, JSON.stringify({ ...saved, archivedAt: 5 }));
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { stop } = await start(base, web);
    stop();
    log.mockRestore();
    for (const id of ["ws-lead", "ws-live"]) {
      expect(readState(base, id).archivedAt).toBeGreaterThan(0);
    }
    fs.rmSync(base, { recursive: true, force: true });
  });

  it("runs a new lead and the workers it starts on the configured project model and effort", async () => {
    const { base, web } = seed();
    fs.writeFileSync(path.join(base, "config.toml"), '[projects]\nmodel = "claude-opus-5-5"\n');
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { frames, send, stop } = await start(base, web);
    try {
      const root = path.join(base, "other");
      fs.mkdirSync(root);
      send({ type: "create_project", name: "other", path: root });
      const created = () =>
        frames.find(
          (f) => f.type === "workspace_created" && (f.workspace as { cwd: string }).cwd === root,
        );
      await until(() => created() !== undefined, "the new lead");
      const leadId = (created()!.workspace as { id: string }).id;
      send({ type: "send_message", workspaceId: leadId, content: "hello" });
      await until(() => launches.length === 1, "lead query");
      expect(launches[0]).toMatchObject({ model: "claude-opus-5-5", effort: "xhigh" });

      const start_session = launches[0].panel!.tools.find((t) => t.name === "start_session")!;
      await start_session.handler({ title: "w", cwd: ".", task: "t" });
      await until(() => launches.length === 2, "worker query");
      expect(launches[1]).toMatchObject({ model: "claude-opus-5-5", effort: "xhigh" });
    } finally {
      stop();
      log.mockRestore();
    }
    fs.rmSync(base, { recursive: true, force: true });
  });

  it("purges archived workers but never an archived lead, and the board forgets them", async () => {
    const { base, web } = seed({ leadArchived: true });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { frames, send, stop } = await start(base, web);
    try {
      send({ type: "purge_archived" });
      await until(
        () => frames.some((f) => f.type === "workspace_deleted" && f.workspaceId === "ws-w"),
        "worker purge",
      );
      await new Promise((r) => setTimeout(r, 50));
      expect(frames.filter((f) => f.type === "workspace_deleted")).toEqual([
        { type: "workspace_deleted", workspaceId: "ws-w" },
      ]);
      expect(frames.some((f) => f.type === "project_deleted")).toBe(false);
      const updated = frames.filter((f) => f.type === "project_updated").pop()!;
      expect((updated.project as { objectives: Objective[] }).objectives[0].sessions).toEqual([
        "ws-live",
      ]);

      // Deleting the project unlinks its live worker; that survives a restart.
      send({ type: "delete_project", projectId: "proj-1" });
      await until(() => frames.some((f) => f.type === "project_deleted"), "project delete");
      expect(frames).toContainEqual({ type: "workspace_deleted", workspaceId: "ws-lead" });
    } finally {
      stop();
    }
    const again = await start(base, web);
    try {
      const init = again.frames.find((f) => f.type === "init")!;
      const infos = init.workspaces as Array<{
        id: string;
        cwd: string;
        projectLink?: { projectId: string; role: string };
      }>;
      expect(fs.existsSync(path.join(base, ".agent-team", "projects", "proj-1"))).toBe(false);
      // Every workspace belongs to its folder's project: the deleted project's
      // live worker joins a new one, with a fresh lead and no memory.
      const live = infos.find((w) => w.id === "ws-live")!;
      const projects = init.projects as Array<Project & { objectives: unknown[] }>;
      expect(projects).toHaveLength(1);
      expect(projects[0]).toMatchObject({ root: live.cwd, objectives: [] });
      expect(projects[0].archivedAt ?? null).toBeNull();
      expect(live.projectLink).toEqual({
        projectId: projects[0].id,
        role: "worker",
        unreported: true,
      });
      expect(infos.map((w) => w.id)).toContain(projects[0].leadWorkspaceId);
    } finally {
      again.stop();
      log.mockRestore();
    }
    fs.rmSync(base, { recursive: true, force: true });
  });
});

describe("rate limits on the server", () => {
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const limit = (rateLimitType: string) => ({
    type: "rate_limit_event",
    rate_limit_info: { status: "rejected", rateLimitType },
    session_id: "s",
  });
  const result = (text: string) => ({
    type: "result",
    subtype: "success",
    result: text,
    session_id: "s",
  });
  // The API-error message the CLI ends each refused turn with (snap
  // fixture claude/usage-limit).
  const refused = {
    type: "assistant",
    message: { content: [{ type: "text", text: "You've hit your session limit · resets 1:50am" }] },
    parent_tool_use_id: null,
    error: "rate_limit",
    session_id: "s",
  };
  const paused = (frames: Array<Record<string, unknown>>) =>
    frames
      .filter((f) => f.type === "new_message")
      .map((f) => (f.message as Message).content)
      .filter((c) => c.includes("hit the 5-hour limit"));

  it("lets the retry the user's message started run through a weekly-limit failover", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { base, web } = seed();
    fs.writeFileSync(path.join(base, "config.toml"), '[accounts.other]\noauth_token = "t"\n');
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { frames, send, stop } = await start(base, web);
    try {
      send({ type: "send_message", workspaceId: "ws-live", content: "P" });
      await until(() => launches[0]?.prompts.length === 1, "the turn");
      launches[0].emit(limit("seven_day"));
      launches[0].emit(refused);
      launches[0].emit({ ...result("limit"), is_error: true });
      await until(() => frames.some((f) => f.type === "default_account"), "the failover");
      send({ type: "send_message", workspaceId: "ws-live", content: "U" });
      await until(() => launches[1]?.prompts.length === 1, "the retried turn");
      await vi.advanceTimersByTimeAsync(1500);
      expect(launches.map((l) => l.prompts)).toEqual([["P"], ["P"]]);
      vi.useRealTimers();
      launches[1].emit(result("done"));
      await until(() => launches[1].prompts.length === 2, "the user's message");
      expect(launches[1].prompts).toEqual(["P", "U"]);
    } finally {
      stop();
      log.mockRestore();
    }
    fs.rmSync(base, { recursive: true, force: true });
  });

  it("waits a Codex weekly limit out to its reset, switching no Claude account", async () => {
    const { base, web } = seed({ liveCodex: true });
    fs.writeFileSync(path.join(base, "config.toml"), '[accounts.other]\noauth_token = "t"\n');
    const resetsAt = Math.floor(Date.now() / 1000) + 3 * 86400;
    // An app-server whose every turn the weekly limit refuses
    // (codex/usage-limit, with the long window spent).
    CodexSession.hooks = {
      transport: () => {
        const listeners: Array<(m: RpcMessage) => void> = [];
        const emit = (m: RpcMessage) => setImmediate(() => listeners.forEach((cb) => cb(m)));
        const params = { threadId: "thr_1" };
        return {
          write: (m) => {
            if (m.id == null || !m.method) return;
            if (m.method === "thread/start")
              emit({ id: m.id, result: { thread: { id: "thr_1" } } });
            else if (m.method !== "turn/start") emit({ id: m.id, result: {} });
            else {
              const turn = { id: "turn_1", status: "inProgress", error: null };
              emit({ id: m.id, result: { turn } });
              emit({ method: "turn/started", params: { ...params, turn } });
              emit({
                method: "account/rateLimits/updated",
                params: {
                  rateLimits: {
                    limitId: "codex",
                    primary: {
                      usedPercent: 30,
                      windowDurationMins: 300,
                      resetsAt: resetsAt - 86400,
                    },
                    secondary: { usedPercent: 100, windowDurationMins: 10080, resetsAt },
                    planType: null,
                  },
                },
              });
              const error = {
                message: "You've hit your usage limit.",
                codexErrorInfo: "usageLimitExceeded",
                additionalDetails: null,
              };
              emit({
                method: "turn/completed",
                params: { ...params, turn: { ...turn, status: "failed", error } },
              });
            }
          },
          onMessage: (cb) => listeners.push(cb),
          onClose: () => {},
          close: () => {},
        };
      },
    };
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { server, frames, send, stop } = await start(base, web);
    try {
      send({ type: "send_message", workspaceId: "ws-live", content: "P" });
      const posted = () =>
        frames.filter((f) => f.type === "new_message").map((f) => (f.message as Message).content);
      await until(() => posted().some((c) => c.includes("weekly limit")), "the pause");
      expect(posted().filter((c) => c.includes("limit"))).toEqual([
        expect.stringMatching(/hit the weekly limit — auto-retrying at /) as string,
      ]);
      expect(frames.some((f) => f.type === "default_account")).toBe(false);
      const entry = (
        server as unknown as {
          workspaces: Map<string, { agents: Map<string, { pausedUntil?: number }> }>;
        }
      ).workspaces
        .get("ws-live")!
        .agents.get("a-live")!;
      expect(entry.pausedUntil).toBe(resetsAt * 1000 + 60_000);
    } finally {
      CodexSession.hooks = null;
      stop();
      log.mockRestore();
    }
    fs.rmSync(base, { recursive: true, force: true });
  });

  it("tells the agent to carry on after a limit on a turn the CLI started itself", async () => {
    const { base, web } = seed();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { frames, send, stop } = await start(base, web);
    try {
      send({ type: "send_message", workspaceId: "ws-live", content: "P" });
      await until(() => launches[0]?.prompts.length === 1, "the turn");
      const q = launches[0];
      q.emit(result("done"));
      q.emit(limit("five_hour"));
      q.emit(refused);
      q.emit({ ...result("limit"), is_error: true });
      await until(() => paused(frames).length > 0, "the pause");
      expect(paused(frames)[0]).toContain("it will be told to carry on at");
    } finally {
      stop();
      log.mockRestore();
    }
    const saved = readState(base, "ws-live").agents[0];
    expect(saved.pausedUntil).toBeDefined();
    expect(saved.lastPrompt).toBeUndefined();
    fs.rmSync(base, { recursive: true, force: true });
  });

  it("reports a wake-up the limit refuses while the retry waits, and keeps that retry", async () => {
    const { base, web } = seed();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { frames, send, stop } = await start(base, web);
    const resetsAt = Math.floor(Date.now() / 1000) + 3600;
    try {
      send({ type: "send_message", workspaceId: "ws-live", content: "P" });
      await until(() => launches[0]?.prompts.length === 1, "the turn");
      const q = launches[0];
      q.emit({
        type: "rate_limit_event",
        rate_limit_info: { status: "rejected", rateLimitType: "five_hour", resetsAt },
        session_id: "s",
      });
      q.emit(refused);
      q.emit({ ...result("limit"), is_error: true });
      await until(() => paused(frames).length > 0, "the pause");
      // A wake-up: the CLI sends no rate_limit_event again, only the refusal.
      // The retry it waits for stands, start slot and all.
      const slots = vi.spyOn(ProjectManager.prototype, "takeStartSlot");
      q.emit(refused);
      q.emit({ ...result("limit"), is_error: true });
      await wait(100);
      expect(paused(frames)).toHaveLength(1);
      expect(slots).not.toHaveBeenCalled();
      slots.mockRestore();
    } finally {
      stop();
      log.mockRestore();
    }
    const saved = readState(base, "ws-live");
    const replies = saved.messages!.filter((m) => m.kind === "agent");
    expect(replies.map((m) => m.status)).toEqual(["error", "error"]);
    expect(replies[1].events?.find((e) => e.kind === "error")?.content).toContain(
      "Usage limit reached (five-hour)",
    );
    expect(saved.agents[0]).toMatchObject({
      pausedUntil: resetsAt * 1000 + 60_000,
      lastPrompt: "P",
    });
    fs.rmSync(base, { recursive: true, force: true });
  });

  it("pauses for no 429 while no usage limit stands", async () => {
    const { base, web } = seed();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { frames, send, stop } = await start(base, web);
    try {
      send({ type: "send_message", workspaceId: "ws-live", content: "P" });
      await until(() => launches[0]?.prompts.length === 1, "the turn");
      const busy = "API Error: Server is temporarily limiting requests (not your usage limit)";
      launches[0].emit({ ...refused, message: { content: [{ type: "text", text: busy }] } });
      launches[0].emit({ ...result(busy), is_error: true });
      await wait(100);
      expect(paused(frames)).toEqual([]);
    } finally {
      stop();
      log.mockRestore();
    }
    const saved = readState(base, "ws-live");
    expect(saved.agents[0].pausedUntil).toBeUndefined();
    const reply = saved.messages!.find((m) => m.kind === "agent");
    expect(reply?.events?.find((e) => e.kind === "error")?.content).toContain(
      "not your usage limit",
    );
    fs.rmSync(base, { recursive: true, force: true });
  });

  it("waits half an hour, not a minute, when a refusal names a reset already past", async () => {
    const { base, web } = seed();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { send, stop } = await start(base, web);
    const before = Date.now();
    try {
      send({ type: "send_message", workspaceId: "ws-live", content: "P" });
      await until(() => launches[0]?.prompts.length === 1, "the turn");
      launches[0].emit({
        type: "rate_limit_event",
        rate_limit_info: {
          status: "rejected",
          rateLimitType: "five_hour",
          resetsAt: Math.floor(before / 1000) - 600,
        },
        session_id: "s",
      });
      launches[0].emit(refused);
      launches[0].emit({ ...result("limit"), is_error: true });
      await wait(100);
    } finally {
      stop();
      log.mockRestore();
    }
    const retryAt = readState(base, "ws-live").agents[0].pausedUntil!;
    expect(retryAt - before).toBeGreaterThanOrEqual(30 * 60_000);
    fs.rmSync(base, { recursive: true, force: true });
  });

  it("saves the workspace once its retry has gone", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { base, web } = seed({ livePaused: -1000 });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { stop } = await start(base, web);
    try {
      await vi.advanceTimersByTimeAsync(1000);
      await until(() => launches.length === 1, "the retry");
      await vi.advanceTimersByTimeAsync(1000);
      await until(
        () => readState(base, "ws-live").agents[0].pausedUntil === undefined,
        "the saved state",
      );
    } finally {
      stop();
      log.mockRestore();
    }
    fs.rmSync(base, { recursive: true, force: true });
  });
});
