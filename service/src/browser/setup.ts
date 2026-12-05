import { spawn } from "child_process";
import { randomBytes, timingSafeEqual } from "crypto";
import * as fs from "fs";
import * as http from "http";
import * as net from "net";
import * as os from "os";
import * as path from "path";
import type { BrowserConfig } from "../config/config";

const SKIP_WINDOWS_USERS = new Set(["public", "default", "default user", "all users"]);

function expandHome(p: string, homeDir: string): string {
  if (p === "~") return homeDir;
  if (p.startsWith("~/")) return path.join(homeDir, p.slice(2));
  return p;
}

function bearerMatches(header: string | undefined, expected: string): boolean {
  if (!header?.startsWith("Bearer ")) return false;
  const got = Buffer.from(header.slice("Bearer ".length));
  const want = Buffer.from(expected);
  return got.length === want.length && timingSafeEqual(got, want);
}

function findRepoFile(baseDir: string, relPath: string): string | undefined {
  for (const root of [
    baseDir,
    path.resolve(__dirname, ".."),
    path.resolve(__dirname, "../../.."),
  ]) {
    const candidate = path.join(root, relPath);
    if (fs.existsSync(candidate)) return candidate;
  }
  return undefined;
}

export function ensureBinOnPath(baseDir: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!env.CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS) {
    env.CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS = "1";
  }
  const binDir = findRepoFile(baseDir, path.join("node_modules", ".bin"));
  if (!binDir) return false;
  const parts = (env.PATH ?? "").split(path.delimiter).filter(Boolean);
  if (parts.includes(binDir)) return false;
  env.PATH = [binDir, ...parts].join(path.delimiter);
  return true;
}

// Claude + Cursor read ~/.claude/skills, Codex + Cursor read ~/.codex/skills,
// and agy reads ~/.gemini/config/skills. Only symlinks are updated so a user's
// own directory with the same name is never overwritten.
export function syncBrowserSkill(baseDir: string, homeDir: string = os.homedir()): string[] {
  const skillFile = findRepoFile(baseDir, path.join("skills", "browser-control", "SKILL.md"));
  if (!skillFile) return [];
  const src = path.dirname(skillFile);
  const targets = [
    path.join(homeDir, ".claude", "skills", "browser-control"),
    path.join(homeDir, ".codex", "skills", "browser-control"),
    path.join(homeDir, ".gemini", "config", "skills", "browser-control"),
  ];
  const linked: string[] = [];
  for (const target of targets) {
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      let stat: fs.Stats | null = null;
      try {
        stat = fs.lstatSync(target);
      } catch {
        stat = null;
      }
      if (stat) {
        if (!stat.isSymbolicLink()) continue;
        if (fs.readlinkSync(target) === src) {
          linked.push(target);
          continue;
        }
        fs.unlinkSync(target);
      }
      fs.symlinkSync(src, target);
      linked.push(target);
    } catch {
      // Best-effort: a read-only home dir must not prevent server startup.
    }
  }
  return linked;
}

export function isWsl(procVersionPath = "/proc/version"): boolean {
  try {
    return /microsoft|wsl/i.test(fs.readFileSync(procVersionPath, "utf-8"));
  } catch {
    return false;
  }
}

export function detectWslChromeUserDataDir(usersRoot = "/mnt/c/Users"): string | undefined {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(usersRoot, { withFileTypes: true });
  } catch {
    return undefined;
  }
  const candidates: Array<{ dir: string; hasPort: boolean; mtimeMs: number }> = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (SKIP_WINDOWS_USERS.has(entry.name.toLowerCase())) continue;
    const dir = path.join(
      usersRoot,
      entry.name,
      "AppData",
      "Local",
      "Google",
      "Chrome",
      "User Data",
    );
    const portFile = path.join(dir, "DevToolsActivePort");
    const localState = path.join(dir, "Local State");
    try {
      const portStat = fs.statSync(portFile);
      candidates.push({ dir, hasPort: true, mtimeMs: portStat.mtimeMs });
      continue;
    } catch {
      // Fall through to Local State check.
    }
    try {
      const stateStat = fs.statSync(localState);
      candidates.push({ dir, hasPort: false, mtimeMs: stateStat.mtimeMs });
    } catch {
      // Not a Chrome profile directory.
    }
  }
  candidates.sort((a, b) => Number(b.hasPort) - Number(a.hasPort) || b.mtimeMs - a.mtimeMs);
  return candidates[0]?.dir;
}

