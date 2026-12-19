import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import * as fs from "fs";
import * as http from "http";
import * as net from "net";
import * as os from "os";
import * as path from "path";
import { Auth } from "../../src/server/auth";
import { HttpHandler } from "../../src/server/http";
import {
  MediaPreviewCache,
  PREVIEW_MIN_BYTES,
  etagMatches,
  makeEtag,
  parsePreviewWidth,
  parseRange,
} from "../../src/server/media";
import { readFileView } from "../../src/repo/files";

describe("parseRange", () => {
  it("parses standard byte ranges, open-ended ranges, and suffix ranges", () => {
    expect(parseRange("bytes=0-0", 10)).toEqual({ start: 0, end: 0 });
    expect(parseRange("bytes=0-3", 10)).toEqual({ start: 0, end: 3 });
    expect(parseRange("bytes=4-", 10)).toEqual({ start: 4, end: 9 });
    expect(parseRange("bytes=-3", 10)).toEqual({ start: 7, end: 9 });
    expect(parseRange("bytes=-50", 10)).toEqual({ start: 0, end: 9 });
    expect(parseRange("bytes=5-999", 10)).toEqual({ start: 5, end: 9 });
  });

  it("rejects unsatisfiable ranges and ignores malformed or multi-range headers", () => {
    expect(parseRange("bytes=10-", 10)).toBe("unsatisfiable");
    expect(parseRange("bytes=5-3", 10)).toBe("unsatisfiable");
    expect(parseRange("bytes=-0", 10)).toBe("unsatisfiable");
    expect(parseRange("bytes=0-0", 0)).toBe("unsatisfiable");
    expect(parseRange(undefined, 10)).toBeNull();
    expect(parseRange("items=0-5", 10)).toBeNull();
    expect(parseRange("bytes=0-1, 4-5", 10)).toBeNull();
    expect(parseRange("bytes=abc-def", 10)).toBeNull();
  });
});

describe("ETag and preview width helpers", () => {
  it("matches strong, weak, wildcard and comma-separated ETags", () => {
    const etag = 'W/"10-abc"';
    expect(etagMatches('W/"10-abc"', etag)).toBe(true);
    expect(etagMatches('"10-abc"', etag)).toBe(true);
    expect(etagMatches("*", etag)).toBe(true);
    expect(etagMatches('"other", W/"10-abc"', etag)).toBe(true);
    expect(etagMatches('"different"', etag)).toBe(false);
    expect(etagMatches(undefined, etag)).toBe(false);
  });

  it("clamps requested preview widths into discrete cache buckets", () => {
    expect(parsePreviewWidth("300")).toBe(480);
    expect(parsePreviewWidth("480")).toBe(480);
    expect(parsePreviewWidth("700")).toBe(960);
    expect(parsePreviewWidth("1100")).toBe(1200);
    expect(parsePreviewWidth("4000")).toBe(1600);
    expect(parsePreviewWidth(null)).toBeNull();
    expect(parsePreviewWidth("0")).toBeNull();
    expect(parsePreviewWidth("-10")).toBeNull();
    expect(parsePreviewWidth("wide")).toBeNull();
  });
});

