import { describe, it, expect, afterEach } from "vitest";
import { execFileSync } from "child_process";
import * as fs from "fs";
import * as http from "http";
import * as net from "net";
import * as os from "os";
import * as path from "path";
import { Auth } from "../../src/server/auth";
import { HttpHandler } from "../../src/server/http";
import {
  resolveAuthorizedRoots,
  resolveScopedPath,
  resolveWorkingTreeRoot,
} from "../../src/repo/file-roots";
import { clearFileIndexCache, indexDirectory } from "../../src/repo/file-index";
import { localChanges, parsePorcelainV2, scopedFileDiff } from "../../src/repo/diff";

const dirs: string[] = [];
afterEach(() => {
  clearFileIndexCache();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function mkTmp(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
    cwd,
    stdio: "pipe",
    encoding: "utf-8",
  });
}

function createRepoWithWorktree() {
  const tmp = mkTmp("agent-team-wb-");
  const mainDir = path.join(tmp, "main");
  const wtDir = path.join(tmp, "wt-feat");
  fs.mkdirSync(path.join(mainDir, "src"), { recursive: true });
  fs.writeFileSync(path.join(mainDir, "src", "app.ts"), "export const v = 1;\n");
  fs.writeFileSync(path.join(mainDir, "README.md"), "# Main\n");
  fs.writeFileSync(path.join(mainDir, ".gitignore"), "ignored.log\n");
  git(mainDir, "init", "-q", "-b", "main");
  git(mainDir, "add", ".");
  git(mainDir, "commit", "-q", "-m", "init");
  git(mainDir, "worktree", "add", "-q", "-b", "feat/ui", wtDir);
  fs.writeFileSync(path.join(wtDir, "src", "app.ts"), "export const v = 2;\n");
  fs.writeFileSync(path.join(mainDir, "ignored.log"), "secret\n");
  return { tmp, mainDir, wtDir };
}

describe("file-roots", () => {
  it("resolves distinct working-tree roots for main checkout and git worktree", async () => {
    const { mainDir, wtDir } = createRepoWithWorktree();
    const mainInfo = await resolveWorkingTreeRoot(path.join(mainDir, "src"));
    const wtInfo = await resolveWorkingTreeRoot(path.join(wtDir, "src"));
    expect(mainInfo).toEqual({ root: mainDir, isGit: true, branch: "main" });
    expect(wtInfo).toEqual({ root: wtDir, isGit: true, branch: "feat/ui" });

    const { roots, activeRootId } = await resolveAuthorizedRoots([
      { workspaceId: "w-main-1", cwd: mainDir, isPrimary: false },
      { workspaceId: "w-main-2", cwd: path.join(mainDir, "src"), isPrimary: false },
      { workspaceId: "w-wt", cwd: wtDir, isPrimary: true },
    ]);
    expect(roots).toHaveLength(2);
    expect(roots[0].path).toBe(wtDir);
    expect(roots[0].id).toBe(activeRootId);
    expect(roots[0].workspaceIds).toEqual(["w-wt"]);
    expect(roots[1].path).toBe(mainDir);
    expect(roots[1].workspaceIds).toEqual(["w-main-1", "w-main-2"]);
    expect(roots[0].id).not.toBe(roots[1].id);
  });

  it("falls back to workspace cwd for non-git folders and enforces strict scoped containment", async () => {
    const tmp = mkTmp("agent-team-nogit-");
    const root = path.join(tmp, "plain");
    const outside = path.join(tmp, "outside.txt");
    fs.mkdirSync(path.join(root, "sub"), { recursive: true });
    fs.writeFileSync(path.join(root, "sub", "a.txt"), "ok");
    fs.writeFileSync(outside, "nope");
    fs.symlinkSync(outside, path.join(root, "escape.txt"));
    fs.symlinkSync(path.join(tmp, "nowhere"), path.join(root, "dangling"));

    const info = await resolveWorkingTreeRoot(root);
    expect(info).toEqual({ root, isGit: false, branch: null });

    expect(await resolveScopedPath(root, "sub/a.txt")).toBe(path.join(root, "sub", "a.txt"));
    expect(await resolveScopedPath(root, ".")).toBe(root);
    expect(await resolveScopedPath(root, "../outside.txt")).toBeNull();
    expect(await resolveScopedPath(root, outside)).toBeNull();
    expect(await resolveScopedPath(root, "~/etc")).toBeNull();
    expect(await resolveScopedPath(root, "escape.txt")).toBeNull();
    expect(await resolveScopedPath(root, "dangling")).toBeNull();

    // Preserves leading/trailing spaces in real filenames.
    fs.writeFileSync(path.join(root, " spaced.txt "), "s");
    expect(await resolveScopedPath(root, " spaced.txt ")).toBe(path.join(root, " spaced.txt "));
    expect(await resolveScopedPath(root, " sub/a.txt ")).toBeNull();
  });
});

