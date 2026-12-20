import * as fs from "fs";
import * as path from "path";

export const HTML_PREVIEW_LIMITS = {
  maxEntryBytes: 2 * 1024 * 1024,
  maxAssetBytes: 8 * 1024 * 1024,
  maxTotalBytes: 32 * 1024 * 1024,
  maxAssets: 256,
  maxDepth: 12,
} as const;

const PREVIEW_MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".apng": "image/apng",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
};

const SKIPPED_DIRS = new Set(["node_modules", ".git", ".agent-team"]);

export interface PreviewAsset {
  contentType: string;
  body: Buffer;
  ext: string;
}

export interface HtmlPreviewSnapshot {
  entryName: string;
  assets: Map<string, PreviewAsset>;
  totalBytes: number;
  truncated: boolean;
  singleFile: boolean;
  hasScripts: boolean;
  hasExternalRefs: boolean;
}

export class HtmlPreviewError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function isWithinRoot(target: string, root: string): boolean {
  const rel = path.relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function detectScripts(html: string): boolean {
  return /<script\b|\bon[a-z]{2,20}\s*=|javascript:/i.test(html);
}

function detectExternalRefs(html: string): boolean {
  return /(?:src|href|poster|action)\s*=\s*["']?\s*(?:https?:|\/\/)|url\(\s*["']?\s*(?:https?:|\/\/)/i.test(
    html,
  );
}

async function resolveAllowedRoots(roots: readonly string[]): Promise<string[]> {
  const real: string[] = [];
  for (const r of roots) {
    try {
      real.push(await fs.promises.realpath(r));
    } catch {
      // Root does not exist yet (e.g. empty project notes dir).
    }
  }
  return real;
}

// Constructs a bounded, immutable, read-only snapshot of an HTML document and
// (when inside an authorized workspace/project root) its approved sibling/child
// assets. Symlinks, hidden files, and files outside the entry's parent folder
// are never included.
export async function buildHtmlPreviewSnapshot(
  entryAbs: string,
  allowedRoots: readonly string[],
): Promise<HtmlPreviewSnapshot> {
  const ext = path.extname(entryAbs).toLowerCase();
  if (ext !== ".html" && ext !== ".htm") {
    throw new HtmlPreviewError(400, "Only HTML files can be previewed");
  }

  let lstat: fs.Stats;
  try {
    lstat = await fs.promises.lstat(entryAbs);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      throw new HtmlPreviewError(404, "No such file or directory");
    }
    if (code === "EACCES" || code === "EPERM") {
      throw new HtmlPreviewError(403, "Permission denied");
    }
    throw new HtmlPreviewError(500, e instanceof Error ? e.message : String(e));
  }

  if (lstat.isSymbolicLink() || !lstat.isFile()) {
    throw new HtmlPreviewError(400, "HTML preview requires a regular file");
  }
  if (lstat.size > HTML_PREVIEW_LIMITS.maxEntryBytes) {
    throw new HtmlPreviewError(413, "HTML file exceeds preview size limit");
  }

  const realEntry = await fs.promises.realpath(entryAbs);
  const realRoots = await resolveAllowedRoots(allowedRoots);
  const withinAuthorized = realRoots.some((root) => isWithinRoot(realEntry, root));

  const entryBuf = await fs.promises.readFile(realEntry);
  if (entryBuf.length > HTML_PREVIEW_LIMITS.maxEntryBytes) {
    throw new HtmlPreviewError(413, "HTML file exceeds preview size limit");
  }

  const entryName = path.basename(realEntry);
  const htmlText = entryBuf.toString("utf-8");
  const hasScripts = detectScripts(htmlText);
  const hasExternalRefs = detectExternalRefs(htmlText);

  const assets = new Map<string, PreviewAsset>();
  assets.set(entryName, {
    contentType: PREVIEW_MIME[ext],
    body: entryBuf,
    ext,
  });

  // Files outside authorized roots (e.g. /tmp/report.html) preview as a
  // self-contained single file without exposing any sibling directory files.
  if (!withinAuthorized) {
    return {
      entryName,
      assets,
      totalBytes: entryBuf.length,
      truncated: false,
      singleFile: true,
      hasScripts,
      hasExternalRefs,
    };
  }

  const baseDir = path.dirname(realEntry);
  let totalBytes = entryBuf.length;
  let truncated = false;

  const walk = async (dirAbs: string, relPrefix: string, depth: number): Promise<void> => {
    if (depth > HTML_PREVIEW_LIMITS.maxDepth) {
      truncated = true;
      return;
    }
    let dirents: fs.Dirent[];
    try {
      dirents = await fs.promises.readdir(dirAbs, { withFileTypes: true });
    } catch {
      return;
    }
    for (const d of dirents) {
      if (assets.size >= HTML_PREVIEW_LIMITS.maxAssets) {
        truncated = true;
        return;
      }
      if (d.name.startsWith(".") || SKIPPED_DIRS.has(d.name)) continue;
      if (d.isSymbolicLink()) continue;

      const full = path.join(dirAbs, d.name);
      const rel = relPrefix ? `${relPrefix}/${d.name}` : d.name;
      if (rel === entryName) continue;

      let st: fs.Stats;
      try {
        st = await fs.promises.lstat(full);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        await walk(full, rel, depth + 1);
        continue;
      }
      if (!st.isFile()) continue;

      const assetExt = path.extname(d.name).toLowerCase();
      const mime = PREVIEW_MIME[assetExt];
      if (!mime) continue;
      if (st.size > HTML_PREVIEW_LIMITS.maxAssetBytes) {
        truncated = true;
        continue;
      }
      if (totalBytes + st.size > HTML_PREVIEW_LIMITS.maxTotalBytes) {
        truncated = true;
        continue;
      }

      let realAsset: string;
      try {
        realAsset = await fs.promises.realpath(full);
      } catch {
        continue;
      }
      if (!isWithinRoot(realAsset, baseDir)) continue;

      try {
        const body = await fs.promises.readFile(realAsset);
        if (
          body.length > HTML_PREVIEW_LIMITS.maxAssetBytes ||
          totalBytes + body.length > HTML_PREVIEW_LIMITS.maxTotalBytes
        ) {
          truncated = true;
          continue;
        }
        assets.set(rel, { contentType: mime, body, ext: assetExt });
        totalBytes += body.length;
      } catch {
        continue;
      }
    }
  };

  await walk(baseDir, "", 0);

  return {
    entryName,
    assets,
    totalBytes,
    truncated,
    singleFile: false,
    hasScripts,
    hasExternalRefs,
  };
}