describe("MediaPreviewCache", () => {
  const fakeStat = (size: number, mtimeMs = 1000) => ({ size, mtimeMs }) as fs.Stats;

  it("skips small files and non-transcodable formats", async () => {
    const runner = vi.fn(() => Promise.resolve(Buffer.from("webp")));
    const cache = new MediaPreviewCache(runner);
    expect(await cache.imagePreview("/a/small.png", fakeStat(1024), 480)).toBeNull();
    expect(
      await cache.imagePreview("/a/vector.svg", fakeStat(PREVIEW_MIN_BYTES * 2), 480),
    ).toBeNull();
    expect(
      await cache.imagePreview("/a/anim.gif", fakeStat(PREVIEW_MIN_BYTES * 2), 480),
    ).toBeNull();
    expect(runner).not.toHaveBeenCalled();
  });

  it("caches results, deduplicates concurrent requests, and invalidates on mtime/size change", async () => {
    const webp = Buffer.from("RIFFxxxxWEBPVP8 ");
    const runner = vi.fn(() => new Promise<Buffer>((r) => setTimeout(() => r(webp), 10)));
    const cache = new MediaPreviewCache(runner);
    const stat = fakeStat(PREVIEW_MIN_BYTES * 4, 1000);

    const [a, b] = await Promise.all([
      cache.imagePreview("/a/photo.png", stat, 960),
      cache.imagePreview("/a/photo.png", stat, 960),
    ]);
    expect(a).toEqual(webp);
    expect(b).toEqual(webp);
    expect(runner).toHaveBeenCalledTimes(1);

    // Cache hit
    expect(await cache.imagePreview("/a/photo.png", stat, 960)).toEqual(webp);
    expect(runner).toHaveBeenCalledTimes(1);

    // mtime changed -> re-transcodes
    expect(
      await cache.imagePreview("/a/photo.png", fakeStat(PREVIEW_MIN_BYTES * 4, 2000), 960),
    ).toEqual(webp);
    expect(runner).toHaveBeenCalledTimes(2);
  });

  it("returns null if preview is not smaller than original or ffmpeg is missing", async () => {
    const huge = Buffer.alloc(PREVIEW_MIN_BYTES * 2, 1);
    const cache1 = new MediaPreviewCache(vi.fn(() => Promise.resolve(huge)));
    expect(await cache1.imagePreview("/a/big.png", fakeStat(PREVIEW_MIN_BYTES), 960)).toBeNull();

    const enoent = Object.assign(new Error("spawn ffmpeg ENOENT"), { code: "ENOENT" });
    const runner = vi.fn(() => Promise.reject(enoent));
    const cache2 = new MediaPreviewCache(runner);
    expect(await cache2.imagePreview("/a/a.png", fakeStat(PREVIEW_MIN_BYTES * 2), 960)).toBeNull();
    expect(await cache2.imagePreview("/a/b.png", fakeStat(PREVIEW_MIN_BYTES * 2), 960)).toBeNull();
    expect(await cache2.videoPoster("/a/v.mp4", fakeStat(1000))).toBeNull();
    expect(runner).toHaveBeenCalledTimes(1);
  });
});

