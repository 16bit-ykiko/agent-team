import { execFile } from "child_process";
import type * as fs from "fs";
import * as path from "path";

export interface ByteRange {
  start: number;
  end: number;
}

export type ParsedRange = ByteRange | "unsatisfiable" | null;

// Single-range bytes=... parser (RFC 9110 §14.1.2). Multi-range requests fall
// back to a 200 full response (null), which is standards-compliant and avoids
// multipart/byteranges complexity.
export function parseRange(header: string | undefined, total: number): ParsedRange {
  if (!header) return null;
  const trimmed = header.trim();
  if (!/^bytes=/i.test(trimmed)) return null;
  const spec = trimmed.slice(6).trim();
  if (!spec || spec.includes(",")) return null;
  if (total <= 0) return "unsatisfiable";
  const dash = spec.indexOf("-");
  if (dash < 0) return null;
  const left = spec.slice(0, dash).trim();
  const right = spec.slice(dash + 1).trim();

  if (left === "") {
    if (!/^\d+$/.test(right)) return null;
    const suffix = Number(right);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return "unsatisfiable";
    return { start: Math.max(0, total - suffix), end: total - 1 };
  }
  if (!/^\d+$/.test(left)) return null;
  const start = Number(left);
  if (!Number.isSafeInteger(start) || start >= total) return "unsatisfiable";
  if (right === "") return { start, end: total - 1 };
  if (!/^\d+$/.test(right)) return null;
  const end = Number(right);
  if (!Number.isSafeInteger(end) || end < start) return "unsatisfiable";
  return { start, end: Math.min(end, total - 1) };
}

export function makeEtag(stat: fs.Stats, variant = ""): string {
  const base = `${stat.size.toString(16)}-${Math.trunc(stat.mtimeMs).toString(16)}`;
  return `W/"${variant ? `${base}-${variant}` : base}"`;
}

export function etagMatches(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  const clean = (tag: string) => tag.trim().replace(/^W\//, "");
  const target = clean(etag);
  return header.split(",").some((part) => {
    const t = part.trim();
    return t === "*" || clean(t) === target;
  });
}

const WIDTH_BUCKETS = [480, 960, 1200, 1600] as const;

export function parsePreviewWidth(raw: string | null): number | null {
  if (!raw) return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return null;
  for (const bucket of WIDTH_BUCKETS) {
    if (n <= bucket) return bucket;
  }
  return WIDTH_BUCKETS[WIDTH_BUCKETS.length - 1];
}

export const TRANSCODE_IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".bmp"]);
export const POSTER_VIDEO_EXTS = new Set([".mp4", ".webm", ".mov", ".m4v", ".ogv", ".mkv"]);
export const PREVIEW_MIN_BYTES = 64 * 1024;

export type FfmpegRunner = (args: string[]) => Promise<Buffer>;

function defaultRunFfmpeg(args: string[]): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    execFile(
      "ffmpeg",
      args,
      { encoding: "buffer", maxBuffer: 16 * 1024 * 1024, timeout: 10_000 },
      (err, stdout) => {
        if (err) {
          const error = new Error(err.message || "ffmpeg failed");
          if (typeof err.code === "string") (error as NodeJS.ErrnoException).code = err.code;
          reject(error);
        } else {
          resolve(stdout);
        }
      },
    );
  });
}

// Bounded in-memory LRU cache for lightweight WebP image previews and video
// poster frames generated asynchronously via ffmpeg. Degrades to null (serve
// original / no poster) whenever ffmpeg is absent or fails.
export class MediaPreviewCache {
  private cache = new Map<string, Buffer>();
  private inFlight = new Map<string, Promise<Buffer | null>>();
  private totalBytes = 0;
  private ffmpegMissing = false;
  private running = 0;
  private queue: Array<() => void> = [];

