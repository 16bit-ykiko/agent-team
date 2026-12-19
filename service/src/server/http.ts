import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import type * as http from "http";
import * as path from "path";
import { pipeline } from "stream";
import { promisify } from "util";
import * as zlib from "zlib";
import type { Auth } from "./auth";
import type { VoiceConfig } from "../config/config";
import { NotRegularFile, readFileView, resolveFilePath } from "../repo/files";
import { MediaPreviewCache, etagMatches, makeEtag, parsePreviewWidth, parseRange } from "./media";
import { changes, fileDiff, NotARepository } from "../repo/diff";
import { openInVSCode, VSCodeUnavailable } from "../repo/vscode";
import { boardRef, findBySuffix, resolveProjectPath } from "../project/paths";
import {
  MAX_AUDIO_BYTES,
  VoiceError,
  normalizeAudioMime,
  transcribeAudio,
  type VoiceContext,
} from "./voice";

// Where a project's board paths lead: its repository and its notes.
export interface ProjectPaths {
  root: string;
  notesDir: string;
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".apng": "image/apng",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".pdf": "application/pdf",
  ".bmp": "image/bmp",
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".ogv": "video/ogg",
  ".mkv": "video/x-matroska",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".ogg": "audio/ogg",
  ".opus": "audio/opus",
  ".flac": "audio/flac",
  ".aac": "audio/aac",
};

const gzip = promisify(zlib.gzip);
const GZIP_EXTS = new Set([".js", ".css", ".html", ".json", ".svg", ".webmanifest"]);

// Everything that is not the WebSocket: login, the app bundle, uploads,
// file previews and layout debug snapshots.
export class HttpHandler {
  // Pre-compressed static assets (the JS bundle is ~600 KB raw; gzip is
  // roughly a quarter of that). Cached by path + mtime.
  private gzipCache = new Map<string, { mtimeMs: number; data: Promise<Buffer> }>();
  private cachedBuildId: string | null = null;
  private mediaCache: MediaPreviewCache;

  constructor(
    private auth: Auth,
    private webDir: string,
    private uploadsDir: string,
    private baseDir: string,
    // A workspace's folder, for file paths relative to it.
    private cwdOf: (workspaceId: string) => string | undefined = () => undefined,
    // The base branch of the workspace's pull request, if it has one.
    private prBaseOf: (workspaceId: string) => string | null | undefined = () => undefined,
    private projectOf: (projectId: string) => ProjectPaths | undefined = () => undefined,
    private openFile: (file: string, line: number | undefined) => Promise<void> = openInVSCode,
    // The notes of the project a workspace belongs to.
    private notesOf: (workspaceId: string) => string | undefined = () => undefined,
    mediaCache?: MediaPreviewCache,
    private voiceConfigOf: () => VoiceConfig | null = () => null,
    private voiceContextOf: (workspaceId: string) => VoiceContext | undefined = () => undefined,
  ) {
    this.mediaCache = mediaCache ?? new MediaPreviewCache();
  }

  handle(req: http.IncomingMessage, res: http.ServerResponse): void {
    void this.route(req, res).catch((e: unknown) => {
      if (res.destroyed || res.writableEnded) return;
      if (res.headersSent) return res.destroy();
      req.resume();
      json(res, 500, { error: e instanceof Error ? e.message : String(e) });
    });
  }

