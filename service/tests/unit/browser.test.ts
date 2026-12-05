import { describe, it, expect, beforeAll, afterEach } from "vitest";
import * as fs from "fs";
import * as http from "http";
import * as net from "net";
import * as os from "os";
import * as path from "path";
import { pathToFileURL } from "url";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import {
  BrowserController,
  UnixSocketCdpProxy,
  cd4aConfigPath,
  detectWslChromeUserDataDir,
  ensureBinOnPath,
  syncBrowserSkill,
} from "../../src/browser/setup";

interface BridgeModule {
  defaultChromeUserDataDir(
    channel?: string,
    platform?: NodeJS.Platform,
    homeDir?: string,
    env?: NodeJS.ProcessEnv,
  ): string;
  readDevToolsActivePort(userDataDir: string): { port: number; wsPath: string };
  createBridgeServer(options?: { userDataDir?: string; channel?: string; token?: string }): {
    server: http.Server;
    listen(port?: number, host?: string): Promise<number>;
    close(): Promise<void>;
  };
  parseArgs(argv: string[]): {
    port: number | undefined;
    channel: string;
    userDataDir: string | undefined;
    token: string;
    sshHost: string | undefined;
    remoteSocket: string | undefined;
    remotePort: number | undefined;
    sshArgs: string[];
    help: boolean;
  };
}

let bridgeMod: BridgeModule;

beforeAll(async () => {
  const href = pathToFileURL(path.resolve(__dirname, "../../../scripts/browser-bridge.mjs")).href;
  bridgeMod = (await import(href)) as BridgeModule;
});

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

function mkTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

interface MockChrome {
  port: number;
  wsPath: string;
  seenRequests: Array<{ url: string; headers: http.IncomingHttpHeaders }>;
  close(): Promise<void>;
}

function rawToText(data: RawData): string {
  if (typeof data === "string") return data;
  if (Buffer.isBuffer(data)) return data.toString("utf-8");
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf-8");
  return Buffer.from(data).toString("utf-8");
}

async function startMockChrome(userDataDir: string, wsPath: string): Promise<MockChrome> {
  const seenRequests: Array<{ url: string; headers: http.IncomingHttpHeaders }> = [];
  const server = http.createServer((_req, res) => {
    // Chrome 144+ chrome://inspect/#remote-debugging serves WebSocket only (404 on /json/version).
    res.writeHead(404);
    res.end();
  });
  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    seenRequests.push({ url: req.url ?? "", headers: req.headers });
    if (req.url !== wsPath || req.headers.origin) {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.on("message", (data) => {
        const msg = JSON.parse(rawToText(data)) as { id: number; method: string };
        ws.send(JSON.stringify({ id: msg.id, result: { echoed: msg.method, wsPath } }));
      });
    });
  });

  const port = await new Promise<number>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") reject(new Error("no port"));
      else resolve(addr.port);
    });
  });

  fs.mkdirSync(userDataDir, { recursive: true });
  fs.writeFileSync(path.join(userDataDir, "DevToolsActivePort"), `${port}\n${wsPath}\n`);

  const close = async () => {
    for (const c of wss.clients) c.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  cleanups.push(close);
  return { port, wsPath, seenRequests, close };
}

function wsRoundTrip(
  url: string,
  headers?: Record<string, string>,
): Promise<{ id: number; result: { echoed: string; wsPath: string } }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    ws.once("error", reject);
    ws.once("open", () => {
      ws.send(JSON.stringify({ id: 7, method: "Browser.getVersion" }));
    });
    ws.once("message", (data) => {
      ws.close();
      resolve(
        JSON.parse(rawToText(data)) as { id: number; result: { echoed: string; wsPath: string } },
      );
    });
  });
}

function httpGet(
  url: string,
  headers?: Record<string, string>,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { headers }, (res) => {
      let body = "";
      res.on("data", (c: Buffer) => (body += c.toString("utf-8")));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.once("error", reject);
  });
}