  constructor(
    private runFfmpeg: FfmpegRunner = defaultRunFfmpeg,
    private maxBytes = 48 * 1024 * 1024,
    private maxEntries = 160,
    private maxConcurrent = 2,
  ) {}

  async imagePreview(abs: string, stat: fs.Stats, width: number): Promise<Buffer | null> {
    if (this.ffmpegMissing) return null;
    const ext = path.extname(abs).toLowerCase();
    if (!TRANSCODE_IMAGE_EXTS.has(ext) || stat.size < PREVIEW_MIN_BYTES) return null;
    const key = `img:${abs}\0${stat.size}\0${Math.trunc(stat.mtimeMs)}\0${width}`;
    return this.getOrCompute(key, async () => {
      const buf = await this.exec([
        "-nostdin",
        "-v",
        "error",
        "-i",
        abs,
        "-vf",
        `scale='min(${width},iw)':-1`,
        "-frames:v",
        "1",
        "-c:v",
        "libwebp",
        "-quality",
        "80",
        "-compression_level",
        "4",
        "-f",
        "webp",
        "pipe:1",
      ]);
      // Only serve the transcoded preview if it is actually smaller than the original.
      return buf && buf.length > 0 && buf.length < stat.size ? buf : null;
    });
  }

  async videoPoster(abs: string, stat: fs.Stats): Promise<Buffer | null> {
    if (this.ffmpegMissing) return null;
    const ext = path.extname(abs).toLowerCase();
    if (!POSTER_VIDEO_EXTS.has(ext) || stat.size === 0) return null;
    const key = `poster:${abs}\0${stat.size}\0${Math.trunc(stat.mtimeMs)}`;
    return this.getOrCompute(key, async () => {
      const buf = await this.exec([
        "-nostdin",
        "-v",
        "error",
        "-i",
        abs,
        "-vf",
        "scale='min(960,iw)':-1",
        "-frames:v",
        "1",
        "-c:v",
        "libwebp",
        "-quality",
        "75",
        "-compression_level",
        "4",
        "-f",
        "webp",
        "pipe:1",
      ]);
      return buf && buf.length > 0 ? buf : null;
    });
  }

  private getOrCompute(key: string, compute: () => Promise<Buffer | null>): Promise<Buffer | null> {
    const hit = this.cache.get(key);
    if (hit) {
      this.cache.delete(key);
      this.cache.set(key, hit);
      return Promise.resolve(hit);
    }
    const existing = this.inFlight.get(key);
    if (existing) return existing;
    const task = compute()
      .then((buf) => {
        if (buf) this.put(key, buf);
        return buf;
      })
      .finally(() => {
        this.inFlight.delete(key);
      });
    this.inFlight.set(key, task);
    return task;
  }

  private put(key: string, buf: Buffer): void {
    if (buf.length > this.maxBytes) return;
    const prev = this.cache.get(key);
    if (prev) {
      this.totalBytes -= prev.length;
      this.cache.delete(key);
    }
    while (
      this.cache.size > 0 &&
      (this.totalBytes + buf.length > this.maxBytes || this.cache.size >= this.maxEntries)
    ) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.totalBytes -= this.cache.get(oldest)!.length;
      this.cache.delete(oldest);
    }
    this.cache.set(key, buf);
    this.totalBytes += buf.length;
  }

  private async exec(args: string[]): Promise<Buffer | null> {
    await this.acquire();
    try {
      return await this.runFfmpeg(args);
    } catch (e: unknown) {
      if ((e as NodeJS.ErrnoException)?.code === "ENOENT") {
        this.ffmpegMissing = true;
      }
      return null;
    } finally {
      this.release();
    }
  }

  private acquire(): Promise<void> {
    if (this.running < this.maxConcurrent) {
      this.running++;
      return Promise.resolve();
    }
    return new Promise((resolve) => this.queue.push(resolve));
  }

  private release(): void {
    const next = this.queue.shift();
    if (next) next();
    else this.running--;
  }
}
