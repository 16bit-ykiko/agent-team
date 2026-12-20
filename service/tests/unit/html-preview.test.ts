import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as http from "http";
import * as os from "os";
import * as path from "path";
import { Auth } from "../../src/server/auth";
import { HttpHandler } from "../../src/server/http";
import { buildHtmlPreviewSnapshot } from "../../src/repo/html-preview";

function request(
  server: http.Server,
  opts: {
    method?: string;
    path: string;
    headers?: Record<string, string>;
    body?: string;
  },
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  const addr = server.address() as { port: number };
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: addr.port,
        method: opts.method ?? "GET",
        path: opts.path,
        headers: opts.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf-8"),
          }),
        );
      },
    );
    req.on("error", reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

describe("HTML preview isolation and security boundaries", () => {
  let tmpDir: string;
  let wsDir: string;
  let outsideDir: string;
  let server: http.Server;
  let handler: HttpHandler;

  beforeEach(async () => {
    tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "agent-team-html-preview-"));
    wsDir = path.join(tmpDir, "workspace");
    outsideDir = path.join(tmpDir, "outside");
    await fs.promises.mkdir(path.join(wsDir, "demo", "assets"), { recursive: true });
    await fs.promises.mkdir(path.join(wsDir, "demo", ".git"), { recursive: true });
    await fs.promises.mkdir(outsideDir, { recursive: true });

    await fs.promises.writeFile(path.join(wsDir, ".env"), "SECRET=123\n");
    await fs.promises.writeFile(path.join(wsDir, "demo", ".env"), "DEMO_SECRET=456\n");
    await fs.promises.writeFile(path.join(wsDir, "demo", ".git", "config"), "[core]\n");
    await fs.promises.writeFile(
      path.join(wsDir, "demo", "index.html"),
      '<!doctype html><html><head><link rel="stylesheet" href="./style.css"></head><body><h1>Hi</h1><script src="./app.js"></script></body></html>',
    );
    await fs.promises.writeFile(path.join(wsDir, "demo", "style.css"), "body { color: red; }");
    await fs.promises.writeFile(path.join(wsDir, "demo", "app.js"), "console.log('ok');");
    await fs.promises.writeFile(
      path.join(wsDir, "demo", "assets", "icon.svg"),
      "<svg xmlns='http://www.w3.org/2000/svg'></svg>",
    );
    await fs.promises.writeFile(path.join(outsideDir, "secret.txt"), "top-secret");
    await fs.promises.writeFile(path.join(outsideDir, "standalone.html"), "<h1>Temp</h1>");
    await fs.promises.symlink(
      path.join(outsideDir, "secret.txt"),
      path.join(wsDir, "demo", "escape.txt"),
    );

    const auth = new Auth(() => null);
    handler = new HttpHandler(auth, tmpDir, path.join(tmpDir, "uploads"), tmpDir, (id) =>
      id === "w1" ? wsDir : undefined,
    );
    server = http.createServer((req, res) => handler.handle(req, res));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  });

  it("confines snapshots to entry parent dir and excludes hidden files and symlinks", async () => {
    const snap = await buildHtmlPreviewSnapshot(path.join(wsDir, "demo", "index.html"), [wsDir]);
    expect(snap.singleFile).toBe(false);
    expect(snap.hasScripts).toBe(true);
    expect(snap.assets.has("index.html")).toBe(true);
    expect(snap.assets.has("style.css")).toBe(true);
    expect(snap.assets.has("app.js")).toBe(true);
    expect(snap.assets.has("assets/icon.svg")).toBe(true);
    expect(snap.assets.has(".env")).toBe(false);
    expect(snap.assets.has(".git/config")).toBe(false);
    expect(snap.assets.has("escape.txt")).toBe(false);
  });

  it("limits outside-root HTML files to single-file snapshot with no sibling assets", async () => {
    const snap = await buildHtmlPreviewSnapshot(path.join(outsideDir, "standalone.html"), [wsDir]);
    expect(snap.singleFile).toBe(true);
    expect([...snap.assets.keys()]).toEqual(["standalone.html"]);
  });

  it("serves capability-scoped HTML with sandbox CSP without allow-same-origin and revokes cleanly", async () => {
    const noHeader = await request(server, {
      method: "POST",
      path: "/api/html-previews",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ws: "w1", path: "demo/index.html", mode: "static" }),
    });
    expect(noHeader.status).toBe(403);

    const created = await request(server, {
      method: "POST",
      path: "/api/html-previews",
      headers: {
        "Content-Type": "application/json",
        "X-Agent-Team-UI": "1",
      },
      body: JSON.stringify({ ws: "w1", path: "demo/index.html", mode: "interactive" }),
    });
    expect(created.status).toBe(200);
    const grant = JSON.parse(created.body) as { id: string; url: string; hasScripts: boolean };
    expect(grant.hasScripts).toBe(true);

    const docRes = await request(server, { path: `/${grant.url}` });
    expect(docRes.status).toBe(200);
    const csp = String(docRes.headers["content-security-policy"]);
    expect(csp).toContain("sandbox allow-scripts");
    expect(csp).not.toContain("allow-same-origin");
    expect(csp).toContain("default-src 'none'");
    expect(docRes.headers["x-content-type-options"]).toBe("nosniff");
    expect(docRes.headers["referrer-policy"]).toBe("no-referrer");

    const basePrefix = grant.url.replace(/index\.html$/, "");
    const cssRes = await request(server, { path: `/${basePrefix}style.css` });
    expect(cssRes.status).toBe(200);
    expect(cssRes.headers["access-control-allow-origin"]).toBe("*");
    expect(cssRes.headers["access-control-allow-credentials"]).toBeUndefined();

    const svgRes = await request(server, { path: `/${basePrefix}assets/icon.svg` });
    expect(svgRes.status).toBe(200);
    expect(String(svgRes.headers["content-security-policy"])).toContain("sandbox");

    // Traversal and hidden files fail closed with 404.
    const trav = await request(server, { path: `/${basePrefix}%2e%2e/.env` });
    expect(trav.status).toBe(404);
    const envRes = await request(server, { path: `/${basePrefix}.env` });
    expect(envRes.status).toBe(404);

    // Revocation invalidates the capability immediately.
    const revoked = await request(server, {
      method: "DELETE",
      path: `/api/html-previews/${grant.id}`,
      headers: { "X-Agent-Team-UI": "1" },
    });
    expect(revoked.status).toBe(200);
    const afterRevoke = await request(server, { path: `/${grant.url}` });
    expect(afterRevoke.status).toBe(404);
  });

  it("rejects opaque-origin (Origin: null) and cross-site requests on protected APIs and WebSockets", async () => {
    const nullApi = await request(server, {
      path: "/api/file?ws=w1&path=demo/index.html",
      headers: { Origin: "null" },
    });
    expect(nullApi.status).toBe(403);

    const crossSite = await request(server, {
      path: "/api/file?ws=w1&path=demo/index.html",
      headers: { "Sec-Fetch-Site": "cross-site" },
    });
    expect(crossSite.status).toBe(403);

    const evilOrigin = await request(server, {
      method: "POST",
      path: "/upload",
      headers: { Origin: "https://evil.example" },
      body: "data",
    });
    expect(evilOrigin.status).toBe(403);

    const nullWs = await handler.authorizeSocket({
      url: "/ws",
      headers: { host: "127.0.0.1:9800", origin: "null" },
      socket: { remoteAddress: "127.0.0.1" },
    } as unknown as http.IncomingMessage);
    expect(nullWs).toBe(false);

    const sameWs = await handler.authorizeSocket({
      url: "/ws",
      headers: { host: "127.0.0.1:9800", origin: "http://127.0.0.1:9800" },
      socket: { remoteAddress: "127.0.0.1" },
    } as unknown as http.IncomingMessage);
    expect(sameWs).toBe(true);
  });
});
