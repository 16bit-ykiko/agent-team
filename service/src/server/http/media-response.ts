import * as fs from "fs";
import type * as http from "http";
import * as path from "path";
import { pipeline } from "stream";
import { MediaPreviewCache, etagMatches, makeEtag, parsePreviewWidth, parseRange } from "../media";
import { NotRegularFile } from "../../repo/files";
import { MIME } from "./response";
// Serves a raw workspace/project file or upload with HTTP Range (206/416),
// conditional caching (ETag/304), HEAD support, and optional lightweight WebP
// previews (?w=<px>) / video posters (?poster=1).
export function sendMediaFile(
  mediaCache: MediaPreviewCache,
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
        const buf = await mediaCache.videoPoster(abs, stat);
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
        const buf = await mediaCache.imagePreview(abs, stat, previewWidth);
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
