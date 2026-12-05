#!/usr/bin/env node
// Standalone zero-dependency CDP bridge for forwarding a local Chrome instance
// (Chrome 144+ chrome://inspect/#remote-debugging) over SSH reverse forwarding
// to a remote Linux machine running agent-team.
//
// Copy this single file to macOS (requires Node.js >= 18, no npm install):
//   Unix socket (recommended on multi-user Linux):
//     node browser-bridge.mjs --ssh <linux-host> --remote-socket ~/.cache/agent-team/cdp.sock
//   Loopback TCP + Bearer token (fallback when sshd disables streamlocal forwarding):
//     node browser-bridge.mjs --ssh <linux-host> --remote-port 19222 --token "<secret>"
//   Bridge only (bring your own ssh -R / autossh):
//     node browser-bridge.mjs --port 19222 --token "<secret>"

import { spawn, spawnSync } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const SAFE_REMOTE_PATH = /^(?:~\/|\/)[A-Za-z0-9._/@+-]+$/;

export function defaultChromeUserDataDir(
  channel = "stable",
  platform = process.platform,
  homeDir = os.homedir(),
  env = process.env,
) {
  if (platform === "darwin") {
    const names = {
      stable: "Chrome",
      beta: "Chrome Beta",
      dev: "Chrome Dev",
      canary: "Chrome Canary",
    };
    const folder = names[channel];
    if (!folder) throw new Error(`Unsupported Chrome channel: ${channel}`);
    return path.join(homeDir, "Library", "Application Support", "Google", folder);
  }
  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA || path.join(homeDir, "AppData", "Local");
    const names = {
      stable: "Chrome",
      beta: "Chrome Beta",
      dev: "Chrome Dev",
      canary: "Chrome SxS",
    };
    const folder = names[channel];
    if (!folder) throw new Error(`Unsupported Chrome channel: ${channel}`);
    return path.join(localAppData, "Google", folder, "User Data");
  }
  const names = {
    stable: "google-chrome",
    beta: "google-chrome-beta",
    dev: "google-chrome-unstable",
    canary: "google-chrome-canary",
  };
  const folder = names[channel];
  if (!folder) throw new Error(`Unsupported Chrome channel: ${channel}`);
  return path.join(homeDir, ".config", folder);
}

export function readDevToolsActivePort(userDataDir) {
  const filePath = path.join(userDataDir, "DevToolsActivePort");
  let raw;
  try {
    raw = fs.readFileSync(filePath, "utf-8");
  } catch (err) {
    throw new Error(
      `Could not read ${filePath}. Open Chrome and enable remote debugging at chrome://inspect/#remote-debugging.`,
      { cause: err },
    );
  }
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length < 2) {
    throw new Error(`Invalid DevToolsActivePort in ${filePath}`);
  }
  const port = Number.parseInt(lines[0], 10);
  const wsPath = lines[1];
  if (!Number.isInteger(port) || port <= 0 || port > 65535 || !wsPath.startsWith("/")) {
    throw new Error(`Invalid DevToolsActivePort entry in ${filePath}: ${lines[0]} ${wsPath}`);
  }
  return { port, wsPath };
}

function bearerMatches(header, expected) {
  if (!expected) return true;
  if (typeof header !== "string" || !header.startsWith("Bearer ")) return false;
  const got = Buffer.from(header.slice("Bearer ".length));
  const want = Buffer.from(expected);
  return got.length === want.length && timingSafeEqual(got, want);
}

function safeHost(header, fallbackPort) {
  if (typeof header === "string" && /^[a-zA-Z0-9.:\-[\]]+$/.test(header)) {
    return header;
  }
  return `127.0.0.1:${fallbackPort}`;
}

