import { execFile } from "child_process";
import * as fs from "fs";
import * as path from "path";

export const FILE_INDEX_MAX_PATHS = 50_000;
export const FILE_INDEX_MAX_BYTES = 4 * 1024 * 1024;
export const FILE_INDEX_CACHE_TTL_MS = 30_000;
export const FILE_INDEX_TIMEOUT_MS = 5_000;

export interface FileIndexResult {
  files: string[];
  truncated: boolean;
  generation: number;
}

export interface FileIndexOptions {
  force?: boolean;
  // When true, do not fall back to walking a non-Git folder.
  gitOnly?: boolean;
  maxPaths?: number;
  maxBytes?: number;
  timeoutMs?: number;
}

let nextGeneration = 1;
const cache = new Map<string, { at: number; promise: Promise<FileIndexResult> }>();

export function clearFileIndexCache(): void {
  cache.clear();
}

type GitLsFilesResult =
  { status: "ok"; stdout: string } | { status: "not_git" } | { status: "error" };

function runGitLsFiles(root: string, timeoutMs: number): Promise<GitLsFilesResult> {
  return new Promise((resolve) => {
    try {
      execFile(
        "git",
        ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
        { cwd: root, encoding: "utf-8", timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 },
        (err, stdout, stderr) => {
          if (!err) {
            resolve({ status: "ok", stdout });
            return;
          }
          const msg = typeof stderr === "string" ? stderr : "";
          if (/not a git repository/i.test(msg)) {
            resolve({ status: "not_git" });
            return;
          }
          resolve({ status: "error" });
        },
      );
    } catch {
      resolve({ status: "error" });
    }
  });
}

function boundGitOutput(
  stdout: string,
  maxPaths: number,
  maxBytes: number,
): { files: string[]; truncated: boolean } {
  const files: string[] = [];
  let bytes = 0;
  let truncated = false;
  let start = 0;
  while (start < stdout.length) {
    const end = stdout.indexOf("\0", start);
    const raw = end === -1 ? stdout.slice(start) : stdout.slice(start, end);
    start = end === -1 ? stdout.length : end + 1;
    if (!raw || raw.endsWith("/")) continue;
    const len = Buffer.byteLength(raw, "utf-8");
    if (files.length >= maxPaths || bytes + len > maxBytes) {
      truncated = true;
      break;
    }
    files.push(raw);
    bytes += len;
  }
  return { files, truncated };
}

async function isNestedCheckout(dir: string): Promise<boolean> {
  try {
    await fs.promises.lstat(path.join(dir, ".git"));
    return true;
  } catch {
    return false;
  }
}

async function walkNonGit(
  root: string,
  maxPaths: number,
  maxBytes: number,
  timeoutMs: number,
): Promise<{ files: string[]; truncated: boolean }> {
  const deadline = Date.now() + timeoutMs;
  const files: string[] = [];
  let bytes = 0;
  let truncated = false;
  const queue: string[] = [""];
  const CONCURRENCY = 8;

  while (queue.length > 0 && !truncated) {
    if (Date.now() >= deadline) {
      truncated = true;
      break;
    }
    const batch = queue.splice(0, CONCURRENCY);
    const results = await Promise.all(
      batch.map(async (relDir) => {
        const absDir = relDir ? path.join(root, relDir) : root;
        let dirents: fs.Dirent[];
        try {
          dirents = await fs.promises.readdir(absDir, { withFileTypes: true });
        } catch {
          return { subdirs: [] as string[], entries: [] as string[] };
        }
        dirents.sort((a, b) => a.name.localeCompare(b.name));
        const subdirs: string[] = [];
        const entries: string[] = [];
        for (const d of dirents) {
          if (d.name === ".git" || d.isSymbolicLink()) continue;
          const rel = relDir ? `${relDir}/${d.name}` : d.name;
          if (d.isDirectory()) {
            if (await isNestedCheckout(path.join(root, rel))) continue;
            subdirs.push(rel);
          } else if (d.isFile()) {
            entries.push(rel);
          }
        }
        return { subdirs, entries };
      }),
    );

    for (const r of results) {
      for (const f of r.entries) {
        const len = Buffer.byteLength(f, "utf-8");
        if (files.length >= maxPaths || bytes + len > maxBytes) {
          truncated = true;
          break;
        }
        files.push(f);
        bytes += len;
      }
      if (truncated) break;
      for (const sub of r.subdirs) queue.push(sub);
    }
  }

  return { files, truncated };
}

export async function indexDirectory(
  root: string,
  opts: FileIndexOptions = {},
): Promise<FileIndexResult> {
  const maxPaths = opts.maxPaths ?? FILE_INDEX_MAX_PATHS;
  const maxBytes = opts.maxBytes ?? FILE_INDEX_MAX_BYTES;
  const timeoutMs = opts.timeoutMs ?? FILE_INDEX_TIMEOUT_MS;
  const key = `${root}\0${opts.gitOnly ? "git" : "any"}\0${maxPaths}\0${maxBytes}`;

  const hit = cache.get(key);
  if (!opts.force && hit && Date.now() - hit.at < FILE_INDEX_CACHE_TTL_MS) {
    return hit.promise;
  }

  const generation = nextGeneration++;
  const promise = (async (): Promise<FileIndexResult> => {
    const gitRes = await runGitLsFiles(root, timeoutMs);
    if (gitRes.status === "ok") {
      const { files, truncated } = boundGitOutput(gitRes.stdout, maxPaths, maxBytes);
      return { files, truncated, generation };
    }
    if (gitRes.status === "error") {
      // Never fall back to walking a Git repo when git itself failed or timed
      // out, since the non-Git walker would bypass .gitignore rules.
      cache.delete(key);
      return { files: [], truncated: !opts.gitOnly, generation };
    }
    if (opts.gitOnly) {
      return { files: [], truncated: false, generation };
    }
    const walked = await walkNonGit(root, maxPaths, maxBytes, timeoutMs);
    return { files: walked.files, truncated: walked.truncated, generation };
  })();

  cache.set(key, { at: Date.now(), promise });
  return promise;
}

export function listRepoFiles(root: string): Promise<string[]> {
  return indexDirectory(root, {
    gitOnly: true,
    maxPaths: Number.POSITIVE_INFINITY,
    maxBytes: Number.POSITIVE_INFINITY,
  }).then((r) => r.files);
}
