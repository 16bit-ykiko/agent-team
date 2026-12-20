import type * as http from "http";

function expectedHosts(req: http.IncomingMessage): Set<string> {
  const hosts = new Set<string>();
  const add = (raw: string | string[] | undefined) => {
    const value = Array.isArray(raw) ? raw[0] : raw;
    if (!value) return;
    const first = value.split(",")[0]?.trim().toLowerCase();
    if (first) hosts.add(first);
  };
  add(req.headers.host);
  add(req.headers["x-forwarded-host"]);
  return hosts;
}

// Rejects opaque-origin ("null") and cross-site browser requests to protected
// endpoints and WebSockets. Requests without an Origin header (e.g. non-browser
// clients, same-origin navigations) are allowed unless Fetch Metadata says
// cross-site.
export function isTrustedRequestOrigin(req: http.IncomingMessage): boolean {
  const fetchSite = req.headers["sec-fetch-site"];
  if (typeof fetchSite === "string" && fetchSite.toLowerCase() === "cross-site") {
    return false;
  }
  const origin = req.headers.origin;
  if (origin === undefined) return true;
  if (origin === "null") return false;
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  const hosts = expectedHosts(req);
  if (hosts.size === 0) return false;
  const originHost = parsed.host.toLowerCase();
  if (hosts.has(originHost)) return true;
  // Allow same-hostname loopback with different port (e.g. Vite dev proxy).
  const originName = parsed.hostname.toLowerCase();
  if (originName === "localhost" || originName === "127.0.0.1" || originName === "::1") {
    for (const h of hosts) {
      const hName = h.startsWith("[") ? h.slice(1, h.indexOf("]")) : h.split(":")[0];
      if (hName === "localhost" || hName === "127.0.0.1" || hName === "::1") return true;
    }
  }
  return false;
}

export function hasUiRequestHeader(req: http.IncomingMessage): boolean {
  return req.headers["x-agent-team-ui"] === "1";
}