describe("ensureBinOnPath and syncBrowserSkill", () => {
  it("prepends baseDir/node_modules/.bin once and disables update checks", () => {
    const base = mkTmpDir("browser-bin-");
    const binDir = path.join(base, "node_modules", ".bin");
    fs.mkdirSync(binDir, { recursive: true });
    const env: NodeJS.ProcessEnv = { PATH: "/usr/bin:/bin" };

    expect(ensureBinOnPath(base, env)).toBe(true);
    expect(env.PATH).toBe(`${binDir}:/usr/bin:/bin`);
    expect(env.CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS).toBe("1");
    expect(ensureBinOnPath(base, env)).toBe(false);
  });

  it("symlinks skills/browser-control for Claude/Codex/Cursor/agy without touching real dirs", () => {
    const base = mkTmpDir("browser-skill-base-");
    const other = mkTmpDir("browser-skill-other-");
    const home = mkTmpDir("browser-skill-home-");
    const skillSrc = path.join(base, "skills", "browser-control");
    fs.mkdirSync(skillSrc, { recursive: true });
    fs.writeFileSync(path.join(skillSrc, "SKILL.md"), "---\nname: browser-control\n---\n");

    const codexTarget = path.join(home, ".codex", "skills", "browser-control");
    fs.mkdirSync(path.dirname(codexTarget), { recursive: true });
    fs.symlinkSync(other, codexTarget);

    const claudeTarget = path.join(home, ".claude", "skills", "browser-control");
    fs.mkdirSync(claudeTarget, { recursive: true });
    fs.writeFileSync(path.join(claudeTarget, "custom.md"), "user owned");

    const linked = syncBrowserSkill(base, home);
    const geminiTarget = path.join(home, ".gemini", "config", "skills", "browser-control");

    expect(linked.sort()).toEqual([codexTarget, geminiTarget].sort());
    expect(fs.readlinkSync(codexTarget)).toBe(skillSrc);
    expect(fs.readlinkSync(geminiTarget)).toBe(skillSrc);
    expect(fs.lstatSync(claudeTarget).isSymbolicLink()).toBe(false);
    expect(fs.existsSync(path.join(claudeTarget, "custom.md"))).toBe(true);
  });
});

describe("detectWslChromeUserDataDir", () => {
  it("skips built-in Windows folders and prefers a profile with DevToolsActivePort", () => {
    const users = mkTmpDir("wsl-users-");
    const makeProfile = (user: string, file: string) => {
      const dir = path.join(users, user, "AppData", "Local", "Google", "Chrome", "User Data");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, file), "x");
      return dir;
    };
    makeProfile("Public", "DevToolsActivePort");
    makeProfile("Default", "DevToolsActivePort");
    makeProfile("alice", "Local State");
    const bob = makeProfile("bob", "DevToolsActivePort");

    expect(detectWslChromeUserDataDir(users)).toBe(bob);
  });

  it("falls back to Local State when DevToolsActivePort is not yet enabled", () => {
    const users = mkTmpDir("wsl-users-fallback-");
    const alice = path.join(users, "alice", "AppData", "Local", "Google", "Chrome", "User Data");
    fs.mkdirSync(alice, { recursive: true });
    fs.writeFileSync(path.join(alice, "Local State"), "{}");

    expect(detectWslChromeUserDataDir(users)).toBe(alice);
  });
});

