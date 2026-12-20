import { createHash } from "crypto";
import * as fs from "fs";
import type * as http from "http";
import * as path from "path";
import { promisify } from "util";
import * as zlib from "zlib";
import { z } from "zod";
import { MIME, assetEncoding, json } from "./response";

const gzip = promisify(zlib.gzip);
const GZIP_EXTS = new Set([".js", ".css", ".html", ".json", ".svg", ".webmanifest"]);
const buildId = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/);
const timestamp = z.number().int().nonnegative();
const pointerSchema = z.object({
  buildId,
  publishedAt: timestamp,
  previous: z.array(z.object({ buildId, retiredAt: timestamp })),
});

interface Release {
  buildId: string;
  publishedAt: number;
  directories: string[];
}

function identity(file: string) {
  const s = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  return s?.isFile() ? [s.dev, s.ino, s.mtimeNs, s.size].join(":") : undefined;
}

function canonical(file: string) {
  try {
    return fs.realpathSync.native(file) === file;
  } catch {
    return false;
  }
}

export class Assets {
  private gzipCache = new Map<string, { key: string; data: Promise<Buffer> }>();
  private html?: { key: string; data: Promise<Buffer> };
  private cached?: Release;
  private key?: string;
  private published = false;

  constructor(
    private webDir: string,
    private transform?: (html: string, buildId: string) => string,
  ) {
    this.webDir = path.resolve(webDir);
  }

  buildId(): string {
    return this.release()?.buildId ?? "";
  }

  release(): Release | undefined {
    const pointer = path.join(this.webDir, ".current.json");
    const index = path.join(this.webDir, "index.html");
    try {
      if (this.transform && !canonical(this.webDir)) return;
      const id = identity(pointer);
      if (!id && !this.published && !this.transform && !fs.existsSync(pointer)) {
        const key = identity(index);
        if (!key || !canonical(index)) return;
        if (key !== this.key) {
          const html = fs.readFileSync(index, "utf8");
          this.cached = {
            buildId:
              /<meta name="agent-team-build" content="([a-zA-Z0-9_-]{1,64})"/.exec(html)?.[1] ??
              createHash("sha1").update(html).digest("hex").slice(0, 12),
            publishedAt: fs.statSync(index).mtimeMs,
            directories: [this.webDir],
          };
          this.key = key;
        }
        return this.cached;
      }
      if (!id && !this.published) return;
      this.published = true;
      if (!id) throw new Error("Missing release pointer");
      if (this.key !== id) {
        const data = pointerSchema.parse(JSON.parse(fs.readFileSync(pointer, "utf8")));
        const directories = [data, ...data.previous].map((item) =>
          path.join(this.webDir, ".releases", item.buildId),
        );
        const entry = path.join(directories[0], "index.html");
        if (!canonical(entry) || !identity(entry)) throw new Error("Invalid release entry");
        this.cached = { buildId: data.buildId, publishedAt: data.publishedAt, directories };
        this.key = id;
        this.html = undefined;
        for (const file of this.gzipCache.keys()) {
          if (!directories.some((dir) => file.startsWith(dir + path.sep)))
            this.gzipCache.delete(file);
        }
      }
      if (this.transform && this.cached) {
        const entry = path.join(this.cached.directories[0], "index.html");
        if (!canonical(entry) || !identity(entry)) return;
      }
      return this.cached;
    } catch (error) {
      console.error("Cannot resolve UI release", error);
      if (!this.transform && this.cached?.directories[0] !== this.webDir) return this.cached;
    }
  }

  async serve(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    pathname: string,
    release = this.release(),
  ): Promise<void> {
    res.setHeader("Cache-Control", this.transform ? "private, no-store" : "no-store");
    const name = pathname === "/" ? "/index.html" : pathname;
    const hashed = name.startsWith("/assets/");
    if (
      release &&
      !name.includes("\0") &&
      !name.includes("\\") &&
      !name.split("/").some((segment) => segment.startsWith(".") || segment === "replay.jsonl")
    ) {
      for (let attempt = 0; attempt < 2 && release; attempt++) {
        const dirs = hashed ? release.directories : release.directories.slice(0, 1);
        try {
          for (const dir of dirs) {
            const file = path.join(dir, name);
            if (!canonical(file)) continue;
            const key = identity(file);
            if (!key) continue;
            const ext = path.extname(file);
            res.setHeader("Vary", "Accept-Encoding");
            const encoding = assetEncoding(req.headers["accept-encoding"], GZIP_EXTS.has(ext));
            if (!encoding) {
              res.statusCode = 406;
              res.end();
              return;
            }
            const data = await this.read(
              file,
              key,
              encoding,
              name === "/index.html" ? release.buildId : undefined,
            );
            if (encoding === "gzip") res.setHeader("Content-Encoding", "gzip");
            res.setHeader("Content-Type", MIME[ext] ?? "application/octet-stream");
            if (!this.transform) {
              if (hashed) res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
              else if (/^\/(avatars|icons|file-icons)\//.test(name))
                res.setHeader("Cache-Control", "public, max-age=86400");
            }
            res.end(data);
            return;
          }
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "ENOENT")
            return json(res, 500, { error: "Asset read failed" });
          release = this.release();
          continue;
        }
        const next = this.release();
        if (next === release) break;
        release = next;
      }
    }
    res.statusCode = 404;
    res.end("Not found");
  }

  private async read(
    file: string,
    key: string,
    encoding: "gzip" | "identity",
    id?: string,
  ): Promise<Buffer> {
    const cached = this.gzipCache.get(file);
    if (encoding === "gzip" && cached?.key === key) return cached.data;
    let data: Promise<Buffer>;
    const transform = this.transform;
    if (transform && id) {
      if (this.html?.key !== key) {
        const html = fs.promises
          .readFile(file, "utf8")
          .then((text) => Buffer.from(transform(text, id)));
        this.html = { key, data: html };
        void html.catch(() => {
          if (this.html?.data === html) this.html = undefined;
        });
      }
      data = this.html.data;
    } else data = fs.promises.readFile(file);
    if (encoding === "identity") return data;
    const compressed = data.then((buf) => gzip(buf, { level: 6 }));
    this.gzipCache.set(file, { key, data: compressed });
    try {
      return await compressed;
    } catch (e) {
      if (this.gzipCache.get(file)?.data === compressed) this.gzipCache.delete(file);
      throw e;
    }
  }
}
