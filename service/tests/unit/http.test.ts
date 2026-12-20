// Auth and HttpHandler on an ephemeral loopback port: cookie validation,
// login, static files with gzip, uploads and debug snapshots.
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { execFileSync } from "child_process";
import * as crypto from "crypto";
import * as fs from "fs";
import * as http from "http";
import * as net from "net";
import * as os from "os";
import * as path from "path";
import * as zlib from "zlib";
import { Auth } from "../../src/server/auth";
import { Previews } from "../../src/server/http/previews";
import { HttpHandler } from "../../src/server/http";
import type { AuthConfig } from "../../src/config/config";

let base: string;
let web: string;
let uploads: string;
let server: http.Server;
let port: number;
let authConfig: AuthConfig | null;
let handler: HttpHandler;

const AUTH: AuthConfig = {
  username: "u",
  password: "p",
  session_secret: "s1",
  max_age_days: 1,
};

function request(
  pathname: string,
  opts: { method?: string; headers?: Record<string, string>; body?: string | Buffer } = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: pathname,
        method: opts.method ?? "GET",
        headers: opts.headers,
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          }),
        );
      },
    );
    req.on("error", reject);
    req.end(opts.body);
  });
}

const sign = (secret: string, payload: string) =>
  crypto.createHmac("sha256", secret).update(payload).digest("hex");

async function login(): Promise<string> {
  const res = await request("/login", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: "username=u&password=p",
  });
  expect(res.status).toBe(302);
  expect(res.headers.location).toBe("./");
  return String(res.headers["set-cookie"]?.[0]).split(";")[0];
}