describe("BrowserController and UnixSocketCdpProxy", () => {
  it("writes 0600 cd4a config for WSL auto-connect and avoids redundant restarts", async () => {
    const base = mkTmpDir("bc-base-");
    const home = mkTmpDir("bc-home-");
    const users = mkTmpDir("bc-users-");
    const chromeDir = path.join(
      users,
      "13511",
      "AppData",
      "Local",
      "Google",
      "Chrome",
      "User Data",
    );
    fs.mkdirSync(chromeDir, { recursive: true });
    fs.writeFileSync(path.join(chromeDir, "Local State"), "{}");

    let stops = 0;
    const env: NodeJS.ProcessEnv = { PATH: "/usr/bin" };
    const ctrl = new BrowserController(base, {
      homeDir: home,
      env,
      isWsl: () => true,
      usersRoot: users,
      stopDaemon: () => {
        stops++;
      },
    });
    cleanups.push(() => ctrl.close());

    const cfg = { background_new_pages: true, redact_network_headers: true };
    await ctrl.init(cfg);

    const file = cd4aConfigPath(home, env);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(fs.readFileSync(file, "utf-8"))).toEqual({
      autoConnect: true,
      userDataDir: chromeDir,
      backgroundNewPages: true,
      redactNetworkHeaders: true,
      usageStatistics: false,
    });
    expect(stops).toBe(1);

    await ctrl.apply({ ...cfg });
    expect(stops).toBe(1);
  });

  it("writes ws_endpoint + token into 0600 cd4a config", async () => {
    const base = mkTmpDir("bc-ws-base-");
    const home = mkTmpDir("bc-ws-home-");
    let stops = 0;
    const env: NodeJS.ProcessEnv = {};
    const ctrl = new BrowserController(base, {
      homeDir: home,
      env,
      isWsl: () => false,
      stopDaemon: () => {
        stops++;
      },
    });
    cleanups.push(() => ctrl.close());

    await ctrl.apply({
      ws_endpoint: "ws://127.0.0.1:19222/cdp",
      token: "top-secret",
      background_new_pages: false,
      redact_network_headers: true,
      idle_timeout: "30m",
    });

    const parsed = JSON.parse(fs.readFileSync(cd4aConfigPath(home, env), "utf-8")) as Record<
      string,
      unknown
    >;
    expect(parsed).toEqual({
      wsEndpoint: "ws://127.0.0.1:19222/cdp",
      wsHeaders: JSON.stringify({ Authorization: "Bearer top-secret" }),
      backgroundNewPages: false,
      redactNetworkHeaders: true,
      usageStatistics: false,
      idleTimeout: "30m",
    });
    expect(stops).toBe(1);
  });

  it("enforces Bearer auth and bridges WebSocket + HTTP into a Unix socket", async () => {
    const dir = mkTmpDir("uds-proxy-");
    const sockPath = path.join(dir, "remote-cdp.sock");
    const userDataDir = path.join(dir, "chrome");
    const chrome = await startMockChrome(userDataDir, "/devtools/browser/uuid-1");

    // Simulate Mac browser-bridge forwarded onto the Linux Unix socket.
    const bridge = bridgeMod.createBridgeServer({ userDataDir });
    const bridgePort = await bridge.listen(0, "127.0.0.1");
    cleanups.push(() => bridge.close());

    const udsForwarder = net.createServer((client) => {
      const target = net.connect(bridgePort, "127.0.0.1");
      client.pipe(target);
      target.pipe(client);
      client.on("error", () => target.destroy());
      target.on("error", () => client.destroy());
    });
    await new Promise<void>((resolve) => udsForwarder.listen(sockPath, resolve));
    cleanups.push(() => new Promise<void>((resolve) => udsForwarder.close(() => resolve())));

    const proxy = new UnixSocketCdpProxy(sockPath);
    await proxy.listen();
    cleanups.push(() => proxy.close());

    // Unauthenticated HTTP and WS are rejected before touching Chrome.
    const unauthHttp = await httpGet(`${proxy.httpBase}/json/version`);
    expect(unauthHttp.status).toBe(401);
    await expect(wsRoundTrip(proxy.wsEndpoint)).rejects.toThrow(/401/);
    expect(chrome.seenRequests).toHaveLength(0);

    // Authenticated HTTP /json/version succeeds.
    const authHttp = await httpGet(`${proxy.httpBase}/json/version`, {
      Authorization: `Bearer ${proxy.token}`,
    });
    expect(authHttp.status).toBe(200);
    expect(JSON.parse(authHttp.body)).toMatchObject({
      webSocketDebuggerUrl: proxy.wsEndpoint,
    });

    // Authenticated WS round-trips end-to-end through UDS -> Mac bridge -> Chrome.
    const reply = await wsRoundTrip(proxy.wsEndpoint, {
      Authorization: `Bearer ${proxy.token}`,
      Origin: "http://untrusted.example",
    });
    expect(reply).toEqual({
      id: 7,
      result: { echoed: "Browser.getVersion", wsPath: "/devtools/browser/uuid-1" },
    });
    expect(chrome.seenRequests[0].headers.host).toBe(`127.0.0.1:${chrome.port}`);
    expect(chrome.seenRequests[0].headers.origin).toBeUndefined();
    expect(chrome.seenRequests[0].headers.authorization).toBeUndefined();
  });

  it("returns 502 quickly when the forwarded Unix socket is offline", async () => {
    const dir = mkTmpDir("uds-offline-");
    const proxy = new UnixSocketCdpProxy(path.join(dir, "missing.sock"));
    await proxy.listen();
    cleanups.push(() => proxy.close());

    const res = await httpGet(`${proxy.httpBase}/json/version`, {
      Authorization: `Bearer ${proxy.token}`,
    });
    expect(res.status).toBe(502);
    await expect(
      wsRoundTrip(proxy.wsEndpoint, { Authorization: `Bearer ${proxy.token}` }),
    ).rejects.toThrow(/502/);
  });
});