describe("HTTP media serving (Range, ETag, MIME, preview, poster)", () => {
  let base: string;
  let web: string;
  let uploads: string;
  let mediaDir: string;
  let server: http.Server;
  let port: number;
  const fakeWebp = Buffer.from("RIFF0000WEBPVP8 fake");
  const fakePoster = Buffer.from("RIFF0000WEBPVP8 post");
  let runner: ReturnType<typeof vi.fn<(args: string[]) => Promise<Buffer>>>;

  function request(
    pathname: string,
    opts: { method?: string; headers?: Record<string, string> } = {},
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
      req.end();
    });
  }

  beforeAll(async () => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), "agent-team-media-"));
    web = path.join(base, "web");
    uploads = path.join(base, "uploads");
    mediaDir = path.join(base, "files");
    fs.mkdirSync(web, { recursive: true });
    fs.mkdirSync(uploads, { recursive: true });
    fs.mkdirSync(mediaDir, { recursive: true });
    fs.writeFileSync(path.join(web, "index.html"), "<html></html>");

    fs.writeFileSync(path.join(mediaDir, "clip.mp4"), "0123456789abcdef");
    fs.writeFileSync(path.join(mediaDir, "voice.mp3"), "ID3-audio-data");
    fs.writeFileSync(
      path.join(mediaDir, "large.png"),
      Buffer.alloc(PREVIEW_MIN_BYTES + 2048, 0x42),
    );
    fs.writeFileSync(path.join(mediaDir, "small.png"), "tiny-png");
    fs.writeFileSync(path.join(uploads, "chat-clip.mp4"), "abcdefghij");
    fs.writeFileSync(
      path.join(uploads, "chat-big.png"),
      Buffer.alloc(PREVIEW_MIN_BYTES + 1024, 0x41),
    );

    runner = vi.fn((args: string[]) => {
      const input = args[args.indexOf("-i") + 1] ?? "";
      return Promise.resolve(input.endsWith(".mp4") ? fakePoster : fakeWebp);
    });
    const cache = new MediaPreviewCache(runner);
    const auth = new Auth(() => null);
    const handler = new HttpHandler(
      auth,
      web,
      uploads,
      base,
      () => mediaDir,
      () => undefined,
      () => undefined,
      undefined,
      () => undefined,
      cache,
    );
    server = http.createServer((req, res) => handler.handle(req, res));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    port = (server.address() as net.AddressInfo).port;
  });

  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    fs.rmSync(base, { recursive: true, force: true });
  });

  it("classifies video and audio files in readFileView", async () => {
    expect(await readFileView(path.join(mediaDir, "clip.mp4"))).toMatchObject({
      kind: "video",
      size: 16,
    });
    expect(await readFileView(path.join(mediaDir, "voice.mp3"))).toMatchObject({
      kind: "audio",
      size: 14,
    });
  });

  it("serves video/audio with MIME types, HTTP Range 206, 416, and HEAD", async () => {
    const full = await request("/api/file/raw?ws=w1&path=clip.mp4");
    expect(full.status).toBe(200);
    expect(full.headers["content-type"]).toBe("video/mp4");
    expect(full.headers["accept-ranges"]).toBe("bytes");
    expect(full.headers["content-length"]).toBe("16");
    expect(full.headers["cache-control"]).toBe("private, no-cache");
    expect(full.headers.etag).toBeTruthy();
    expect(full.body.toString()).toBe("0123456789abcdef");

    const partial = await request("/api/file/raw?ws=w1&path=clip.mp4", {
      headers: { Range: "bytes=4-9" },
    });
    expect(partial.status).toBe(206);
    expect(partial.headers["content-range"]).toBe("bytes 4-9/16");
    expect(partial.headers["content-length"]).toBe("6");
    expect(partial.body.toString()).toBe("456789");

    const suffix = await request("/api/file/raw?ws=w1&path=clip.mp4", {
      headers: { Range: "bytes=-4" },
    });
    expect(suffix.status).toBe(206);
    expect(suffix.headers["content-range"]).toBe("bytes 12-15/16");
    expect(suffix.body.toString()).toBe("cdef");

    const bad = await request("/api/file/raw?ws=w1&path=clip.mp4", {
      headers: { Range: "bytes=999-" },
    });
    expect(bad.status).toBe(416);
    expect(bad.headers["content-range"]).toBe("bytes */16");

    const head = await request("/api/file/raw?ws=w1&path=clip.mp4", { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.headers["content-length"]).toBe("16");
    expect(head.body.length).toBe(0);

    const audio = await request("/api/file/raw?ws=w1&path=voice.mp3");
    expect(audio.status).toBe(200);
    expect(audio.headers["content-type"]).toBe("audio/mpeg");
  });

  it("supports Range, HEAD, and ETag/304 on /uploads/* and /api/file/raw", async () => {
    const first = await request("/api/file/raw?ws=w1&path=small.png");
    expect(first.status).toBe(200);
    const etag = first.headers.etag as string;
    expect(etag).toBe(makeEtag(fs.statSync(path.join(mediaDir, "small.png"))));

    const notModified = await request("/api/file/raw?ws=w1&path=small.png", {
      headers: { "If-None-Match": etag },
    });
    expect(notModified.status).toBe(304);
    expect(notModified.body.length).toBe(0);

    const upRange = await request("/uploads/chat-clip.mp4", {
      headers: { Range: "bytes=2-5" },
    });
    expect(upRange.status).toBe(206);
    expect(upRange.headers["content-type"]).toBe("video/mp4");
    expect(upRange.headers["content-range"]).toBe("bytes 2-5/10");
    expect(upRange.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
    expect(upRange.body.toString()).toBe("cdef");

    const upHead = await request("/uploads/chat-clip.mp4", { method: "HEAD" });
    expect(upHead.status).toBe(200);
    expect(upHead.headers["content-length"]).toBe("10");
    expect(upHead.body.length).toBe(0);
  });

  it("serves lightweight WebP image previews (?w=) with variant ETag and video posters (?poster=1)", async () => {
    const preview = await request("/api/file/raw?ws=w1&path=large.png&w=480");
    expect(preview.status).toBe(200);
    expect(preview.headers["content-type"]).toBe("image/webp");
    expect(preview.headers["x-image-preview"]).toBe("webp");
    expect(preview.body).toEqual(fakeWebp);

    const cached = await request("/api/file/raw?ws=w1&path=large.png&w=480", {
      headers: { "If-None-Match": preview.headers.etag as string },
    });
    expect(cached.status).toBe(304);
    expect(cached.body.length).toBe(0);

    // Small file ignores ?w= and serves original bytes
    const small = await request("/api/file/raw?ws=w1&path=small.png&w=480");
    expect(small.status).toBe(200);
    expect(small.headers["content-type"]).toBe("image/png");
    expect(small.headers["x-image-preview"]).toBeUndefined();
    expect(small.body.toString()).toBe("tiny-png");

    // Uploaded large image also supports ?w= preview
    const upPreview = await request("/uploads/chat-big.png?w=480");
    expect(upPreview.status).toBe(200);
    expect(upPreview.headers["content-type"]).toBe("image/webp");
    expect(upPreview.body).toEqual(fakeWebp);

    // Video poster
    const poster = await request("/api/file/raw?ws=w1&path=clip.mp4&poster=1");
    expect(poster.status).toBe(200);
    expect(poster.headers["content-type"]).toBe("image/webp");
    expect(poster.body).toEqual(fakePoster);

    // Poster on non-video returns 404
    const noPoster = await request("/api/file/raw?ws=w1&path=small.png&poster=1");
    expect(noPoster.status).toBe(404);
  });
});
