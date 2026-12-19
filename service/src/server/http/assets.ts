import * as crypto from "crypto";
import * as fs from "fs";
import type * as http from "http";
import * as path from "path";
import { promisify } from "util";
import * as zlib from "zlib";
import { MIME, assetEncoding, writeError } from "./response";

const gzip = promisify(zlib.gzip);
const GZIP_EXTS = new Set([".js", ".css", ".html", ".json", ".svg", ".webmanifest"]);

export class Assets {
  // Pre-compressed static assets (the JS bundle is ~600 KB raw; gzip is
  // roughly a quarter of that). Cached by path + mtime.
  private gzipCache = new Map<string, { mtimeMs: number; data: Promise<Buffer> }>();
  private cachedBuildId: string | null = null;

  constructor(private webDir: string) {}

  async serve(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    pathname: string,
  ): Promise<void> {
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
    res.setHeader("Vary", "Accept-Encoding");
    const encoding = assetEncoding(req.headers["accept-encoding"], GZIP_EXTS.has(ext));
    if (!encoding) {
      res.statusCode = 406;
      res.end();
      return;
    }
    let data: Buffer;
    try {
      data = encoding === "gzip" ? await this.gzipped(target) : await fs.promises.readFile(target);
    } catch (e) {
      return writeError(req, res, e);
    }
    if (encoding === "gzip") res.setHeader("Content-Encoding", "gzip");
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
    res.end(data);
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
