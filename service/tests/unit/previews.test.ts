import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { execFileSync } from "child_process";
import { afterEach, beforeEach, it, expect } from "vitest";
import { parseUiRoute, Previews } from "../../src/server/http/previews";

let base: string;
let root: string;
let sibling: string;
let previews: Previews;
function publish(tree: string, buildId: string) {
  const web = path.join(tree, "dist/webview-preview");
  const dir = path.join(web, ".releases", buildId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "index.html"), "<body></body>");
  fs.writeFileSync(
    path.join(web, ".current.json"),
    JSON.stringify({ buildId, publishedAt: 1, previous: [] }),
  );
  return dir;
}
beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), "ui-"));
  root = path.join(base, "repo");
  sibling = path.join(base, "other tree");
  execFileSync("git", ["init", "-q", "-b", "main", root]);
  const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args]);
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.com",
    "commit",
    "-qm",
    "init",
    "--allow-empty",
  );
  git("worktree", "add", "-q", "-b", "feature/test", sibling);
  previews = new Previews(root);
});
afterEach(() => fs.rmSync(base, { recursive: true, force: true }));

it("discovers published registered worktrees only and rechecks releases inside the Git TTL", async () => {
  publish(path.join(base, "outside"), "ignored");
  expect(await previews.list()).toEqual([]);
  publish(sibling, "first");
  const [a, b] = await Promise.all([previews.list(), previews.list()]);
  expect(a[0].assets).toBe(b[0].assets);
  expect(a[0].info.id).toMatch(/^[a-f0-9]{8}$/);
  expect(a.map((t) => t.info)).toEqual([
    {
      id: a[0].info.id,
      label: "other tree",
      branch: "feature/test",
      buildId: "first",
      publishedAt: 1,
    },
  ]);
  publish(sibling, "second");
  publish(root, "main");
  expect((await previews.list()).map((t) => t.info.buildId)).toEqual(["main", "second"]);
  fs.rmSync(sibling, { recursive: true });
  expect(await previews.list()).toHaveLength(1);
  expect(await new Previews(base).list()).toEqual([]);
});

it("rejects redirected release trees even after a valid lookup", async () => {
  const dir = publish(root, "a");
  expect(await previews.list()).toHaveLength(1);
  const outside = path.join(base, "outside");
  fs.renameSync(dir, outside);
  fs.symlinkSync(outside, dir);
  expect(await previews.list()).toEqual([]);
});

it("keeps the reserved prefix distinct from ordinary files", () => {
  expect(parseUiRoute("/preview/abcd1234")).toEqual({ id: "abcd1234", pathname: "" });
  expect(parseUiRoute("/preview/abcd1234/api/ui")).toEqual({ id: "abcd1234", pathname: "/api/ui" });
  expect(parseUiRoute("/preview.png").id).toBeNull();
});