describe("file-index", () => {
  it("indexes git repos excluding ignored files, caches, refreshes, and enforces caps", async () => {
    const { mainDir } = createRepoWithWorktree();
    fs.writeFileSync(path.join(mainDir, "extra.ts"), "export {};\n");
    const first = await indexDirectory(mainDir);
    expect(first.truncated).toBe(false);
    expect(first.files).toContain("src/app.ts");
    expect(first.files).toContain("extra.ts");
    expect(first.files).not.toContain("ignored.log");

    const cached = await indexDirectory(mainDir);
    expect(cached.generation).toBe(first.generation);

    const refreshed = await indexDirectory(mainDir, { force: true });
    expect(refreshed.generation).toBeGreaterThan(first.generation);

    const capped = await indexDirectory(mainDir, { maxPaths: 2 });
    expect(capped.files).toHaveLength(2);
    expect(capped.truncated).toBe(true);
  });

  it("walks non-git folders safely without following symlinks or descending into nested git repos", async () => {
    const tmp = mkTmp("agent-team-walk-");
    const root = path.join(tmp, "folder");
    const nested = path.join(root, "nested-repo");
    const outside = path.join(tmp, "secret-dir");
    fs.mkdirSync(path.join(root, "a"), { recursive: true });
    fs.mkdirSync(nested, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(root, "a", "one.ts"), "1");
    fs.writeFileSync(path.join(outside, "leak.ts"), "leak");
    fs.symlinkSync(outside, path.join(root, "link-out"));
    git(nested, "init", "-q", "-b", "main");
    fs.writeFileSync(path.join(nested, "inner.ts"), "2");

    const res = await indexDirectory(root);
    expect(res.truncated).toBe(false);
    expect(res.files).toEqual(["a/one.ts"]);
  });
});