export function cd4aConfigPath(
  homeDir: string = os.homedir(),
  env: NodeJS.ProcessEnv = process.env,
): string {
  const xdg = env.XDG_CONFIG_HOME;
  if (xdg && path.isAbsolute(xdg)) {
    return path.join(xdg, "cd4a", "config.json");
  }
  return path.join(homeDir, ".config", "cd4a", "config.json");
}

function writeSecretFile(filePath: string, content: string): boolean {
  try {
    if (fs.readFileSync(filePath, "utf-8") === content) {
      fs.chmodSync(filePath, 0o600);
      return false;
    }
  } catch {
    // Missing or unreadable: write fresh.
  }
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}-${randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, content, { mode: 0o600 });
  fs.renameSync(tmp, filePath);
  return true;
}

// chrome-devtools-mcp dials ws:// URLs rather than Unix sockets directly. On a
// multi-user Linux host where SSH reverse-forwards a 0600 Unix socket from Mac,
// this in-process loopback proxy requires a per-boot Bearer token stored only
// in 0600 cd4a/config.json before piping requests into that socket.
export class UnixSocketCdpProxy {
  readonly token = randomBytes(32).toString("hex");
  private server: http.Server;
  private sockets = new Set<net.Socket>();
  private port = 0;

  constructor(readonly socketPath: string) {
    this.server = http.createServer((req, res) => this.handleHttp(req, res));
    this.server.on("upgrade", (req, socket, head) => {
      this.handleUpgrade(req, socket as net.Socket, head);
    });
  }

  get wsEndpoint(): string {
    return `ws://127.0.0.1:${this.port}/cdp`;
  }

  get httpBase(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  listen(): Promise<number> {
    return new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(0, "127.0.0.1", () => {
        const addr = this.server.address();
        if (!addr || typeof addr === "string") {
          reject(new Error("UnixSocketCdpProxy failed to bind a loopback port"));
          return;
        }
        this.port = addr.port;
        resolve(this.port);
      });
    });
  }

  close(): void {
    for (const s of this.sockets) s.destroy();
    this.sockets.clear();
    this.server.close();
  }

  private track(socket: net.Socket): void {
    this.sockets.add(socket);
    socket.on("close", () => this.sockets.delete(socket));
  }

  private handleHttp(req: http.IncomingMessage, res: http.ServerResponse): void {
    if (!bearerMatches(req.headers.authorization, this.token)) {
      res.writeHead(401, { "content-type": "text/plain", connection: "close" });
      res.end("Unauthorized\n");
      return;
    }
    const headers: http.OutgoingHttpHeaders = {};
    for (const [k, v] of Object.entries(req.headers)) {
      const lower = k.toLowerCase();
      if (lower === "authorization" || lower === "origin" || lower === "connection") continue;
      if (v !== undefined) headers[k] = v;
    }
    headers.host = `127.0.0.1:${this.port}`;
    headers.connection = "close";
    const upstream = http.request(
      {
        socketPath: this.socketPath,
        method: req.method,
        path: req.url,
        headers,
      },
      (upRes) => {
        res.writeHead(upRes.statusCode ?? 502, upRes.headers);
        upRes.pipe(res);
      },
    );
    upstream.on("error", (err) => {
      if (!res.headersSent) {
        res.writeHead(502, { "content-type": "text/plain", connection: "close" });
      }
      res.end(`Remote browser socket unavailable (${this.socketPath}): ${err.message}\n`);
    });
    req.pipe(upstream);
  }

  private handleUpgrade(req: http.IncomingMessage, client: net.Socket, head: Buffer): void {
    this.track(client);
    if (!bearerMatches(req.headers.authorization, this.token)) {
      client.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      return;
    }
    const upstream = net.connect(this.socketPath);
    this.track(upstream);
    let connected = false;

    upstream.once("connect", () => {
      if (client.destroyed) {
        upstream.destroy();
        return;
      }
      connected = true;
      const lines = [`${req.method ?? "GET"} ${req.url ?? "/cdp"} HTTP/1.1`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const name = req.rawHeaders[i];
        const value = req.rawHeaders[i + 1];
        const lower = name.toLowerCase();
        if (lower === "authorization" || lower === "origin") continue;
        lines.push(`${name}: ${value}`);
      }
      lines.push("", "");
      upstream.write(lines.join("\r\n"));
      if (head.length > 0) upstream.write(head);
      client.pipe(upstream);
      upstream.pipe(client);
    });

    upstream.on("error", () => {
      if (!connected && !client.destroyed) {
        client.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
      } else {
        client.destroy();
      }
    });
    client.on("error", () => upstream.destroy());
    client.on("close", () => upstream.destroy());
    upstream.on("close", () => client.destroy());
  }
}

