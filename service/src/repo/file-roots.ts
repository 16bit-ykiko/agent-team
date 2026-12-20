import { execFile } from "child_process";
import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";

export interface WorkspaceRootSource {
  workspaceId: string;
  cwd: string;
  branch?: string | null;
  isPrimary?: boolean;
}

export interface FileRootDescriptor {
  id: string;
  path: string;
  label: string;
  branch: string | null;
  isGit: boolean;
  workspaceIds: string[];
}

const MAX_PATH = 4096;

function runGit(cwd: string, args: string[], timeout = 4000): Promise<string | null> {
  return new Promise((resolve) => {
    try {
      execFile(
        "git",
        args,
        { cwd, encoding: "utf-8", timeout, maxBuffer: 1024 * 1024 },
        (err, stdout) => resolve(err ? null : stdout),
      );
    } catch {
      resolve(null);
    }
  });
}

async function canonicalPath(dir: string): Promise<string> {
  try {
    return await fs.promises.realpath(dir);
  } catch {
    return path.resolve(dir);
  }
}

export function rootIdForPath(canonical: string): string {
  return `r-${crypto.createHash("sha256").update(canonical).digest("hex").slice(0, 12)}`;
}

// Resolve the actual working-tree top (`git rev-parse --show-toplevel`) so
// separate worktrees keep distinct root identities rather than collapsing to
// the main checkout as `repositoryRoot()` does.
export async function resolveWorkingTreeRoot(
  cwd: string,
  hintBranch?: string | null,
): Promise<{ root: string; isGit: boolean; branch: string | null }> {
  const top = (await runGit(cwd, ["rev-parse", "--show-toplevel"]))?.trim();
  if (!top) {
    return { root: await canonicalPath(cwd), isGit: false, branch: null };
  }
  const root = await canonicalPath(top);
  let branch = hintBranch ?? null;
  if (branch === null) {
    const sym = (await runGit(root, ["symbolic-ref", "--quiet", "--short", "HEAD"]))?.trim();
    if (sym) {
      branch = sym;
    } else {
      const head = (await runGit(root, ["rev-parse", "--verify", "--quiet", "HEAD"]))?.trim();
      branch = head ? "HEAD" : null;
    }
  }
  return { root, isGit: true, branch };
}

export async function resolveAuthorizedRoots(
  sources: WorkspaceRootSource[],
): Promise<{ roots: FileRootDescriptor[]; activeRootId: string | null }> {
  const resolved = await Promise.all(
    sources.map(async (src) => {
      const info = await resolveWorkingTreeRoot(src.cwd, src.branch);
      return { src, info };
    }),
  );

  const byPath = new Map<string, FileRootDescriptor & { primary: boolean }>();
  let activeRootId: string | null = null;

  for (const { src, info } of resolved) {
    const id = rootIdForPath(info.root);
    if (src.isPrimary) activeRootId = id;
    const existing = byPath.get(info.root);
    if (existing) {
      if (!existing.workspaceIds.includes(src.workspaceId)) {
        existing.workspaceIds.push(src.workspaceId);
      }
      if (src.isPrimary) existing.primary = true;
      if (!existing.branch && info.branch) {
        existing.branch = info.branch;
        const name = path.basename(info.root) || info.root;
        existing.label = `${name} · ${info.branch}`;
      }
    } else {
      const name = path.basename(info.root) || info.root;
      byPath.set(info.root, {
        id,
        path: info.root,
        label: info.branch ? `${name} · ${info.branch}` : name,
        branch: info.branch,
        isGit: info.isGit,
        workspaceIds: [src.workspaceId],
        primary: !!src.isPrimary,
      });
    }
  }

  // Deterministic ordering: primary root first, then lexicographical by path
  // so streaming agent activity never reorders Explorer roots.
  const roots = [...byPath.values()]
    .sort((a, b) => Number(b.primary) - Number(a.primary) || a.path.localeCompare(b.path))
    .map(({ primary: _primary, ...rest }) => rest);

  return { roots, activeRootId: activeRootId ?? roots[0]?.id ?? null };
}

function within(dir: string, target: string): boolean {
  const rel = path.relative(dir, target);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

// Strict component-aware containment within an authorized checkout root:
// rejects absolute paths, home expansion, traversal, and any symlink escape.
export async function resolveScopedPath(
  rootPath: string,
  relInput: string,
): Promise<string | null> {
  if (relInput.length > MAX_PATH || relInput.includes("\0")) return null;
  if (relInput === "~" || relInput.startsWith("~/") || path.isAbsolute(relInput)) return null;

  const normalized = relInput === "" || relInput === "." ? "" : path.posix.normalize(relInput);
  if (normalized === ".." || normalized.startsWith("../") || path.isAbsolute(normalized)) {
    return null;
  }

  const realRoot = await canonicalPath(rootPath);
  if (!normalized || normalized === ".") return realRoot;

  const segments = normalized.split("/").filter((s) => s && s !== ".");
  let cur = realRoot;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (seg === "..") return null;
    const next = path.join(cur, seg);
    let stat: fs.Stats;
    try {
      stat = await fs.promises.lstat(next);
    } catch {
      return null;
    }
    if (stat.isSymbolicLink()) {
      let target: string;
      try {
        target = await fs.promises.realpath(next);
      } catch {
        return null;
      }
      if (!within(realRoot, target)) return null;
      cur = target;
    } else {
      cur = next;
    }
  }

  return within(realRoot, cur) ? cur : null;
}
