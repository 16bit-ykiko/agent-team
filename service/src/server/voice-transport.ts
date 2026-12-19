import * as http from "http";
import * as https from "https";

const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

function defaultPort(protocol: string): string {
  return protocol === "https:" ? "443" : "80";
}

function matchesNoProxy(target: URL, noProxy: string): boolean {
  const host = target.hostname.toLowerCase();
  const port = target.port || defaultPort(target.protocol);
  for (const raw of noProxy.split(",")) {
    const entry = raw.trim().toLowerCase();
    if (!entry) continue;
    if (entry === "*") return true;
    const colon = entry.lastIndexOf(":");
    const hasPort = colon > 0 && !entry.includes("]") && /^\d+$/.test(entry.slice(colon + 1));
    const entryHost = (hasPort ? entry.slice(0, colon) : entry).replace(/^\[|\]$/g, "");
    const entryPort = hasPort ? entry.slice(colon + 1) : null;
    if (entryPort && entryPort !== port) continue;
    if (entryHost.startsWith(".")) {
      if (host === entryHost.slice(1) || host.endsWith(entryHost)) return true;
    } else if (host === entryHost || host.endsWith(`.${entryHost}`)) {
      return true;
    }
  }
  return false;
}

export function proxyUrlFor(target: URL, env: NodeJS.ProcessEnv = process.env): URL | null {
  const noProxy = env.no_proxy || env.NO_PROXY;
  if (noProxy && matchesNoProxy(target, noProxy)) return null;
  const raw =
    target.protocol === "https:"
      ? env.https_proxy || env.HTTPS_PROXY || env.http_proxy || env.HTTP_PROXY
      : env.http_proxy || env.HTTP_PROXY;
  if (!raw?.trim()) return null;
  try {
    return new URL(raw.trim());
  } catch {
    return null;
  }
}

function proxyAuthHeader(proxy: URL): string | undefined {
  if (!proxy.username && !proxy.password) return undefined;
  const creds = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`;
  return `Basic ${Buffer.from(creds).toString("base64")}`;
}

export interface UpstreamResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

export function postUpstream(
  target: URL,
  opts: {
    headers: Record<string, string>;
    body: Buffer;
    timeoutMs?: number;
    env?: NodeJS.ProcessEnv;
  },
): Promise<UpstreamResponse> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const proxy = proxyUrlFor(target, opts.env);
  const headers: Record<string, string> = {
    ...opts.headers,
    "Content-Length": String(opts.body.length),
  };

  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (err: Error | null, res?: UpstreamResponse) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(res!);
    };

    const readResponse = (res: http.IncomingMessage) => {
      const chunks: Buffer[] = [];
      let total = 0;
      res.on("data", (chunk: Buffer) => {
        total += chunk.length;
        if (total <= MAX_RESPONSE_BYTES) chunks.push(chunk);
      });
      res.on("end", () => {
        done(null, {
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks),
        });
      });
      res.on("error", (e) => done(e));
    };

    const attachTimeouts = (req: http.ClientRequest) => {
      req.setTimeout(timeoutMs, () => {
        req.destroy(new Error("Upstream request timed out"));
      });
      req.on("error", (e) => done(e));
    };

    if (proxy && target.protocol === "https:") {
      const targetPort = target.port || "443";
      const authority = `${target.hostname}:${targetPort}`;
      const connectHeaders: Record<string, string> = { Host: authority };
      const auth = proxyAuthHeader(proxy);
      if (auth) connectHeaders["Proxy-Authorization"] = auth;
      const connectMod = proxy.protocol === "https:" ? https : http;
      const connectReq = connectMod.request({
        hostname: proxy.hostname,
        port: proxy.port || defaultPort(proxy.protocol),
        method: "CONNECT",
        path: authority,
        headers: connectHeaders,
      });
      attachTimeouts(connectReq);
      connectReq.on("connect", (proxyRes, socket) => {
        if ((proxyRes.statusCode ?? 0) !== 200) {
          socket.destroy();
          done(new Error(`Proxy CONNECT failed (${proxyRes.statusCode ?? 0})`));
          return;
        }
        const req = https.request(
          {
            hostname: target.hostname,
            port: Number(targetPort),
            path: `${target.pathname}${target.search}`,
            method: "POST",
            headers,
            socket,
            servername: target.hostname,
            agent: false,
          } as https.RequestOptions,
          readResponse,
        );
        attachTimeouts(req);
        req.end(opts.body);
      });
      connectReq.end();
      return;
    }

    if (proxy && target.protocol === "http:") {
      const auth = proxyAuthHeader(proxy);
      const fwdHeaders: Record<string, string> = {
        Host: target.host,
        ...headers,
        ...(auth && { "Proxy-Authorization": auth }),
      };
      const proxyMod = proxy.protocol === "https:" ? https : http;
      const req = proxyMod.request(
        {
          hostname: proxy.hostname,
          port: proxy.port || defaultPort(proxy.protocol),
          method: "POST",
          path: target.href,
          headers: fwdHeaders,
          agent: false,
        },
        readResponse,
      );
      attachTimeouts(req);
      req.end(opts.body);
      return;
    }

    const mod = target.protocol === "https:" ? https : http;
    const req = mod.request(
      target,
      {
        method: "POST",
        headers,
        agent: false,
      },
      readResponse,
    );
    attachTimeouts(req);
    req.end(opts.body);
  });
}