export function createBridgeServer(options = {}) {
  const userDataDir = options.userDataDir ?? defaultChromeUserDataDir(options.channel ?? "stable");
  const token = options.token || "";
  const sockets = new Set();
  let boundPort = 0;

  const track = (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  };

  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    if (pathname === "/healthz") {
      res.writeHead(200, { "content-type": "text/plain", connection: "close" });
      res.end("ok\n");
      return;
    }
    if (!bearerMatches(req.headers.authorization, token)) {
      res.writeHead(401, { "content-type": "text/plain", connection: "close" });
      res.end("Unauthorized\n");
      return;
    }
    if (pathname === "/json/version" || pathname === "/json/version/") {
      try {
        readDevToolsActivePort(userDataDir);
      } catch (err) {
        res.writeHead(503, { "content-type": "text/plain", connection: "close" });
        res.end(`${err instanceof Error ? err.message : String(err)}\n`);
        return;
      }
      const host = safeHost(req.headers.host, boundPort);
      const body = JSON.stringify({
        Browser: "Chrome (agent-team bridge)",
        "Protocol-Version": "1.3",
        webSocketDebuggerUrl: `ws://${host}/cdp`,
      });
      res.writeHead(200, { "content-type": "application/json", connection: "close" });
      res.end(body);
      return;
    }
    res.writeHead(404, { "content-type": "text/plain", connection: "close" });
    res.end("Not found\n");
  });

  server.on("upgrade", (req, client, head) => {
    track(client);
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    if (pathname !== "/cdp" && !pathname.startsWith("/devtools/browser")) {
      client.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      return;
    }
    if (!bearerMatches(req.headers.authorization, token)) {
      client.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      return;
    }
    let target;
    try {
      target = readDevToolsActivePort(userDataDir);
    } catch {
      client.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
      return;
    }

    const upstream = net.connect({ host: "127.0.0.1", port: target.port });
    track(upstream);
    let connected = false;

    upstream.once("connect", () => {
      if (client.destroyed) {
        upstream.destroy();
        return;
      }
      connected = true;
      // Rewrite the request path to Chrome's active UUID path, force a loopback
      // Host header, and strip Origin/Authorization so Chrome's permission-proxy
      // WebSocket server accepts the upgrade cleanly.
      const lines = [`GET ${target.wsPath} HTTP/1.1`, `Host: 127.0.0.1:${target.port}`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const name = req.rawHeaders[i];
        const value = req.rawHeaders[i + 1];
        const lower = name.toLowerCase();
        if (lower === "host" || lower === "origin" || lower === "authorization") continue;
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
  });

  return {
    server,
    listen(port = 0, host = "127.0.0.1") {
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => {
          const addr = server.address();
          if (!addr || typeof addr === "string") {
            reject(new Error("Bridge failed to bind TCP port"));
            return;
          }
          boundPort = addr.port;
          resolve(boundPort);
        });
      });
    },
    close() {
      for (const s of sockets) s.destroy();
      sockets.clear();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

function shellQuoteRemotePath(remotePath) {
  if (!SAFE_REMOTE_PATH.test(remotePath) || remotePath.includes("..")) {
    throw new Error(`Unsafe remote socket path: ${remotePath}`);
  }
  if (remotePath.startsWith("~/")) {
    return `"$HOME/${remotePath.slice(2)}"`;
  }
  return `'${remotePath}'`;
}

function remoteCleanSocket(sshHost, sshArgs, remoteSocket) {
  const quoted = shellQuoteRemotePath(remoteSocket);
  const cmd = `dir="$(dirname ${quoted})" && mkdir -p "$dir" && (chmod 700 "$dir" 2>/dev/null || true) && rm -f ${quoted}`;
  spawnSync("ssh", [...sshArgs, sshHost, cmd], { stdio: "ignore", timeout: 15_000 });
}

function resolveRemoteSocketPath(sshHost, sshArgs, remoteSocket) {
  if (!remoteSocket.startsWith("~/")) return remoteSocket;
  const res = spawnSync("ssh", [...sshArgs, sshHost, 'printf "%s" "$HOME"'], {
    encoding: "utf-8",
    timeout: 15_000,
  });
  const home = res.status === 0 ? res.stdout.trim() : "";
  if (!home || !home.startsWith("/")) {
    throw new Error(
      `Could not resolve remote $HOME on ${sshHost}; pass an absolute --remote-socket path instead.`,
    );
  }
  return path.posix.join(home, remoteSocket.slice(2));
}

function parsePort(raw, flag, min = 1) {
  if (!/^\d+$/.test(raw)) throw new Error(`Invalid port for ${flag}: ${raw}`);
  const port = Number.parseInt(raw, 10);
  if (port < min || port > 65535) throw new Error(`Port out of range for ${flag}: ${raw}`);
  return port;
}

export function parseArgs(argv) {
  const opts = {
    port: undefined,
    channel: "stable",
    userDataDir: undefined,
    token: process.env.AGENT_TEAM_BROWSER_TOKEN || "",
    explicitToken: false,
    sshHost: undefined,
    remoteSocket: undefined,
    remotePort: undefined,
    sshArgs: [],
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`);
      return argv[++i];
    };
    switch (arg) {
      case "-h":
      case "--help":
        opts.help = true;
        break;
      case "--port":
        opts.port = parsePort(next(), "--port", 0);
        break;
      case "--channel":
        opts.channel = next();
        break;
      case "--user-data-dir":
        opts.userDataDir = next();
        break;
      case "--token":
        opts.token = next();
        opts.explicitToken = true;
        break;
      case "--ssh":
        opts.sshHost = next();
        break;
      case "--remote-socket":
        opts.remoteSocket = next();
        break;
      case "--remote-port":
        opts.remotePort = parsePort(next(), "--remote-port", 1);
        break;
      case "--ssh-arg":
        opts.sshArgs.push(next());
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

function printHelp() {
  console.log(`Usage: node browser-bridge.mjs [options]

Expose local Chrome (chrome://inspect/#remote-debugging) to a remote agent-team host.

Options:
  --ssh <host>             Maintain an auto-reconnecting ssh -R tunnel to <host>
  --remote-socket <path>   Remote Unix socket path for ssh -R (recommended on multi-user Linux)
  --remote-port <port>     Remote loopback TCP port for ssh -R (requires/generates Bearer token)
  --port <port>            Local bridge port on 127.0.0.1 (default: 0 with --ssh, 19222 standalone)
  --token <secret>         Bearer token (or set AGENT_TEAM_BROWSER_TOKEN)
  --channel <name>         Chrome channel: stable | beta | dev | canary (default: stable)
  --user-data-dir <dir>    Override Chrome User Data directory
  --ssh-arg <arg>          Extra argument passed to ssh (repeatable, e.g. --ssh-arg -p --ssh-arg 2222)
  -h, --help               Show this help

Examples:
  node browser-bridge.mjs --ssh devbox --remote-socket ~/.cache/agent-team/cdp.sock
  node browser-bridge.mjs --ssh devbox --remote-port 19222 --token "$AGENT_TEAM_BROWSER_TOKEN"
  node browser-bridge.mjs --port 19222 --token "$AGENT_TEAM_BROWSER_TOKEN"
`);
}

async function runCli() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }
  if (opts.remoteSocket && opts.remotePort) {
    throw new Error("--remote-socket and --remote-port are mutually exclusive");
  }
  if ((opts.remoteSocket || opts.remotePort) && !opts.sshHost) {
    throw new Error("--remote-socket / --remote-port require --ssh <host>");
  }
  if (opts.sshHost && !opts.remoteSocket && !opts.remotePort) {
    throw new Error("--ssh requires either --remote-socket <path> or --remote-port <port>");
  }
  if (opts.remoteSocket && opts.explicitToken) {
    throw new Error(
      "--token cannot be combined with --remote-socket (Unix socket mode uses the 0600 socket and agent-team's per-boot loopback proxy token)",
    );
  }

  let token = opts.remoteSocket ? "" : opts.token;
  if (!token && !opts.remoteSocket) {
    token = randomBytes(24).toString("hex");
    console.log(
      `[browser-bridge] Generated one-time Bearer token (set --token or AGENT_TEAM_BROWSER_TOKEN to reuse).`,
    );
  }

  const userDataDir = opts.userDataDir ?? defaultChromeUserDataDir(opts.channel);
  const localPort = opts.port ?? (opts.sshHost ? 0 : 19222);
  const bridge = createBridgeServer({ userDataDir, token });
  const boundPort = await bridge.listen(localPort, "127.0.0.1");

  console.log(`[browser-bridge] Listening on 127.0.0.1:${boundPort}`);
  console.log(`[browser-bridge] Chrome User Data: ${userDataDir}`);
  try {
    const active = readDevToolsActivePort(userDataDir);
    console.log(`[browser-bridge] Found active Chrome DevTools on 127.0.0.1:${active.port}`);
  } catch (err) {
    console.warn(`[browser-bridge] Warning: ${err instanceof Error ? err.message : String(err)}`);
  }

  let sshChild = null;
  let stopping = false;
  let reconnectTimer = null;

  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    if (reconnectTimer) clearTimeout(reconnectTimer);
    if (sshChild && sshChild.exitCode === null) sshChild.kill("SIGTERM");
    await bridge.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());

  if (!opts.sshHost) {
    console.log(
      "\nAdd to remote config.toml (with your own ssh -R 127.0.0.1:<remote>:127.0.0.1:" +
        boundPort +
        "):",
    );
    console.log(`[browser]\nws_endpoint = "ws://127.0.0.1:${boundPort}/cdp"\ntoken = "${token}"\n`);
    return;
  }

  if (opts.remoteSocket) {
    console.log("\nAdd to remote config.toml:");
    console.log(`[browser]\nsocket = "${opts.remoteSocket}"\n`);
  } else {
    console.log("\nAdd to remote config.toml:");
    console.log(
      `[browser]\nws_endpoint = "ws://127.0.0.1:${opts.remotePort}/cdp"\ntoken = "${token}"\n`,
    );
  }

  let delayMs = 1_000;
  let resolvedRemoteSocket = opts.remoteSocket;

  const connect = () => {
    if (stopping) return;
    let forwardSpec;
    if (opts.remoteSocket) {
      try {
        if (!resolvedRemoteSocket || resolvedRemoteSocket.startsWith("~/")) {
          resolvedRemoteSocket = resolveRemoteSocketPath(
            opts.sshHost,
            opts.sshArgs,
            opts.remoteSocket,
          );
        }
        remoteCleanSocket(opts.sshHost, opts.sshArgs, resolvedRemoteSocket);
      } catch (err) {
        console.error(
          `[browser-bridge] Pre-connect failed: ${err instanceof Error ? err.message : String(err)}`,
        );
        reconnectTimer = setTimeout(connect, delayMs);
        delayMs = Math.min(delayMs * 2, 30_000);
        return;
      }
      forwardSpec = `${resolvedRemoteSocket}:127.0.0.1:${boundPort}`;
    } else {
      forwardSpec = `127.0.0.1:${opts.remotePort}:127.0.0.1:${boundPort}`;
    }

    const startedAt = Date.now();
    console.log(`[browser-bridge] Opening SSH tunnel -R ${forwardSpec} -> ${opts.sshHost}`);
    const child = spawn(
      "ssh",
      [
        "-N",
        "-o",
        "ExitOnForwardFailure=yes",
        "-o",
        "ServerAliveInterval=15",
        "-o",
        "ServerAliveCountMax=3",
        "-R",
        forwardSpec,
        ...opts.sshArgs,
        opts.sshHost,
      ],
      { stdio: "inherit" },
    );
    sshChild = child;
    child.on("close", (code, signal) => {
      if (sshChild === child) sshChild = null;
      if (stopping) return;
      if (Date.now() - startedAt >= 15_000) delayMs = 1_000;
      console.warn(
        `[browser-bridge] SSH tunnel closed (${code ?? signal}); reconnecting in ${Math.round(delayMs / 1000)}s...`,
      );
      reconnectTimer = setTimeout(connect, delayMs);
      delayMs = Math.min(delayMs * 2, 30_000);
    });
  };

  connect();
}

const isMain =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  runCli().catch((err) => {
    console.error(`[browser-bridge] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