describe("localChanges and scopedFileDiff", () => {
  it("separates staged, unstaged, partially staged, renamed, deleted, and untracked files", async () => {
    const { mainDir } = createRepoWithWorktree();
    fs.writeFileSync(path.join(mainDir, "rename-me.txt"), "alpha\nbeta\ngamma\ndelta\n");
    fs.writeFileSync(path.join(mainDir, "del.txt"), "bye\n");
    git(mainDir, "add", ".");
    git(mainDir, "commit", "-q", "-m", "more");

    // Partially staged file: stage line 1 change, then modify again in worktree.
    fs.writeFileSync(path.join(mainDir, "src", "app.ts"), "export const v = 10;\n");
    git(mainDir, "add", "src/app.ts");
    fs.writeFileSync(
      path.join(mainDir, "src", "app.ts"),
      "export const v = 10;\nexport const w = 20;\n",
    );

    // Staged rename.
    git(mainDir, "mv", "rename-me.txt", "renamed.txt");

    // Unstaged delete.
    fs.rmSync(path.join(mainDir, "del.txt"));

    // Untracked file.
    fs.writeFileSync(path.join(mainDir, "new file.ts"), "const n = 1;\nconst m = 2;\n");

    const local = await localChanges(mainDir);
    expect(local.mode).toBe("local");
    expect(local.branch).toBe("main");
    expect(local.staged).toEqual([
      { path: "renamed.txt", oldPath: "rename-me.txt", status: "renamed", added: 0, removed: 0 },
      { path: "src/app.ts", status: "modified", added: 1, removed: 1 },
    ]);
    expect(local.unstaged).toEqual([
      { path: "del.txt", status: "deleted", added: 0, removed: 1 },
      { path: "src/app.ts", status: "modified", added: 1, removed: 0 },
    ]);
    expect(local.untracked).toEqual([
      { path: "new file.ts", status: "untracked", added: 2, removed: 0 },
    ]);

    const stagedDiff = await scopedFileDiff(mainDir, { path: "src/app.ts" }, "staged");
    expect(stagedDiff.diff).toContain("-export const v = 1;");
    expect(stagedDiff.diff).toContain("+export const v = 10;");
    expect(stagedDiff.diff).not.toContain("export const w = 20;");

    const unstagedDiff = await scopedFileDiff(mainDir, { path: "src/app.ts" }, "unstaged");
    expect(unstagedDiff.diff).toContain("+export const w = 20;");
    expect(unstagedDiff.diff).not.toContain("-export const v = 1;");

    const untrackedDiff = await scopedFileDiff(mainDir, { path: "new file.ts" }, "untracked");
    expect(untrackedDiff.diff).toContain("+const n = 1;");
    expect(untrackedDiff.diff).toContain("+const m = 2;");
  });

  it("handles unborn HEAD repos and parses porcelain v2 filenames with spaces", async () => {
    const tmp = mkTmp("agent-team-unborn-");
    git(tmp, "init", "-q", "-b", "main");
    fs.writeFileSync(path.join(tmp, "hello world.txt"), "hi\n");
    git(tmp, "add", "hello world.txt");

    const local = await localChanges(tmp);
    expect(local.staged).toEqual([
      { path: "hello world.txt", status: "added", added: 1, removed: 0 },
    ]);
    const diff = await scopedFileDiff(tmp, { path: "hello world.txt" }, "staged");
    expect(diff.diff).toContain("+hi");

    const parsed = parsePorcelainV2(
      "2 RM N... 100644 100644 100644 aaa bbb R100 dir/new name.ts\0dir/old name.ts\0",
    );
    expect(parsed.staged).toEqual([
      {
        path: "dir/new name.ts",
        oldPath: "dir/old name.ts",
        status: "renamed",
        added: 0,
        removed: 0,
      },
    ]);
    expect(parsed.unstaged).toEqual([
      { path: "dir/new name.ts", status: "modified", added: 0, removed: 0 },
    ]);

    // Untracked symlink reports 1 line (git blob representation), not its target's lines.
    fs.writeFileSync(path.join(tmp, "target.txt"), "l1\nl2\nl3\n");
    fs.symlinkSync("target.txt", path.join(tmp, "sym.txt"));
    const withSym = await localChanges(tmp);
    expect(withSym.untracked.find((f) => f.path === "sym.txt")?.added).toBe(1);
  });

  it("returns combined @@@ hunks for unmerged merge-conflict files", async () => {
    const tmp = mkTmp("agent-team-conflict-");
    git(tmp, "init", "-q", "-b", "main");
    fs.writeFileSync(path.join(tmp, "f.txt"), "base\n");
    git(tmp, "add", "f.txt");
    git(tmp, "commit", "-q", "-m", "base");
    git(tmp, "checkout", "-q", "-b", "side");
    fs.writeFileSync(path.join(tmp, "f.txt"), "side\n");
    git(tmp, "commit", "-q", "-am", "side");
    git(tmp, "checkout", "-q", "main");
    fs.writeFileSync(path.join(tmp, "f.txt"), "main\n");
    git(tmp, "commit", "-q", "-am", "main");
    try {
      git(tmp, "merge", "side");
    } catch {
      // Expected merge conflict.
    }
    const local = await localChanges(tmp);
    expect(local.unstaged.map((f) => f.path)).toContain("f.txt");
    const diff = await scopedFileDiff(tmp, { path: "f.txt" }, "unstaged");
    expect(diff.diff).toContain("@@@");
    expect(diff.diff).toContain("<<<<<<<");
  });
});