  private async route(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://localhost");
    // Normalised before the auth check: "/icons/..%2findex.html" must not
    // count as a public icon.
    const pathname = path.posix.normalize(decodeURIComponent(url.pathname));

    if (this.auth.enabled) {
      if (pathname === "/login") {
        this.auth.handleLogin(req, res);
        return;
      }
      // Install metadata must be fetchable without a session: iOS reads the
      // manifest and icons when adding to the home screen.
      const publicAsset = pathname === "/manifest.webmanifest" || pathname.startsWith("/icons/");
      if (!publicAsset && !this.auth.isAuthenticated(req)) {
        res.statusCode = 302;
        res.setHeader("Location", "login");
        res.end();
        return;
      }
    }

    if (req.method === "POST" && pathname === "/debug/snapshot") {
      await this.handleSnapshot(req, res);
      return;
    }

    if (
      (req.method === "GET" && (pathname === "/api/file" || pathname === "/api/file/raw")) ||
      (req.method === "HEAD" && pathname === "/api/file/raw")
    ) {
      this.handleFile(req, url, pathname === "/api/file/raw", res);
      return;
    }

    if (req.method === "POST" && pathname === "/api/open") {
      this.handleOpen(req, res);
      return;
    }

    if (req.method === "POST" && pathname === "/api/transcribe") {
      this.handleTranscribe(req, url, res);
      return;
    }

    if (req.method === "GET" && (pathname === "/api/diff" || pathname === "/api/diff/file")) {
      this.handleDiff(url, pathname === "/api/diff/file", res);
      return;
    }

    if (req.method === "POST" && pathname === "/upload") {
      await this.handleUpload(req, res);
      return;
    }

    if ((req.method === "GET" || req.method === "HEAD") && pathname.startsWith("/uploads/")) {
      const target = path.normalize(path.join(this.uploadsDir, pathname.slice("/uploads/".length)));
      if (!target.startsWith(this.uploadsDir + path.sep) && target !== this.uploadsDir) {
        res.statusCode = 403;
        res.end("Forbidden");
        return;
      }
      if (path.basename(target).startsWith(".partial-")) {
        res.statusCode = 404;
        res.end("Not found");
        return;
      }
      this.sendMediaFile(req, url, target, res, {
        cacheControl: "public, max-age=31536000, immutable",
        inlineFilename: false,
        fail: (e) => {
          const code = (e as NodeJS.ErrnoException).code;
          const status =
            e instanceof NotRegularFile || code === "ENOENT" || code === "ENOTDIR"
              ? 404
              : code === "EACCES" || code === "EPERM"
                ? 403
                : 500;
          res.statusCode = status;
          res.end(status === 404 ? "Not found" : "Error");
        },
      });
      return;
    }

    let filePath = pathname;
    if (filePath === "/") filePath = "/index.html";
    const target = path.normalize(path.join(this.webDir, filePath));
    if (!target.startsWith(this.webDir + path.sep) && target !== this.webDir) {
      res.statusCode = 403;
      res.end("Forbidden");
      return;
    }
    if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
      res.statusCode = 404;
      res.end("Not found");
      return;
    }
    const ext = path.extname(target);
    res.setHeader("Content-Type", MIME[ext] ?? "application/octet-stream");
    // Everything under assets/ is content-hashed by Vite (JS, CSS, fonts).
    if (pathname.startsWith("/assets/")) {
      res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
    } else if (
      pathname.startsWith("/avatars/") ||
      pathname.startsWith("/icons/") ||
      pathname.startsWith("/file-icons/")
    ) {
      // Not content-hashed, so not immutable; a day spares the home-screen
      // app a re-download on every cold start.
      res.setHeader("Cache-Control", "public, max-age=86400");
    }
    if (GZIP_EXTS.has(ext)) res.setHeader("Vary", "Accept-Encoding");
    if (GZIP_EXTS.has(ext) && acceptsGzip(req.headers["accept-encoding"])) {
      const gz = await this.gzipped(target);
      res.setHeader("Content-Encoding", "gzip");
      res.end(gz);
      return;
    }
    pipeline(fs.createReadStream(target), res, () => {});
  }

  // Identifies the served bundle; a client that reconnects and sees a
  // different id reloads itself (home-screen apps never reload on their own).
  buildId(): string {
    if (this.cachedBuildId) return this.cachedBuildId;
    try {
      const html = fs.readFileSync(path.join(this.webDir, "index.html"), "utf-8");
      this.cachedBuildId = crypto.createHash("sha1").update(html).digest("hex").slice(0, 12);
    } catch {
      this.cachedBuildId = String(process.pid);
    }
    return this.cachedBuildId;
  }

  // File preview: a view (listing, text, or what kind of file it is) as JSON,
  // or the raw bytes for images and downloads. Relative paths are resolved
  // against the workspace directory.
  // With a project instead of a workspace, the path is one its board wrote,
  // and only its notes and repository are read.
  private handleFile(
    req: http.IncomingMessage,
    url: URL,
    raw: boolean,
    res: http.ServerResponse,
  ): void {
    const input = url.searchParams.get("path") ?? "";
    const project = url.searchParams.get("project");
    if (project === null) {
      const found = this.workspacePath(url.searchParams.get("ws") ?? "", input);
      return this.sendFile(req, url, found.abs, raw, res, undefined, found.ref);
    }
    this.projectPath(project, input).then(
      (found) =>
        "status" in found
          ? json(res, found.status, { error: found.error })
          : this.sendFile(req, url, found.abs, raw, res, found.candidates, found.ref),
      (e: unknown) => json(res, 500, { error: e instanceof Error ? e.message : String(e) }),
    );
  }

  // Sessions of a project write notes/... for its notes, as its board does;
  // a file at that path in the workspace's own folder comes first. A note
  // comes with `ref`, its notes/... path, for the notes/... links in it.
  private workspacePath(ws: string, input: string): { abs: string; ref?: string } {
    const own = resolveFilePath(this.cwdOf(ws) ?? os.homedir(), input || ".");
    const notes = this.notesOf(ws);
    if (!notes) return { abs: own };
    const p = input.trim();
    const abs =
      /^notes(\/|$)/.test(p) && !fs.existsSync(own)
        ? path.resolve(notes, p.slice("notes".length).replace(/^\/+/, "") || ".")
        : own;
    const rel = path.relative(notes, abs);
    if (rel === ".." || rel.startsWith("../") || path.isAbsolute(rel)) return { abs };
    return { abs, ref: rel ? `notes/${rel}` : "notes" };
  }

  // For a project's board: `ref`, the path as it writes it (the one found
  // for a shorthand), and `candidates`, what a path not there may mean.
  private sendFile(
    req: http.IncomingMessage,
    url: URL,
    abs: string,
    raw: boolean,
    res: http.ServerResponse,
    candidates?: string[],
    ref?: string,
  ): void {
    const fail = (e: unknown) => {
      const code = (e as NodeJS.ErrnoException).code;
      const [status, error] =
        e instanceof NotRegularFile
          ? [400, e.message]
          : code === "ENOENT" || code === "ENOTDIR"
            ? [404, "No such file or directory"]
            : code === "ENAMETOOLONG" || code === "ELOOP"
              ? [400, "Not a path that can be opened"]
              : code === "EACCES" || code === "EPERM"
                ? [403, "Permission denied"]
                : [500, e instanceof Error ? e.message : String(e)];
      res.statusCode = status;
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.end(
        JSON.stringify({ error, path: abs, ...(status === 404 && candidates && { candidates }) }),
      );
    };
    if (raw) {
      this.sendMediaFile(req, url, abs, res, {
        cacheControl: "private, no-cache",
        inlineFilename: true,
        fail,
      });
      return;
    }
    readFileView(abs).then((view) => {
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.setHeader("Cache-Control", "no-store");
      res.end(JSON.stringify(ref === undefined ? view : { ...view, ref }));
    }, fail);
  }

  private async projectPath(
    projectId: string,
    input: string,
  ): Promise<
    { abs: string; ref: string; candidates?: string[] } | { status: number; error: string }
  > {
    const paths = this.projectOf(projectId);
    if (!paths) return { status: 404, error: "No such project" };
    if (input.length > 4096) return { status: 400, error: "Not a path that can be opened" };
    const abs = resolveProjectPath(input || ".", paths.root, paths.notesDir);
    if (!abs) return { status: 403, error: "Outside the project's repository and notes" };
    const ref = (p: string) => boardRef(p, paths.root, paths.notesDir);
    if (fs.existsSync(abs)) return { abs, ref: ref(abs) };
    const found = await findBySuffix(input, paths.root, paths.notesDir);
    if (found.length === 1) return { abs: found[0].abs, ref: found[0].ref };
    return {
      abs,
      ref: ref(abs),
      ...(found.length > 0 && { candidates: found.slice(0, 20).map((f) => f.ref) }),
    };
  }

  // A file of a project's board opened in the user's VS Code. JSON only, so
  // another site's form cannot post it.
  private handleOpen(req: http.IncomingMessage, res: http.ServerResponse): void {
    if (!/^application\/json\b/.test(req.headers["content-type"] ?? "")) {
      return json(res, 415, { error: "Send JSON" });
    }
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size <= 64 * 1024) chunks.push(c);
    });
    req.on("end", () => {
      if (size > 64 * 1024) return json(res, 413, { error: "Too large" });
      let body: unknown;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString());
      } catch {
        return json(res, 400, { error: "Not JSON" });
      }
      const { project, path: input, line } = (body ?? {}) as Record<string, unknown>;
      if (typeof project !== "string" || typeof input !== "string") {
        return json(res, 400, { error: "Give the project and the path" });
      }
      this.open(project, input, typeof line === "number" && line > 0 ? line : undefined).then(
        ([status, reply]) => json(res, status, reply),
        (e: unknown) => json(res, 500, { error: e instanceof Error ? e.message : String(e) }),
      );
    });
  }

  // Only an existing file: VS Code opens a folder as a new window, and a
  // missing file as an empty editor that saving would create.
  private async open(project: string, input: string, line: number | undefined) {
    const found = await this.projectPath(project, input);
    if ("status" in found) return [found.status, { error: found.error }] as const;
    const stat = await fs.promises.stat(found.abs).catch(() => null);
    if (!stat) return [404, { error: "No such file or directory" }] as const;
    if (!stat.isFile()) return [400, { error: "Not a file" }] as const;
    try {
      await this.openFile(found.abs, line);
      return [200, { opened: found.abs }] as const;
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      return [e instanceof VSCodeUnavailable ? 503 : 500, { error }] as const;
    }
  }

  // The changes of the repository holding `dir` (the workspace's folder by
  // default) against its base branch, or one file's diff.
  private handleDiff(url: URL, one: boolean, res: http.ServerResponse): void {
    const ws = url.searchParams.get("ws") ?? "";
    const cwd = this.cwdOf(ws) ?? os.homedir();
    const dir = resolveFilePath(cwd, url.searchParams.get("dir") || ".");
    const reply = (status: number, body: unknown) => {
      res.statusCode = status;
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.setHeader("Cache-Control", "no-store");
      res.end(JSON.stringify(body));
    };
    const q = (k: string) => url.searchParams.get(k) ?? "";
    const work = one
      ? fileDiff(
          dir,
          {
            path: q("path"),
            ...(q("old") && { oldPath: q("old") }),
            untracked: q("untracked") === "1",
          },
          q("against"),
        )
      : changes(dir, dir === cwd ? this.prBaseOf(ws) : null);
    work.then(
      (body) => reply(200, body),
      (e: unknown) =>
        reply(e instanceof NotARepository ? 404 : 400, {
          error: e instanceof Error ? e.message : String(e),
        }),
    );
  }

  // Serves a raw workspace/project file or upload with HTTP Range (206/416),
  // conditional caching (ETag/304), HEAD support, and optional lightweight WebP
  // previews (?w=<px>) / video posters (?poster=1).
  private sendMediaFile(
    req: http.IncomingMessage,
    url: URL,
    abs: string,
    res: http.ServerResponse,
    opts: { cacheControl: string; inlineFilename: boolean; fail: (e: unknown) => void },
  ): void {
    const headOnly = req.method === "HEAD";
    const ifNoneMatch = req.headers["if-none-match"];
    const poster = url.searchParams.get("poster") === "1";
    const previewWidth = poster ? null : parsePreviewWidth(url.searchParams.get("w"));

    void (async () => {
      try {
        const stat = await fs.promises.stat(abs);
        if (!stat.isFile()) return opts.fail(new NotRegularFile());
        // Verify readability before honoring ETag 304 or running ffmpeg so a
        // chmod 000 file still returns 403.
        await fs.promises.access(abs, fs.constants.R_OK);

        if (poster) {
          const etag = makeEtag(stat, "poster");
          if (etagMatches(ifNoneMatch, etag)) {
            res.statusCode = 304;
            res.setHeader("ETag", etag);
            res.setHeader("Cache-Control", opts.cacheControl);
            res.end();
            return;
          }
          const buf = await this.mediaCache.videoPoster(abs, stat);
          if (res.destroyed || res.writableEnded) return;
          if (!buf) {
            res.statusCode = 404;
            res.end();
            return;
          }
          res.statusCode = 200;
          res.setHeader("Content-Type", "image/webp");
          res.setHeader("Content-Length", buf.length);
          res.setHeader("ETag", etag);
          res.setHeader("Last-Modified", stat.mtime.toUTCString());
          res.setHeader("Cache-Control", opts.cacheControl);
          res.setHeader("Content-Security-Policy", "sandbox");
          res.setHeader("X-Content-Type-Options", "nosniff");
          res.end(headOnly ? undefined : buf);
          return;
        }

        if (previewWidth !== null) {
          const variantEtag = makeEtag(stat, `w${previewWidth}`);
          if (!req.headers.range && etagMatches(ifNoneMatch, variantEtag)) {
            res.statusCode = 304;
            res.setHeader("ETag", variantEtag);
            res.setHeader("Cache-Control", opts.cacheControl);
            res.end();
            return;
          }
          const buf = await this.mediaCache.imagePreview(abs, stat, previewWidth);
          if (res.destroyed || res.writableEnded) return;
          if (buf) {
            res.statusCode = 200;
            res.setHeader("Content-Type", "image/webp");
            res.setHeader("Content-Length", buf.length);
            res.setHeader("ETag", variantEtag);
            res.setHeader("Last-Modified", stat.mtime.toUTCString());
            res.setHeader("Cache-Control", opts.cacheControl);
            res.setHeader("X-Image-Preview", "webp");
            res.setHeader("Content-Security-Policy", "sandbox");
            res.setHeader("X-Content-Type-Options", "nosniff");
            res.end(headOnly ? undefined : buf);
            return;
          }
        }

        const etag = makeEtag(stat);
        const lastModified = stat.mtime.toUTCString();
        if (!req.headers.range && etagMatches(ifNoneMatch, etag)) {
          res.statusCode = 304;
          res.setHeader("ETag", etag);
          res.setHeader("Last-Modified", lastModified);
          res.setHeader("Cache-Control", opts.cacheControl);
          res.setHeader("Accept-Ranges", "bytes");
          res.end();
          return;
        }

        const range = parseRange(req.headers.range, stat.size);
        if (range === "unsatisfiable") {
          res.statusCode = 416;
          res.setHeader("Content-Range", `bytes */${stat.size}`);
          res.setHeader("Accept-Ranges", "bytes");
          res.end();
          return;
        }

        const ext = path.extname(abs).toLowerCase();
        const setCommonHeaders = () => {
          res.setHeader("Content-Type", MIME[ext] ?? "application/octet-stream");
          // A previewed .html/.svg must not run script on the app's origin; a
          // sandboxed PDF would not render at all.
          if (ext !== ".pdf") res.setHeader("Content-Security-Policy", "sandbox");
          res.setHeader("X-Content-Type-Options", "nosniff");
          res.setHeader("Cache-Control", opts.cacheControl);
          res.setHeader("Accept-Ranges", "bytes");
          res.setHeader("ETag", etag);
          res.setHeader("Last-Modified", lastModified);
          if (opts.inlineFilename) {
            const name = encodeURIComponent(path.basename(abs));
            res.setHeader("Content-Disposition", `inline; filename*=UTF-8''${name}`);
          }
          if (range) {
            res.statusCode = 206;
            res.setHeader("Content-Range", `bytes ${range.start}-${range.end}/${stat.size}`);
            res.setHeader("Content-Length", range.end - range.start + 1);
          } else {
            res.statusCode = 200;
            res.setHeader("Content-Length", stat.size);
          }
        };

        if (headOnly) {
          setCommonHeaders();
          res.end();
          return;
        }

        const stream =
          stat.size === 0
            ? fs.createReadStream(abs)
            : fs.createReadStream(abs, range ? { start: range.start, end: range.end } : undefined);
        stream.once("error", (e) => {
          if (!res.headersSent) opts.fail(e);
        });
        stream.once("open", () => {
          setCommonHeaders();
          pipeline(stream, res, () => {});
        });
      } catch (e) {
        if (!res.headersSent) opts.fail(e);
      }
    })();
  }

  private handleTranscribe(req: http.IncomingMessage, url: URL, res: http.ServerResponse): void {
    const config = this.voiceConfigOf();
    if (!config?.enabled) {
      req.resume();
      return json(res, 503, { error: "Voice transcription is not configured" });
    }
    const contentType = req.headers["content-type"];
    if (!normalizeAudioMime(contentType)) {
      req.resume();
      return json(res, 400, { error: "Unsupported Content-Type; expected audio/*" });
    }
    const declared = Number(req.headers["content-length"]);
    if (Number.isFinite(declared) && declared > MAX_AUDIO_BYTES) {
      req.resume();
      return json(res, 413, { error: "Audio exceeds 20 MB limit" });
    }

    const chunks: Buffer[] = [];
    let size = 0;
    let rejected = false;
    req.on("data", (chunk: Buffer) => {
      if (rejected) return;
      size += chunk.length;
      if (size > MAX_AUDIO_BYTES) {
        rejected = true;
        json(res, 413, { error: "Audio exceeds 20 MB limit" });
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (rejected) return;
      const audio = Buffer.concat(chunks);
      if (audio.length === 0) {
        return json(res, 400, { error: "Empty audio body" });
      }
      const wsId = url.searchParams.get("ws")?.trim();
      const context = wsId ? this.voiceContextOf(wsId) : undefined;
      void transcribeAudio(audio, contentType, config, context).then(
        (result) => {
          if (!res.destroyed && !res.writableEnded) json(res, 200, result);
        },
        (e: unknown) => {
          if (res.destroyed || res.writableEnded) return;
          if (e instanceof VoiceError) return json(res, e.status, { error: e.message });
          json(res, 502, { error: "Transcription failed" });
        },
      );
    });
  }

  private async handleUpload(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const rawName = (req.headers["x-filename"] as string) || "image.jpg";
    const ext = path.extname(rawName) || ".jpg";
    const filename = `${Date.now()}-${crypto.randomBytes(8).toString("hex")}${ext}`;
    const file = path.join(this.uploadsDir, filename);
    const size = await saveBody(req, res, file, 50 * 1024 * 1024);
    if (size === undefined) return;
    console.log(`[upload] saved ${rawName} → ${filename} (${size} bytes)`);
    res.setHeader("Content-Type", "application/json");
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.end(JSON.stringify({ url: `uploads/${filename}`, name: rawName }));
  }

  private async handleSnapshot(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const dir = path.join(this.baseDir, ".agent-team", "debug");
    await fs.promises.mkdir(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const file = path.join(dir, `snapshot-${stamp}.json`);
    const size = await saveBody(req, res, file, 8 * 1024 * 1024);
    if (size === undefined) return;
    const rel = path.relative(this.baseDir, file);
    console.log(`[debug] snapshot saved ${rel} (${size} bytes)`);
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ path: rel }));
  }

  private gzipped(file: string): Promise<Buffer> {
    const mtimeMs = fs.statSync(file).mtimeMs;
    const cached = this.gzipCache.get(file);
    if (cached && cached.mtimeMs === mtimeMs) return cached.data;
    const data = fs.promises
      .readFile(file)
      .then((buf) => gzip(buf, { level: 6 }))
      .catch((e: unknown) => {
        if (this.gzipCache.get(file)?.data === data) this.gzipCache.delete(file);
        throw e;
      });
    this.gzipCache.set(file, { mtimeMs, data });
    return data;
  }
}

