import * as crypto from "crypto";
import type * as http from "http";
import * as path from "path";
import { NotRegularFile } from "../../repo/files";
import type { MediaPreviewCache } from "../media";
import { sendMediaFile } from "./media-response";
import { MIME } from "./response";
import { saveBody } from "./body";

export function serveUpload(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  pathname: string,
  uploadsDir: string,
  mediaCache: MediaPreviewCache,
): void {
  const target = path.normalize(path.join(uploadsDir, pathname.slice("/uploads/".length)));
  if (!target.startsWith(uploadsDir + path.sep) && target !== uploadsDir) {
    res.statusCode = 403;
    res.end("Forbidden");
    return;
  }
  if (path.basename(target).startsWith(".partial-")) {
    res.statusCode = 404;
    res.end("Not found");
    return;
  }
  sendMediaFile(mediaCache, req, url, target, res, {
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
}

export async function handleUpload(
  uploadsDir: string,
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> {
  const rawName = (req.headers["x-filename"] as string) || "image.jpg";
  const suffix = path.extname(rawName).slice(1).toLowerCase();
  const mime = req.headers["content-type"]?.split(";")[0].trim().toLowerCase();
  const ext = /^[a-z0-9]{1,8}$/.test(suffix)
    ? "." + suffix
    : (Object.keys(MIME).find((ext) => MIME[ext] === mime) ?? ".jpg");
  const filename = `${Date.now()}-${crypto.randomBytes(8).toString("hex")}${ext}`;
  const file = path.join(uploadsDir, filename);
  const size = await saveBody(req, res, file, 50 * 1024 * 1024);
  if (size === undefined) return;
  console.log(`[upload] saved ${rawName} → ${filename} (${size} bytes)`);
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.end(JSON.stringify({ url: `uploads/${filename}`, name: rawName }));
}