describe("workbench HTTP endpoints", () => {
  it("serves /api/files/roots, /api/files/list, scoped /api/file, local /api/diff, and keeps external reads working", async () => {
    const { tmp, mainDir, wtDir } = createRepoWithWorktree();
    const externalFile = path.join(tmp, "external-report.md");
    fs.writeFileSync(externalFile, "# External Report\n");
    fs.writeFileSync(path.join(wtDir, "untracked.txt"), "hello\n");

    const handler = new HttpHandler(
      new Auth(() => null),
      tmp,
      tmp,
      tmp,
      (id) => (id === "w-main" ? mainDir : id === "w-wt" ? wtDir : undefined),
      () => undefined,
      () => undefined,
      undefined,
      () => undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      (id) =>
        id === "w-main" || id === "w-wt"
          ? [
              { workspaceId: "w-main", cwd: mainDir, isPrimary: id === "w-main" },
              { workspaceId: "w-wt", cwd: wtDir, isPrimary: id === "w-wt" },
            ]
          : [],
    );

    const server = http.createServer((req, res) => handler.handle(req, res));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as net.AddressInfo).port;
    const getJson = async (urlPath: string) => {
      const r = await fetch(`http://127.0.0.1:${port}${urlPath}`);
      return { status: r.status, body: (await r.json()) as Record<string, unknown> };
    };

    try {
      const rootsRes = await getJson("/api/files/roots?ws=w-wt");
      expect(rootsRes.status).toBe(200);
      const roots = rootsRes.body.roots as Array<{ id: string; path: string }>;
      expect(roots).toHaveLength(2);
      const wtRootId = rootsRes.body.activeRootId as string;
      expect(roots.find((r) => r.id === wtRootId)?.path).toBe(wtDir);

      // Unknown workspace returns 404.
      expect((await getJson("/api/files/roots?ws=unknown")).status).toBe(404);

      // Quick Open list scoped to worktree root.
      const listRes = await getJson(`/api/files/list?ws=w-wt&root=${encodeURIComponent(wtRootId)}`);
      expect(listRes.status).toBe(200);
      expect(listRes.body.files).toContain("src/app.ts");
      expect(listRes.body.files).toContain("untracked.txt");

      // Scoped read works inside checkout and blocks traversal.
      const scopedOk = await getJson(
        `/api/file?ws=w-wt&root=${encodeURIComponent(wtRootId)}&path=src/app.ts`,
      );
      expect(scopedOk.status).toBe(200);
      expect(scopedOk.body.content).toBe("export const v = 2;\n");

      const scopedEscape = await getJson(
        `/api/file?ws=w-wt&root=${encodeURIComponent(wtRootId)}&path=../external-report.md`,
      );
      expect(scopedEscape.status).toBe(403);

      // Legacy unscoped external file read still works for agent reports.
      const extRes = await getJson(`/api/file?ws=w-wt&path=${encodeURIComponent(externalFile)}`);
      expect(extRes.status).toBe(200);
      expect(extRes.body.content).toBe("# External Report\n");

      // Local diff and scoped file diff.
      const localDiff = await getJson(
        `/api/diff?ws=w-wt&root=${encodeURIComponent(wtRootId)}&mode=local`,
      );
      expect(localDiff.status).toBe(200);
      expect(localDiff.body.mode).toBe("local");
      expect(localDiff.body.untracked).toEqual([
        { path: "untracked.txt", status: "untracked", added: 1, removed: 0 },
      ]);

      const fileDiffRes = await getJson(
        `/api/diff/file?ws=w-wt&root=${encodeURIComponent(wtRootId)}&scope=untracked&path=untracked.txt`,
      );
      expect(fileDiffRes.status).toBe(200);
      expect(fileDiffRes.body.diff).toContain("+hello");
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});