function acceptsGzip(header: string | string[] | undefined): boolean {
  const accept = Array.isArray(header) ? header.join(",") : (header ?? "");
  let wildcard = false;
  for (const item of accept.toLowerCase().split(",")) {
    const [coding, ...params] = item.split(";").map((s) => s.trim());
    const quality = /^q\s*=\s*(0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/.exec(params.join(";"));
    const accepted = params.length === 0 || Number(quality?.[1]) > 0;
    if (coding === "gzip") return accepted;
    if (coding === "*") wildcard = accepted;
  }
  return wildcard;
}

async function saveBody(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  file: string,
  limit: number,
): Promise<number | undefined> {
  const tmp = path.join(path.dirname(file), `.partial-${crypto.randomUUID()}`);
  const handle = await fs.promises.open(tmp, "wx", 0o600);
  let size = 0;
  let published = false;
  try {
    try {
      for await (const chunk of req.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
        size += chunk.length;
        if (size > limit) break;
        await handle.writeFile(chunk);
      }
    } finally {
      await handle.close();
    }
    if (size <= limit && req.complete && !res.destroyed) {
      await fs.promises.rename(tmp, file);
      published = true;
      return size;
    }
  } finally {
    if (!published) await fs.promises.rm(tmp, { force: true });
  }
  if (size > limit) {
    req.resume();
    res.statusCode = 413;
    res.end();
  }
}

function json(res: http.ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(body));
}
