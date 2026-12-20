// Runs the real server (src/index.ts) in a child process against a scratch
// base dir. HOME points at an empty dir and no agents are seeded, so no
// Claude/Codex session can ever start from here.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFileSync, spawn, ChildProcess } from "child_process";
import * as fs from "fs";
import * as http from "http";
import * as net from "net";
import * as os from "os";
import * as path from "path";
import { pathToFileURL } from "url";
import WebSocket from "ws";
import type { Message, WorkspaceState } from "../../src/workspace/workspace";
import { closeHistory, saveIndex, saveWorkspace } from "../../src/workspace/state";

const ROOT = path.resolve(__dirname, "../../..");
// node with tsx's loader (its "." export), not the tsx CLI: a SIGKILL to the
// CLI leaves the node it starts running, one leaked server per test run.
const TSX_LOADER = pathToFileURL(path.join(ROOT, "node_modules/tsx/dist/loader.mjs")).href;

let base: string;
let child: ChildProcess;
let port: number;
let remote: http.Server;
let remotePort: number;
let cookie: string;

function request(
  pathname: string,
  opts: { method?: string; headers?: Record<string, string>; body?: string | Buffer } = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: pathname,
        method: opts.method ?? "GET",
        headers: opts.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString(),
          }),
        );
      },
    );
    req.on("error", reject);
    req.end(opts.body);
  });
}

function connect(route = "/"): Promise<{
  ws: WebSocket;
  next: (type: string) => Promise<Record<string, unknown>>;
}> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}${route}`, { headers: { Cookie: cookie } });
  const inbox: Record<string, unknown>[] = [];
  const waiters: Array<{ type: string; resolve: (m: Record<string, unknown>) => void }> = [];
  ws.on("message", (raw: Buffer) => {
    const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
    const i = waiters.findIndex((w) => w.type === msg.type);
    if (i >= 0) waiters.splice(i, 1)[0].resolve(msg);
    else inbox.push(msg);
  });
  const next = (type: string) =>
    new Promise<Record<string, unknown>>((resolve) => {
      const i = inbox.findIndex((m) => m.type === type);
      if (i >= 0) resolve(inbox.splice(i, 1)[0]);
      else waiters.push({ type, resolve });
    });
  return new Promise((resolve, reject) => {
    ws.once("open", () => resolve({ ws, next }));
    ws.once("error", reject);
  });
}

// 7 messages; each prompt shares its millisecond with the reply after it.
const HISTORY: Message[] = [0, 1, 2, 3, 4, 5, 6].map((i) => ({
  id: `m${i}`,
  kind: i % 2 ? "agent" : "user",
  agentId: i % 2 ? "a" : null,
  content: `c${i}`,
  timestamp: 1000 + Math.floor(i / 2),
  status: "done",
}));

beforeAll(async () => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), "agent-team-server-"));
  const home = path.join(base, "home");
  const web = path.join(base, "web");
  fs.mkdirSync(home);
  fs.mkdirSync(path.join(web, "icons"), { recursive: true });
  fs.writeFileSync(path.join(web, "index.html"), "<html>app</html>");
  fs.writeFileSync(path.join(web, "secret.jsonl"), "private transcript");
  fs.writeFileSync(path.join(web, "icons", "icon.png"), "png");
  fs.mkdirSync(path.join(web, "assets"));
  fs.writeFileSync(path.join(web, "assets", "KaTeX_Main-Regular-abc123.ttf"), "ttf");

  remote = http.createServer((req, res) => {
    const delay = req.url?.includes("slow") ? 400 : 0;
    setTimeout(() => res.end(`remote:${req.url}`), delay);
  });
  await new Promise<void>((r) => remote.listen(0, "127.0.0.1", r));
  remotePort = (remote.address() as net.AddressInfo).port;

  fs.writeFileSync(
    path.join(base, "config.toml"),
    `[server]