beforeAll(async () => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), "agent-team-http-"));
  web = path.join(base, "web");
  uploads = path.join(base, "uploads");
  fs.mkdirSync(path.join(web, "assets"), { recursive: true });
  fs.mkdirSync(uploads);
  fs.writeFileSync(path.join(web, "index.html"), "<html>app</html>");
  fs.writeFileSync(path.join(web, "assets", "app.js"), "console.log('a');".repeat(200));
  fs.writeFileSync(path.join(web, "logo.png"), "png-bytes");
  authConfig = { ...AUTH };
  const auth = new Auth(() => authConfig);
  const repo = path.join(base, "<preview>");
  execFileSync("git", ["init", "-q", repo]);
  handler = new HttpHandler(
    auth,
    web,
    uploads,
    base,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    new Previews(repo),
  );
  server = http.createServer((req, res) => handler.handle(req, res));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  port = (server.address() as net.AddressInfo).port;
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  fs.rmSync(base, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe("session cookies", () => {
  it("accept a fresh login and reject tampered, expired, malformed and re-keyed cookies", async () => {
    const cookie = await login();
    expect((await request("/", { headers: { Cookie: cookie } })).status).toBe(200);
    expect((await request("/")).status).toBe(302);

    const value = cookie.slice("agent_team_session=".length);
    const [user, expires, sig] = value.split(":");
    const flipped = sig.slice(0, -1) + (sig.endsWith("0") ? "1" : "0");
    const past = String(Date.now() - 1000);
    const bad = [
      `${user}:${expires}:${flipped}`,
      `${user}:${past}:${sign("s1", `${user}:${past}`)}`,
      `${user}:${expires}`,
      `${user}:soon:${sign("s1", `${user}:soon`)}`,
      `${user}:${expires}:${sig.slice(0, 10)}`,
      `admin:${expires}:${sig}`,
    ];
    for (const v of bad) {
      const res = await request("/", { headers: { Cookie: `agent_team_session=${v}` } });
      expect(res.status, v).toBe(302);
      expect(res.headers.location).toBe("login");
    }
    // Among other cookies, with spaces around it.
    expect((await request("/", { headers: { Cookie: `a=b;  ${cookie} ; c=d` } })).status).toBe(200);

    // config.toml hot-reloads: a new secret signs out every session.
    authConfig = { ...AUTH, session_secret: "s2" };
    expect((await request("/", { headers: { Cookie: cookie } })).status).toBe(302);
    authConfig = { ...AUTH };
  });

  it("show the error on a wrong password, refuse other methods and oversized bodies", async () => {
    const wrong = await request("/login", {
      method: "POST",
      body: "username=u&password=nope",
    });
    expect(wrong.status).toBe(200);
    expect(wrong.headers["set-cookie"]).toBeUndefined();
    expect(wrong.body.toString()).toContain("用户名或密码错误");
    expect((await request("/login")).body.toString()).toContain('<form method="POST"');
    expect((await request("/login", { method: "PUT" })).status).toBe(405);
    const big = await request("/login", { method: "POST", body: "x".repeat(20_000) }).catch(() => ({
      status: 413,
    }));
    expect(big.status).toBe(413);
  });

  it("let everything through when auth is off", async () => {
    authConfig = null;
    try {
      expect((await request("/")).status).toBe(200);
      expect((await request("/login")).status).toBe(404);
    } finally {
      authConfig = { ...AUTH };
    }
  });
});

describe("static files", () => {
  it("honors gzip quality and specific exclusions over the wildcard", async () => {
    const cookie = await login();
    for (const encoding of [
      "gzip;q=0",
      "gzip;q=0.01, identity;q=1",
      "identity;q=1,*;q=0.1",
      "br, *;q=1, gzip; q=0.000",
      "gzip;q=bogus",
      "x-gzip-other",
      "*;q=0, identity;q=1",
    ]) {
      const res = await request("/", { headers: { Cookie: cookie, "Accept-Encoding": encoding } });
      expect(res.headers["content-encoding"], encoding).toBeUndefined();
      expect(res.headers.vary).toBe("Accept-Encoding");
      expect(res.body.toString()).toBe("<html>app</html>");
    }
    for (const encoding of ["GZip;Q=0.25", "*;q=1", "*;q=0,gzip;q=1"]) {
      const res = await request("/", { headers: { Cookie: cookie, "Accept-Encoding": encoding } });
      expect(res.headers["content-encoding"]).toBe("gzip");
    }
  });

  it.each([
    ["/", "gzip;q=0, identity;q=0"],
    ["/assets/app.js", "*;q=0"],
    ["/assets/app.js", "identity;q=0,br"],
    ["/logo.png", "gzip,identity;q=0"],
  ])("rejects %s when no available encoding matches %s", async (url, encoding) => {
    const res = await request(url, {
      headers: { Cookie: await login(), "Accept-Encoding": encoding },
    });
    expect(res.status).toBe(406);
    expect(res.headers["content-encoding"]).toBeUndefined();
    expect(res.headers.vary).toBe("Accept-Encoding");
    expect(res.body).toHaveLength(0);
  });

  it.each(["gzip", "identity"])("does not cache a failed %s asset read", async (encoding) => {
    const headers = { Cookie: await login(), "Accept-Encoding": encoding };
    const url = "/assets/failure-" + encoding + ".js";
    fs.writeFileSync(path.join(web, url), "fresh");
    const read = vi.spyOn(fs.promises, "readFile").mockRejectedValueOnce(new Error("read failed"));
    try {
      const failed = await request(url, { headers });
      expect(failed.status).toBe(500);
      expect(failed.headers["cache-control"]).toBe("no-store");
      expect(failed.headers["content-type"] ?? "").not.toContain("javascript");
      expect(failed.headers["content-encoding"]).toBeUndefined();
      const retry = await request(url, { headers });
      expect(retry.status).toBe(200);
      expect(retry.headers["cache-control"]).toContain("immutable");
      expect(retry.headers["content-type"]).toContain("javascript");
      expect((encoding === "gzip" ? zlib.gunzipSync(retry.body) : retry.body).toString()).toBe(
        "fresh",
      );
    } finally {
      read.mockRestore();
    }
  });

  it("shares one read across concurrent gzip requests and retries failures", async () => {
    const headers = { Cookie: await login(), "Accept-Encoding": "gzip" };
    fs.writeFileSync(path.join(web, "bundle.js"), "hello");
    const read = vi.spyOn(fs.promises, "readFile").mockRejectedValueOnce(new Error("read failed"));
    try {
      expect((await request("/bundle.js", { headers })).status).toBe(500);
      const results = await Promise.all(
        Array.from({ length: 4 }, () => request("/bundle.js", { headers })),
      );
      for (const r of results) expect(zlib.gunzipSync(r.body).toString()).toBe("hello");
      expect(read).toHaveBeenCalledTimes(2);
    } finally {
      read.mockRestore();
    }
  });

  it("gzip text assets for clients that accept it, and re-compress after a rebuild", async () => {
    const cookie = await login();
    const file = path.join(web, "assets", "app.js");
    const gz = await request("/assets/app.js", {
      headers: { Cookie: cookie, "Accept-Encoding": "br, gzip" },
    });
    expect(gz.headers["content-encoding"]).toBe("gzip");
    expect(gz.headers.vary).toBe("Accept-Encoding");
    expect(gz.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
    expect(zlib.gunzipSync(gz.body).toString()).toBe(fs.readFileSync(file, "utf-8"));

    const plain = await request("/assets/app.js", { headers: { Cookie: cookie } });
    expect(plain.headers["content-encoding"]).toBeUndefined();
    expect(plain.body.toString()).toBe(fs.readFileSync(file, "utf-8"));

    const png = await request("/logo.png", {
      headers: { Cookie: cookie, "Accept-Encoding": "gzip" },
    });
    expect(png.headers["content-encoding"]).toBeUndefined();
    expect(png.headers["content-type"]).toBe("image/png");

    fs.writeFileSync(file, "console.log('rebuilt');");
    const later = new Date(Date.now() + 5000);
    fs.utimesSync(file, later, later);
    const again = await request("/assets/app.js", {
      headers: { Cookie: cookie, "Accept-Encoding": "gzip" },
    });
    expect(zlib.gunzipSync(again.body).toString()).toBe("console.log('rebuilt');");
  });

  it("serve index.html at the root, 404 missing files and never leave the web dir", async () => {
    const cookie = await login();
    const root = await request("/", { headers: { Cookie: cookie } });
    expect(root.body.toString()).toBe("<html>app</html>");
    expect(root.headers["content-type"]).toBe("text/html; charset=utf-8");
    expect((await request("/nope.js", { headers: { Cookie: cookie } })).status).toBe(404);
    fs.writeFileSync(path.join(base, "config.toml"), "secret");
    for (const p of ["/../config.toml", "/%2e%2e/config.toml", "/assets/..%2f..%2fconfig.toml"]) {
      const res = await request(p, { headers: { Cookie: cookie } });
      expect(res.body.toString(), p).not.toContain("secret");
    }
  });

  it("keeps the plain error response for a malformed path", async () => {
    const res = await request("/%");
    expect(res.status).toBe(500);
    expect(res.body.toString()).toBe("URIError: URI malformed");
  });

  it("identify the build by index.html", () => {
    expect(handler.buildId()).toBe(
      crypto.createHash("sha1").update("<html>app</html>").digest("hex").slice(0, 12),
    );
  });
});

describe("uploads and snapshots", () => {
  it.each(["/upload", "/debug/snapshot"])("returns JSON when %s cannot write", async (url) => {
    const cookie = await login();
    const dir = url === "/upload" ? uploads : path.join(base, ".agent-team");
    const existed = fs.existsSync(dir);
    if (existed) fs.renameSync(dir, dir + ".saved");
    fs.writeFileSync(dir, "blocked");
    try {
      const res = await request(url, { method: "POST", headers: { Cookie: cookie }, body: "x" });
      expect(res.status).toBe(500);
      expect((JSON.parse(res.body.toString()) as { error: unknown }).error).toEqual(
        expect.any(String),
      );
      expect((await request("/", { headers: { Cookie: cookie } })).status).toBe(200);
    } finally {
      fs.unlinkSync(dir);
      if (existed) fs.renameSync(dir + ".saved", dir);
    }
  });

  it("streams a partial upload without serving it and removes it on abort", async () => {
    const headers = { Cookie: await login() };
    const before = fs.readdirSync(uploads);
    const req = http.request({ host: "127.0.0.1", port, path: "/upload", method: "POST", headers });
    req.on("error", () => {});
    try {
      req.write("partial");
      await vi.waitFor(() => {
        const tmp = fs.readdirSync(uploads).find((f) => !before.includes(f))!;
        expect(fs.readFileSync(path.join(uploads, tmp), "utf8")).toBe("partial");
      });
      const tmp = fs.readdirSync(uploads).find((f) => !before.includes(f))!;
      expect((await request("/uploads/" + tmp, { headers })).status).toBe(404);
    } finally {
      req.destroy();
    }
    await vi.waitFor(() => expect(fs.readdirSync(uploads)).toEqual(before));
  });

  it("rejects a chunked upload past 50 MiB without leaving a file", async () => {
    const before = fs.readdirSync(uploads);
    const res = await request("/upload", {
      method: "POST",
      headers: { Cookie: await login(), "Transfer-Encoding": "chunked" },
      body: Buffer.alloc(50 * 1024 * 1024 + 1),
    });
    expect(res.status).toBe(413);
    expect(fs.readdirSync(uploads)).toEqual(before);
  });

  it("cleans up an upload when the final rename fails", async () => {
    const before = fs.readdirSync(uploads);
    const rename = vi
      .spyOn(fs.promises, "rename")
      .mockRejectedValueOnce(new Error("rename failed"));
    try {
      const res = await request("/upload", {
        method: "POST",
        headers: { Cookie: await login(), "x-filename": "image.png" },
        body: "content",
      });
      expect(rename).toHaveBeenCalledOnce();
      expect(res.status).toBe(500);
      expect((JSON.parse(res.body.toString()) as { error: unknown }).error).toBe("rename failed");
      expect(fs.readdirSync(uploads)).toEqual(before);
    } finally {
      rename.mockRestore();
    }
  });

  it.each(["image.png%20copy", "a." + "b".repeat(256), "a.png#1"])(
    "round trips an unsafe upload suffix in %s",
    async (name) => {
      const Cookie = await login();
      const res = await request("/upload", {
        method: "POST",
        headers: { Cookie, "x-filename": name, "Content-Type": "image/png" },
        body: "image data",
      });
      expect(res.status).toBe(200);
      const saved = JSON.parse(res.body.toString()) as { url: string; name: string };
      expect(saved.name).toBe(name);
      expect(saved.url).toMatch(/^uploads\/\d+-[a-z0-9]+\.png$/);
      const get = await request("/" + saved.url, { headers: { Cookie } });
      expect(get.status).toBe(200);
      expect(get.body.toString()).toBe("image data");
    },
  );

  it("store an upload under a fresh name inside uploads/ and serve it back", async () => {
    const cookie = await login();
    const noName = await request("/upload", {
      method: "POST",
      headers: { Cookie: cookie },
      body: "img",
    });
    const a = JSON.parse(noName.body.toString()) as { url: string; name: string };
    expect(a.name).toBe("image.jpg");
    expect(a.url).toMatch(/^uploads\/\d+-[a-z0-9]+\.jpg$/);

    const evil = await request("/upload", {
      method: "POST",
      headers: { Cookie: cookie, "x-filename": "../../escape.sh" },
      body: "#!/bin/sh",
    });
    const b = JSON.parse(evil.body.toString()) as { url: string };
    expect(b.url).toMatch(/^uploads\/\d+-[a-z0-9]+\.sh$/);
    expect(fs.existsSync(path.join(base, "escape.sh"))).toBe(false);
    expect(fs.readFileSync(path.join(uploads, path.basename(b.url)), "utf-8")).toBe("#!/bin/sh");

    const back = await request(`/${a.url}`, { headers: { Cookie: cookie } });
    expect(back.body.toString()).toBe("img");
    expect(back.headers["content-security-policy"]).toBe("sandbox");
    expect((await request("/uploads/none.png", { headers: { Cookie: cookie } })).status).toBe(404);
    expect((await request(`/${a.url}`)).status).toBe(302);
  });

  it("keeps snapshots started in the same millisecond separate", async () => {
    const headers = { Cookie: await login() };
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const paths = await Promise.all(
        ["first", "second"].map(async (body) => {
          const res = await request("/debug/snapshot", { method: "POST", headers, body });
          expect(res.status).toBe(200);
          return (JSON.parse(res.body.toString()) as { path: string }).path;
        }),
      );
      expect(paths.map((rel) => fs.readFileSync(path.join(base, rel), "utf8"))).toEqual([
        "first",
        "second",
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("write a layout snapshot under .agent-team/debug", async () => {
    const cookie = await login();
    const res = await request("/debug/snapshot", {
      method: "POST",
      headers: { Cookie: cookie },
      body: '{"x":1}',
    });
    const { path: rel } = JSON.parse(res.body.toString()) as { path: string };
    expect(rel).toMatch(/^\.agent-team\/debug\/snapshot-.*\.json$/);
    expect(fs.readFileSync(path.join(base, rel), "utf-8")).toBe('{"x":1}');
  });
});

describe("file previews", () => {
  let cookie: string;
  let dir: string;
  beforeAll(async () => {
    cookie = await login();
    dir = path.join(base, "preview");
    fs.mkdirSync(dir);
  });
  const get = (route: string, p: string) =>
    request(`/api/${route}?path=${encodeURIComponent(p)}`, { headers: { Cookie: cookie } });

  it("refuse a file that cannot be opened, and keep serving", async () => {
    const locked = path.join(dir, "locked.png");
    fs.writeFileSync(locked, "png");
    fs.chmodSync(locked, 0o000);
    expect((await get("file", locked)).status).toBe(200);
    expect((await get("file/raw", locked)).status).toBe(403);
    expect((await get("file/raw", locked)).status).toBe(403);
    expect((await request("/", { headers: { Cookie: cookie } })).status).toBe(200);
  });

  it("do not open a pipe or a device, which would block the server", async () => {
    const fifo = path.join(dir, "pipe");
    execFileSync("mkfifo", [fifo]);
    const view = await get("file", fifo);
    expect(view.status).toBe(400);
    expect(JSON.parse(view.body.toString())).toMatchObject({ error: "Not a regular file" });
    expect((await get("file/raw", fifo)).status).toBe(400);
  });

  it("close the file when a download is cancelled", async () => {
    const big = path.join(dir, "big.bin");
    fs.writeFileSync(big, Buffer.alloc(16 * 1024 * 1024));
    const openOnBig = () =>
      fs.readdirSync("/proc/self/fd").filter((fd) => {
        try {
          return fs.readlinkSync(`/proc/self/fd/${fd}`) === big;
        } catch {
          return false;
        }
      }).length;
    for (let i = 0; i < 3; i++) {
      await new Promise<void>((resolve, reject) => {
        const req = http.get(
          {
            host: "127.0.0.1",
            port,
            path: `/api/file/raw?path=${encodeURIComponent(big)}`,
            headers: { Cookie: cookie },
            agent: false,
          },
          (res) => res.once("data", () => (req.destroy(), resolve())),
        );
        req.on("error", reject);
      });
    }
    await vi.waitFor(() => expect(openOnBig()).toBe(0));
  });

  it("list folders first even when the listing is cut short", async () => {
    const crowd = path.join(dir, "crowd");
    fs.mkdirSync(path.join(crowd, "zz-sub"), { recursive: true });
    for (let i = 0; i < 2000; i++) fs.writeFileSync(path.join(crowd, `f${i}`), "");
    const view = JSON.parse((await get("file", crowd)).body.toString()) as {
      entries: Array<{ name: string; dir: boolean }>;
      truncated: boolean;
    };
    expect(view.truncated).toBe(true);
    expect(view.entries[0]).toMatchObject({ name: "zz-sub", dir: true });
  });
});

describe("UI publishing", () => {
  it("requires a session or local peer and keeps login under the deployment prefix", async () => {
    const preview = "/preview/deadbeef";
    for (const route of [
      "/api/ui",
      preview + "/api/ui",
      preview + "/manifest.webmanifest",
      preview + "/icons/icon.png",
    ])
      expect((await request(route)).status).toBe(401);
    expect((await request(preview + "/")).headers.location).toBe("../../login");
    expect((await request(preview)).headers.location).toBe("../login");
    expect(
      (await request(preview + "/foo/page", { headers: { Accept: "text/html" } })).headers.location,
    ).toBe("../../../login");
    authConfig = null;
    try {
      expect((await request("/api/ui")).status).toBe(200);
      expect(
        (await request("/api/ui", { headers: { "X-Forwarded-For": "192.0.2.1" } })).status,
      ).toBe(401);
      const remoteDoc = await request(preview + "/?ws=w1", {
        headers: { "X-Forwarded-For": "192.0.2.1", Accept: "text/html" },
      });
      expect(remoteDoc.status).toBe(403);
      expect(remoteDoc.body.toString()).toContain('href="../../?ws=w1"');
    } finally {
      authConfig = { ...AUTH };
    }
  });

  it("isolates static previews, injects crash-only rescue before gzip, filters identical builds, and shares backend routes", async () => {
    const target = path.join(base, "<preview>/dist/webview-preview");
    const release = path.join(target, ".releases/demo");
    fs.mkdirSync(path.join(release, "assets"), { recursive: true });
    fs.writeFileSync(
      path.join(release, "index.html"),
      '<head><link rel="manifest" href="manifest.webmanifest"><link rel="apple-touch-icon" href="icons/apple-touch-icon.png"><script type="module" src="./assets/test.js"></script></head><body><div id="root"></div></body>',
    );
    fs.writeFileSync(path.join(release, "assets/test.js"), "preview");
    fs.symlinkSync(path.join(web, "assets/app.js"), path.join(release, "assets/link.js"));
    fs.writeFileSync(
      path.join(target, ".current.json"),
      JSON.stringify({ buildId: "demo", publishedAt: 1, previous: [] }),
    );
    const headers = { Cookie: await login() };
    const list = await request("/api/ui", { headers });
    expect(list.headers["cache-control"]).toBe("private, no-store");
    expect(list.body.toString()).not.toContain(base);
    const parsedList = JSON.parse(list.body.toString()) as {
      productionBuildId: string;
      previews: { id: string; workspaceIds: string[] }[];
    };
    expect(parsedList.productionBuildId).toBeTruthy();
    const [{ id }] = parsedList.previews;
    expect(parsedList.previews[0].workspaceIds).toEqual([]);
    const prefix = "/preview/" + id;
    const get = (route: string) => request(prefix + route, { headers });
    const post = (route: string) =>
      request(prefix + route, { headers, method: "POST", body: "{}" });
    expect((await get("?ws=test")).headers.location).toBe(id + "/?ws=test");
    expect(JSON.parse((await get("/api/ui")).body.toString())).toMatchObject({
      productionBuildId: parsedList.productionBuildId,
      current: { id, buildId: "demo" },
    });
    const page = await request(prefix + "/", {
      headers: { ...headers, "Accept-Encoding": "gzip" },
    });
    const html = zlib.gunzipSync(page.body).toString();
    expect(html).toBe((await get("/")).body.toString());
    for (const part of [
      "../../manifest.webmanifest",
      "../../icons/apple-touch-icon.png",
      "&lt;preview&gt;",
      'href="../../">Production',
      "./api/ui",
      "ui:ready",
      "ui:fatal",
    ])
      expect(html).toContain(part);
    for (const removedOverride of [
      "#ui-preview",
      ".media-lightbox",
      ".board-overlay",
      ".side-panel",
      "44px",
    ])
      expect(html).not.toContain(removedOverride);
    expect(html.indexOf("ui-rescue")).toBeLessThan(html.indexOf('id="root"'));
    for (const res of [page, await get("/assets/test.js")])
      expect(res.headers["cache-control"]).toBe("private, no-store");
    for (const route of [
      "/assets/app.js",
      "/assets/link.js",
      "/.current.json",
      "/.releases/demo/index.html",
    ])
      expect((await get(route)).status).toBe(404);
    expect((await post("/api/transcribe")).status).toBe(503);
    expect((await post("/debug/snapshot")).status).toBe(200);
    const { url } = JSON.parse((await post("/upload")).body.toString()) as { url: string };
    expect((await get("/" + url)).body.toString()).toBe("{}");

    // Identical build to production is filtered from selectable previews, while direct route stays accessible.
    const sameBuild = parsedList.productionBuildId;
    const sameRelease = path.join(target, ".releases", sameBuild);
    fs.mkdirSync(sameRelease, { recursive: true });
    fs.writeFileSync(path.join(sameRelease, "index.html"), '<body><div id="root"></div></body>');
    fs.writeFileSync(
      path.join(target, ".current.json"),
      JSON.stringify({ buildId: sameBuild, publishedAt: 2, previous: [] }),
    );
    const afterSame = JSON.parse((await request("/api/ui", { headers })).body.toString()) as {
      productionBuildId: string;
      previews: unknown[];
    };
    expect(afterSame.previews).toEqual([]);
    expect((await get("/")).status).toBe(200);
    expect(JSON.parse((await get("/api/ui")).body.toString())).toMatchObject({
      productionBuildId: sameBuild,
      current: { id, buildId: sameBuild },
      previews: [],
    });

    fs.rmSync(target, { recursive: true });
    expect((await get("/")).headers.location).toBe("../../");
    expect((await get("/assets/app.js")).status).toBe(404);
  });

  it("serves complete releases and retained chunks across swaps", async () => {
    const headers = { Cookie: await login(), "Accept-Encoding": "gzip" };
    const swaps: Promise<void>[] = [];
    for (let i = 0; i < 5; i++) {
      const buildId = "v" + i;
      const dir = path.join(web, ".releases", buildId);
      fs.mkdirSync(path.join(dir, "assets"), { recursive: true });
      fs.writeFileSync(path.join(dir, "index.html"), buildId);
      fs.writeFileSync(path.join(dir, "assets", buildId + ".js"), buildId);
      fs.writeFileSync(path.join(dir, "replay.jsonl"), "secret");
      fs.writeFileSync(
        path.join(web, ".tmp"),
        JSON.stringify({
          buildId,
          publishedAt: i,
          previous: Array.from({ length: i }, (_, j) => ({ buildId: "v" + j, retiredAt: i })),
        }),
      );
      fs.renameSync(path.join(web, ".tmp"), path.join(web, ".current.json"));
      expect(handler.buildId()).toBe(buildId);
      swaps.push(
        request("/", { headers }).then(async (res) => {
          expect(res.headers["cache-control"]).toBe("no-store");
          const id = zlib.gunzipSync(res.body).toString();
          const chunk = await request("/assets/" + id + ".js", { headers });
          expect(zlib.gunzipSync(chunk.body).toString()).toBe(id);
        }),
      );
      await new Promise((resolve) => setImmediate(resolve));
    }
    await Promise.all(swaps);
    expect(zlib.gunzipSync((await request("/assets/v0.js", { headers })).body).toString()).toBe(
      "v0",
    );
    for (const route of ["/replay.jsonl", "/.current.json", "/.releases/v4/index.html"])
      expect((await request(route, { headers })).status).toBe(404);
  });
});

it("retries an asset open that races with cleanup", async () => {
  const headers = { Cookie: await login() };
  const read = vi
    .spyOn(fs.promises, "readFile")
    .mockRejectedValueOnce(Object.assign(new Error("pruned"), { code: "ENOENT" }));
  try {
    expect((await request("/", { headers })).status).toBe(200);
    expect(read).toHaveBeenCalledTimes(2);
  } finally {
    read.mockRestore();
  }
});