describe("scripts/browser-bridge.mjs", () => {
  it("resolves default Chrome user data dirs and parses CLI args", () => {
    expect(bridgeMod.defaultChromeUserDataDir("stable", "darwin", "/Users/alice")).toBe(
      "/Users/alice/Library/Application Support/Google/Chrome",
    );
    expect(bridgeMod.defaultChromeUserDataDir("canary", "darwin", "/Users/alice")).toBe(
      "/Users/alice/Library/Application Support/Google/Chrome Canary",
    );
    expect(
      bridgeMod.parseArgs([
        "--ssh",
        "devbox",
        "--remote-socket",
        "~/.cache/agent-team/cdp.sock",
        "--ssh-arg",
        "-p",
        "--ssh-arg",
        "2222",
      ]),
    ).toMatchObject({
      sshHost: "devbox",
      remoteSocket: "~/.cache/agent-team/cdp.sock",
      sshArgs: ["-p", "2222"],
    });
    expect(() => bridgeMod.parseArgs(["--port", "abc"])).toThrow(/Invalid port/);
    expect(() => bridgeMod.parseArgs(["--remote-port", "0"])).toThrow(/out of range/);
    expect(() => bridgeMod.parseArgs(["--remote-port", "70000"])).toThrow(/out of range/);
  });

  it("enforces Bearer token, rewrites Host/path, and tracks Chrome restarts", async () => {
    const userDataDir = mkTmpDir("bridge-chrome-");
    const chrome1 = await startMockChrome(userDataDir, "/devtools/browser/first-uuid");
    expect(bridgeMod.readDevToolsActivePort(userDataDir)).toEqual({
      port: chrome1.port,
      wsPath: "/devtools/browser/first-uuid",
    });

    const bridge = bridgeMod.createBridgeServer({ userDataDir, token: "bridge-secret" });
    const port = await bridge.listen(0, "127.0.0.1");
    cleanups.push(() => bridge.close());

    const health = await httpGet(`http://127.0.0.1:${port}/healthz`);
    expect(health.status).toBe(200);

    // Wrong or missing token is rejected before dialing Chrome.
    expect((await httpGet(`http://127.0.0.1:${port}/json/version`)).status).toBe(401);
    await expect(wsRoundTrip(`ws://127.0.0.1:${port}/cdp`)).rejects.toThrow(/401/);
    await expect(
      wsRoundTrip(`ws://127.0.0.1:${port}/cdp`, { Authorization: "Bearer wrong" }),
    ).rejects.toThrow(/401/);
    expect(chrome1.seenRequests).toHaveLength(0);

    // Valid token connects to Chrome #1 with rewritten Host and stripped Origin/Auth.
    const r1 = await wsRoundTrip(`ws://127.0.0.1:${port}/cdp`, {
      Authorization: "Bearer bridge-secret",
      Origin: "http://evil.example",
    });
    expect(r1.result.wsPath).toBe("/devtools/browser/first-uuid");
    expect(chrome1.seenRequests[0].headers.host).toBe(`127.0.0.1:${chrome1.port}`);
    expect(chrome1.seenRequests[0].headers.origin).toBeUndefined();
    expect(chrome1.seenRequests[0].headers.authorization).toBeUndefined();

    // Simulate Chrome restart with a brand new port and UUID: same bridge picks it up immediately.
    await chrome1.close();
    const chrome2 = await startMockChrome(userDataDir, "/devtools/browser/second-uuid");
    const r2 = await wsRoundTrip(`ws://127.0.0.1:${port}/cdp`, {
      Authorization: "Bearer bridge-secret",
    });
    expect(r2.result.wsPath).toBe("/devtools/browser/second-uuid");
    expect(chrome2.seenRequests[0].headers.host).toBe(`127.0.0.1:${chrome2.port}`);
  });

  it("returns 503 when Chrome DevToolsActivePort is missing", async () => {
    const emptyDir = mkTmpDir("bridge-empty-");
    const bridge = bridgeMod.createBridgeServer({ userDataDir: emptyDir, token: "t" });
    const port = await bridge.listen(0, "127.0.0.1");
    cleanups.push(() => bridge.close());

    const res = await httpGet(`http://127.0.0.1:${port}/json/version`, {
      Authorization: "Bearer t",
    });
    expect(res.status).toBe(503);
    await expect(
      wsRoundTrip(`ws://127.0.0.1:${port}/cdp`, { Authorization: "Bearer t" }),
    ).rejects.toThrow(/503/);
  });
});