remote_uploads_url = "http://127.0.0.1:${remotePort}/up"
[auth]
username = "u"
password = "p"
session_secret = "s"
[hosts.local]
label = "Local"
type = "local"
`,
  );
  const cache = path.join(base, ".agent-team", "cache");
  fs.mkdirSync(path.join(cache, "workspaces"), { recursive: true });
  const state: WorkspaceState = {
    id: "ws-h",
    name: "h",
    project: "p",
    hostId: "local",
    cwd: base,
    agents: [],
    createdAt: 1,
    messages: HISTORY,
    unread: 3,
  };
  saveWorkspace(base, state);
  saveIndex(base, ["ws-h"]);
  closeHistory(base);

  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: home,
    AGENT_TEAM_PORT: "0",
    AGENT_TEAM_HOST: "127.0.0.1",
    AGENT_TEAM_BASE_DIR: base,
    AGENT_TEAM_WEB_DIR: web,
  };
  const app = path.join(base, "app");
  fs.cpSync(path.join(ROOT, "service/src"), path.join(app, "service/src"), { recursive: true });
  fs.symlinkSync(path.join(ROOT, "node_modules"), path.join(app, "node_modules"), "dir");
  execFileSync("git", ["init", "-q", app]);
  const preview = path.join(app, "dist/webview-preview");
  fs.mkdirSync(path.join(preview, ".releases/test"), { recursive: true });
  fs.writeFileSync(path.join(preview, ".releases/test/index.html"), "<body>preview</body>");
  fs.writeFileSync(
    path.join(preview, ".current.json"),
    JSON.stringify({ buildId: "test", publishedAt: 1, previous: [] }),
  );
  child = spawn(
    process.execPath,
    ["--import", TSX_LOADER, path.join(app, "service/src/index.ts")],
    {
      env,
      cwd: base,
    },
  );
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("server did not start")), 20000);
    child.stdout!.on("data", (d: Buffer) => {
      const listening = /listening on http:\/\/[^:]+:(\d+)/.exec(d.toString());
      if (listening) {
        port = Number(listening[1]);
        clearTimeout(timer);
        resolve();
      }
    });
    child.on("exit", (code) => reject(new Error(`server exited ${code}`)));
  });

  const login = await request("/login", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: "username=u&password=p",
  });
  cookie = String(login.headers["set-cookie"]?.[0]).split(";")[0];
}, 30000);

afterAll(async () => {
  child?.kill("SIGKILL");
  await new Promise<void>((r) => remote?.close(() => r()));
  fs.rmSync(base, { recursive: true, force: true });
});

describe("server auth", () => {
  it("initializes production and preview sockets with the same workspaces and independent builds", async () => {
    const ui = await request("/api/ui", { headers: { Cookie: cookie } });
    expect(ui.status).toBe(200);
    expect(ui.body).not.toContain(base);
    const { productionBuildId, current, previews } = JSON.parse(ui.body) as {
      productionBuildId: string;
      current: { buildId: string };
      previews: { id: string; workspaceIds: string[] }[];
    };
    expect(productionBuildId).toBe(current.buildId);
    expect(previews).toHaveLength(1);
    expect(Array.isArray(previews[0].workspaceIds)).toBe(true);
    const route = "/preview/" + previews[0].id + "/";
    const prod = await connect("/ws");
    const preview = await connect(route + "ws");
    const legacy = await connect(route);
    const init = await prod.next("init");
    expect(init.buildId).toBe(current.buildId);
    expect((await legacy.next("init")).buildId).toBe("test");
    expect(await preview.next("init")).toMatchObject({
      buildId: "test",
      workspaces: init.workspaces,
    });
    const target = path.join(base, "app/dist/webview-preview");
    fs.mkdirSync(path.join(target, ".releases/next"));
    fs.writeFileSync(path.join(target, ".releases/next/index.html"), "<body>next</body>");
    fs.writeFileSync(
      path.join(target, ".tmp"),
      JSON.stringify({
        buildId: "next",
        publishedAt: 2,
        previous: [{ buildId: "test", retiredAt: 2 }],
      }),
    );
    fs.renameSync(path.join(target, ".tmp"), path.join(target, ".current.json"));
    const fresh = await connect(route + "ws");
    const older = await connect(route);
    expect((await fresh.next("init")).buildId).toBe("next");
    expect((await older.next("init")).buildId).toBe("test");
    for (const client of [prod, preview, legacy, fresh, older]) client.ws.close();
    await expect(connect("/preview/deadbeef/ws")).rejects.toThrow();
  });

  it("serves icons publicly but not files reached through them", async () => {
    const icon = await request("/icons/icon.png");
    expect(icon.status).toBe(200);
    expect(icon.headers["cache-control"]).toBe("public, max-age=86400");
    for (const p of [
      "/icons/..%2fsecret.jsonl",
      "/icons/../secret.jsonl",
      "/icons/%2e%2e/index.html",
    ]) {
      const res = await request(p);
      expect(res.status, p).toBe(302);
      expect(res.body).not.toContain("private");
    }
  });

  it("caches content-hashed assets for good, fonts included", async () => {
    const font = await request("/assets/KaTeX_Main-Regular-abc123.ttf", {
      headers: { Cookie: cookie },
    });
    expect(font.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
    expect(font.headers["content-type"]).toBe("font/ttf");
  });

  it("serves uploads sandboxed so they cannot script the app", async () => {
    const up = await request("/upload", {
      method: "POST",
      headers: { Cookie: cookie, "x-filename": "x.html" },
      body: "<script>alert(1)</script>",
    });
    const { url } = JSON.parse(up.body) as { url: string };
    const res = await request(`/${url}`, { headers: { Cookie: cookie } });
    expect(res.status).toBe(200);
    expect(res.headers["content-security-policy"]).toBe("sandbox");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
  });
});

describe("file preview", () => {
  const get = async (query: string) => {
    const res = await request(`/api/file?${query}`, { headers: { Cookie: cookie } });
    return { status: res.status, body: JSON.parse(res.body) as Record<string, unknown> };
  };

  beforeAll(() => {
    fs.mkdirSync(path.join(base, "notes", "deep"), { recursive: true });
    fs.writeFileSync(path.join(base, "notes", "a.ts"), "export const a = 1;\n");
    fs.writeFileSync(path.join(base, "notes", "blob.bin"), Buffer.from([0, 1, 2, 0, 255]));
    fs.writeFileSync(path.join(base, "notes", "pic.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    fs.writeFileSync(path.join(base, "notes", "page.html"), "<script>alert(1)</script>");
    fs.writeFileSync(path.join(base, "notes", "big.log"), "x".repeat(1024 * 1024 + 10));
  });

  it("reads a text file relative to the workspace directory", async () => {
    const { status, body } = await get("ws=ws-h&path=notes/a.ts");
    expect(status).toBe(200);
    expect(body).toMatchObject({
      kind: "text",
      path: path.join(base, "notes", "a.ts"),
      content: "export const a = 1;\n",
      truncated: false,
    });
  });

  it("lists a directory, folders first", async () => {
    const { body } = await get(`ws=ws-h&path=${encodeURIComponent(path.join(base, "notes"))}`);
    expect(body.kind).toBe("dir");
    expect((body.entries as Array<{ name: string }>).map((e) => e.name)).toEqual([
      "deep",
      "a.ts",
      "big.log",
      "blob.bin",
      "page.html",
      "pic.png",
    ]);
  });

  it("tells images and binaries apart from text, and caps large text", async () => {
    expect((await get("ws=ws-h&path=notes/pic.png")).body.kind).toBe("image");
    expect((await get("ws=ws-h&path=notes/blob.bin")).body.kind).toBe("binary");
    const big = (await get("ws=ws-h&path=notes/big.log")).body;
    expect(big).toMatchObject({ kind: "text", truncated: true, size: 1024 * 1024 + 10 });
    expect((big.content as string).length).toBe(1024 * 1024);
  });

  it("serves raw bytes, sandboxed so a previewed page cannot script the app", async () => {
    const pic = await request("/api/file/raw?ws=ws-h&path=notes/pic.png", {
      headers: { Cookie: cookie },
    });
    expect(pic.headers["content-type"]).toBe("image/png");
    const page = await request("/api/file/raw?ws=ws-h&path=notes/page.html", {
      headers: { Cookie: cookie },
    });
    expect(page.headers["content-security-policy"]).toBe("sandbox");
  });

  it("reports a missing file, and needs a login", async () => {
    expect((await get("ws=ws-h&path=notes/nope.txt")).status).toBe(404);
    expect((await request("/api/file?ws=ws-h&path=notes/a.ts")).status).toBe(302);
  });
});

describe("server websocket", () => {
  it("survives a malformed frame from an authenticated client", async () => {
    await new Promise<void>((resolve, reject) => {
      const s = net.connect(port, "127.0.0.1", () => {
        s.write(
          "GET / HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
            `Cookie: ${cookie}\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n` +
            "Sec-WebSocket-Version: 13\r\n\r\n",
        );
      });
      s.once("data", (d: Buffer) => {
        if (!d.toString().startsWith("HTTP/1.1 101")) reject(new Error(d.toString()));
        // Masked text frame whose payload is invalid UTF-8.
        s.write(Buffer.from([0x81, 0x81, 0, 0, 0, 0, 0xff]));
        s.on("close", () => resolve());
      });
    });
    await new Promise((r) => setTimeout(r, 200));
    expect(child.exitCode).toBeNull();
    expect((await request("/", { headers: { Cookie: cookie } })).status).toBe(200);
  });

  it("pages back through history without skipping same-millisecond messages", async () => {
    const { ws, next } = await connect();
    const seen: Message[] = [];
    let before: number | undefined;
    for (let i = 0; i < 10; i++) {
      ws.send(JSON.stringify({ type: "load_messages", workspaceId: "ws-h", before, limit: 2 }));
      const page = await next("workspace_messages");
      const known = new Set(seen.map((m) => m.id));
      seen.unshift(...(page.messages as Message[]).filter((m) => !known.has(m.id)));
      if (!page.hasMore) break;
      before = seen[0].timestamp;
    }
    ws.close();
    expect(seen.map((m) => m.id)).toEqual(HISTORY.map((m) => m.id));
  });

  it("downloads missing images from the remote uploads host without a shell", async () => {
    const { ws, next } = await connect();
    const uploads = path.join(base, "uploads");
    ws.send(
      JSON.stringify({
        type: "send_message",
        workspaceId: "missing",
        content: "hi",
        images: [
          { name: "a", url: "uploads/a.png" },
          { name: "b", url: "uploads/$(touch pwned).png" },
        ],
      }),
    );
    await next("error");
    ws.close();
    expect(fs.readFileSync(path.join(uploads, "a.png"), "utf-8")).toBe("remote:/up/a.png");
    expect(fs.existsSync(path.join(base, "pwned"))).toBe(false);
    expect(fs.existsSync(path.join(uploads, "$(touch pwned).png"))).toBe(false);
  });

  it("keeps the order of sends when one waits on an image download", async () => {
    const { ws, next } = await connect();
    const send = (content: string, images?: Array<{ name: string; url: string }>) =>
      ws.send(JSON.stringify({ type: "send_message", workspaceId: "ws-h", content, images }));
    send("@first look at this", [{ name: "s", url: "uploads/slow.png" }]);
    send("@second then fix it");
    const errors = [(await next("error")).message, (await next("error")).message];
    ws.close();
    expect(errors).toEqual(["Agent not found: first", "Agent not found: second"]);
  });

  it("reads a session on every client once one of them shows it", async () => {
    const phone = await connect();
    const desk = await connect();
    const ui = await request("/api/ui", { headers: { Cookie: cookie } });
    const { previews } = JSON.parse(ui.body) as { previews: { id: string }[] };
    const preview = await connect("/preview/" + previews[0].id + "/ws");
    await preview.next("init");
    const unread = (init: Record<string, unknown>) =>
      (init.workspaces as Array<{ id: string; unread: number }>).find((w) => w.id === "ws-h")!
        .unread;
    expect(unread(await phone.next("init"))).toBeGreaterThan(0);
    await desk.next("init");
    phone.ws.send(JSON.stringify({ type: "mark_seen", workspaceId: "ws-h" }));
    expect(await desk.next("workspace_seen")).toEqual({
      type: "workspace_seen",
      workspaceId: "ws-h",
    });
    expect(await preview.next("workspace_seen")).toEqual({
      type: "workspace_seen",
      workspaceId: "ws-h",
    });
    preview.ws.close();
    await phone.next("workspace_seen");
    phone.ws.close();
    desk.ws.close();
    const later = await connect();
    expect(unread(await later.next("init"))).toBe(0);
    later.ws.close();
  });

  it("adds no agent at an effort its model lacks", async () => {
    const { ws, next } = await connect();
    ws.send(
      JSON.stringify({
        type: "add_agent",
        workspaceId: "ws-h",
        name: "G",
        model: "cursor/gemini-4-argon",
        avatar: "x",
        color: "#888",
        effort: "max",
      }),
    );
    expect((await next("error")).message).toBe("cursor/gemini-4-argon has no effort max");
    ws.close();
  });

  it("adds an agent at the effort chosen, telling every client the levels it takes", async () => {
    const { ws, next } = await connect();
    await next("init");
    ws.send(
      JSON.stringify({
        type: "add_agent",
        workspaceId: "ws-h",
        name: "G",
        model: "cursor/gemini-4-argon",
        avatar: "x",
        color: "#888",
        effort: "high",
      }),
    );
    expect((await next("agent_added")).agent).toMatchObject({
      name: "G",
      effort: "high",
      effortLevels: ["low", "medium", "high"],
    });
    ws.close();
  });

  it("stops turns without a word and says when there is no wake-up to cancel", async () => {
    const { ws, next } = await connect();
    ws.send(JSON.stringify({ type: "interrupt", workspaceId: "ws-h" }));
    ws.send(JSON.stringify({ type: "cancel_wakeup", workspaceId: "ws-h", agentId: "nobody" }));
    expect((await next("error")).message).toBe("No wake-up to cancel");
    ws.close();
  });

  it("makes a new workspace a session of its folder's project, bringing the project once", async () => {
    const { ws, next } = await connect();
    const folder = path.join(base, "fresh");
    fs.mkdirSync(folder, { recursive: true });
    ws.send(JSON.stringify({ type: "create_workspace", name: "first", path: folder }));
    const lead = (await next("workspace_created")).workspace as Record<string, unknown>;
    const project = (await next("project_updated")).project as Record<string, unknown>;
    const first = (await next("workspace_created")).workspace as Record<string, unknown>;
    expect(lead).toMatchObject({ name: "fresh · lead", projectLink: { role: "lead" } });
    expect(project).toMatchObject({ name: "fresh", root: folder, leadWorkspaceId: lead.id });
    // The user's own session: it does not report to the lead until switched on.
    expect(first).toMatchObject({
      name: "first",
      cwd: folder,
      projectLink: { projectId: project.id, role: "worker", unreported: true },
    });
    ws.send(JSON.stringify({ type: "set_reporting", workspaceId: first.id, reports: true }));
    const on = (await next("workspace_updated")).workspace as Record<string, unknown>;
    expect(on).toMatchObject({ id: first.id, projectLink: { role: "worker" } });
    expect((on.projectLink as Record<string, unknown>).unreported).toBeUndefined();
    ws.send(JSON.stringify({ type: "set_reporting", workspaceId: lead.id, reports: false }));
    expect((await next("error")).message).toMatch(/report to its lead/);
    // A name given for the project is the project's only when it brings one.
    ws.send(
      JSON.stringify({ type: "create_workspace", name: "second", path: folder, projectName: "X" }),
    );
    const second = (await next("workspace_created")).workspace as Record<string, unknown>;
    expect(second).toMatchObject({ projectLink: { projectId: project.id, role: "worker" } });
    const other = path.join(base, "other");
    fs.mkdirSync(other, { recursive: true });
    ws.send(
      JSON.stringify({ type: "create_workspace", name: "w", path: other, projectName: " Named " }),
    );
    const named = (await next("workspace_created")).workspace as Record<string, unknown>;
    ws.close();
    expect(named).toMatchObject({ name: "Named · lead", cwd: other });
  });

  it("creates a project with its lead workspace and lists it on connect", async () => {
    const { ws, next } = await connect();
    // Its own folder: the base dir already is a project, brought by a workspace there.
    const root = path.join(base, "demo");
    fs.mkdirSync(root, { recursive: true });
    ws.send(JSON.stringify({ type: "create_project", name: "demo", path: root }));
    const created = (await next("workspace_created")).workspace as Record<string, unknown>;
    const agent = (await next("agent_added")).agent as Record<string, unknown>;
    const project = (await next("project_updated")).project as Record<string, unknown>;
    ws.close();
    expect(created).toMatchObject({
      name: "demo · lead",
      cwd: root,
      projectLink: { projectId: project.id, role: "lead" },
    });
    expect(agent).toMatchObject({ name: "Lead", model: "agy/gemini-4-neon" });
    expect(project).toMatchObject({ name: "demo", root, leadWorkspaceId: created.id });
    expect(
      fs.existsSync(path.join(base, ".agent-team", "projects", String(project.id), "notes")),
    ).toBe(true);

    const again = await connect();
    const init = await again.next("init");
    expect(init.projects).toContainEqual({ ...project, objectives: [] });

    again.ws.send(JSON.stringify({ type: "rename_project", projectId: project.id, name: "demo2" }));
    const renamed = (await again.next("workspace_updated")).workspace as Record<string, unknown>;
    expect(renamed).toMatchObject({ id: created.id, name: "demo2 · lead" });
    expect(((await again.next("project_updated")).project as Record<string, unknown>).name).toBe(
      "demo2",
    );

    // The lead's delete takes the project with it.
    again.ws.send(JSON.stringify({ type: "delete_workspace", workspaceId: created.id }));
    expect((await again.next("workspace_deleted")).workspaceId).toBe(created.id);
    expect((await again.next("project_deleted")).projectId).toBe(project.id);
    again.ws.close();
    expect(fs.existsSync(path.join(base, ".agent-team", "projects", String(project.id)))).toBe(
      false,
    );
  });

  it("hot-reloads [gemini]/[voice] config and broadcasts voiceEnabled without leaking api_key", async () => {
    const configPath = path.join(base, "config.toml");
    const original = fs.readFileSync(configPath, "utf-8");
    const { ws, next } = await connect();
    try {
      const init = await next("init");
      expect((init.config as Record<string, unknown>).voiceEnabled).toBe(false);

      const secret = "AIza-hot-reload-secret-value";
      fs.writeFileSync(configPath, `${original}\n[gemini]\napi_key = "${secret}"\n`);
      const enabledUpdate = await next("config_update");
      expect(enabledUpdate.voiceEnabled).toBe(true);
      expect(JSON.stringify(enabledUpdate)).not.toContain(secret);

      const fresh = await connect();
      const freshInit = await fresh.next("init");
      fresh.ws.close();
      expect((freshInit.config as Record<string, unknown>).voiceEnabled).toBe(true);
      expect(JSON.stringify(freshInit)).not.toContain(secret);

      fs.writeFileSync(configPath, original);
      const disabledUpdate = await next("config_update");
      expect(disabledUpdate.voiceEnabled).toBe(false);
    } finally {
      fs.writeFileSync(configPath, original);
      ws.close();
    }
  }, 15_000);
});