export interface BrowserControllerOptions {
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  isWsl?: () => boolean;
  usersRoot?: string;
  stopDaemon?: () => void;
  skipGlobalSideEffects?: boolean;
}

export class BrowserController {
  private proxy: UnixSocketCdpProxy | null = null;
  private appliedKey: string | null = null;
  private pendingKey: string | null = null;
  private generation = 0;
  private readonly homeDir: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly checkWsl: () => boolean;
  private readonly usersRoot: string;
  private readonly stopDaemonFn: () => void;
  private readonly skipGlobalSideEffects: boolean;

  constructor(
    private readonly baseDir: string,
    opts: BrowserControllerOptions = {},
  ) {
    this.homeDir = opts.homeDir ?? os.homedir();
    this.env = opts.env ?? process.env;
    this.checkWsl = opts.isWsl ?? isWsl;
    this.usersRoot = opts.usersRoot ?? "/mnt/c/Users";
    this.skipGlobalSideEffects = opts.skipGlobalSideEffects ?? false;
    this.stopDaemonFn = opts.stopDaemon ?? (() => this.defaultStopDaemon());
  }

  init(config: BrowserConfig | null): Promise<void> {
    if (this.skipGlobalSideEffects) return Promise.resolve();
    ensureBinOnPath(this.baseDir, this.env);
    syncBrowserSkill(this.baseDir, this.homeDir);
    return this.apply(config);
  }

  async apply(config: BrowserConfig | null): Promise<void> {
    if (this.skipGlobalSideEffects) return;
    const key = JSON.stringify(config);
    if (key === this.appliedKey || key === this.pendingKey) return;
    const gen = ++this.generation;
    this.pendingKey = key;

    try {
      if (!config) {
        this.closeProxy();
        this.appliedKey = key;
        return;
      }

      const cd4a: Record<string, unknown> = {
        backgroundNewPages: config.background_new_pages,
        redactNetworkHeaders: config.redact_network_headers,
        usageStatistics: false,
        ...(config.idle_timeout && { idleTimeout: config.idle_timeout }),
      };

      if (config.socket) {
        const nextProxy = new UnixSocketCdpProxy(expandHome(config.socket, this.homeDir));
        try {
          await nextProxy.listen();
        } catch (e) {
          nextProxy.close();
          throw e;
        }
        if (this.generation !== gen) {
          nextProxy.close();
          return;
        }
        this.closeProxy();
        this.proxy = nextProxy;
        cd4a.wsEndpoint = nextProxy.wsEndpoint;
        cd4a.wsHeaders = JSON.stringify({ Authorization: `Bearer ${nextProxy.token}` });
      } else {
        this.closeProxy();
        if (config.ws_endpoint) {
          cd4a.wsEndpoint = config.ws_endpoint;
          if (config.token) {
            cd4a.wsHeaders = JSON.stringify({ Authorization: `Bearer ${config.token}` });
          }
        } else {
          cd4a.autoConnect = true;
          const userDataDir =
            (config.user_data_dir && expandHome(config.user_data_dir, this.homeDir)) ??
            (this.checkWsl() ? detectWslChromeUserDataDir(this.usersRoot) : undefined);
          if (userDataDir) cd4a.userDataDir = userDataDir;
        }
      }

      const filePath = cd4aConfigPath(this.homeDir, this.env);
      const changed = writeSecretFile(filePath, JSON.stringify(cd4a, null, 2) + "\n");
      this.appliedKey = key;
      if (changed) this.stopDaemonFn();
    } finally {
      if (this.generation === gen) this.pendingKey = null;
    }
  }

  close(): void {
    this.generation++;
    this.appliedKey = null;
    this.pendingKey = null;
    this.closeProxy();
  }

  private closeProxy(): void {
    if (!this.proxy) return;
    this.proxy.close();
    this.proxy = null;
  }

  private defaultStopDaemon(): void {
    const bin = findRepoFile(this.baseDir, path.join("node_modules", ".bin", "chrome-devtools"));
    if (!bin) return;
    try {
      const child = spawn(bin, ["stop"], {
        env: this.env,
        stdio: "ignore",
        detached: true,
      });
      child.on("error", () => {});
      child.unref();
    } catch {
      // Best-effort cleanup of a stale daemon.
    }
  }
}
