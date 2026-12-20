import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { execFileSync } from "child_process";
import { afterEach, beforeEach, it, expect } from "vitest";
import {
  matchWorkspacesToPreviews,
  parseUiRoute,
  previewHtml,
  Previews,
} from "../../src/server/http/previews";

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

it("injects crash-only native rescue watchdog without permanent 44px layout overrides", () => {
  const html = previewHtml(
    '<html><head><link rel="manifest" href="manifest.webmanifest"><link rel="apple-touch-icon" href="icons/apple-touch-icon.png"><script type="module" src="./assets/index.js"></script></head><body><div id="root"></div></body></html>',
    '<preview "x">',
    "build123",
  );
  expect(html).toContain("../../manifest.webmanifest");
  expect(html).toContain("../../icons/apple-touch-icon.png");
  expect(html).toContain("&lt;preview &quot;x&quot;&gt;");
  expect(html).toContain('id="ui-rescue"');
  expect(html).toContain("ui:ready");
  expect(html).toContain("ui:fatal");
  expect(html).toContain('tagName==="SCRIPT"');
  expect(html).toContain('href="../../">Production</a>');
  expect(html.indexOf("ui:ready")).toBeLessThan(html.indexOf("./assets/index.js"));
  expect(html.indexOf('id="ui-rescue"')).toBeLessThan(html.indexOf('id="root"'));
  for (const forbidden of [
    "#ui-preview",
    "44px",
    ".media-lightbox",
    ".board-overlay",
    ".side-panel",
    ".agent-popover-layer",
  ]) {
    expect(html).not.toContain(forbidden);
  }
});

it("matches local live workspaces to canonical worktree roots without prefix or remote leakage", async () => {
  const realRoot = fs.realpathSync.native(root);
  const realSibling = fs.realpathSync.native(sibling);
  const nested = path.join(realSibling, "packages", "ui");
  const lookalike = realRoot + "-copy";
  fs.mkdirSync(nested, { recursive: true });
  fs.mkdirSync(lookalike, { recursive: true });
  publish(root, "b1");
  publish(sibling, "b2");
  const list = await previews.list();
  const rootTarget = list.find((t) => t.root === realRoot)!;
  const siblingTarget = list.find((t) => t.root === realSibling)!;

  // Internal root stays off the public info object.
  expect("root" in rootTarget.info).toBe(false);

  const matches = matchWorkspacesToPreviews(list, [
    { id: "ws-exact", cwd: realRoot, hostId: "local", archived: false },
    { id: "ws-nested", cwd: nested, hostId: "local", archived: false },
    { id: "ws-remote", cwd: realSibling, hostId: "remote-1", archived: false },
    { id: "ws-archived", cwd: realSibling, hostId: "local", archived: true },
    { id: "ws-lookalike", cwd: lookalike, hostId: "local", archived: false },
    { id: "ws-missing", cwd: path.join(base, "does-not-exist"), hostId: "local", archived: false },
  ]);
  expect(matches.get(rootTarget.info.id)).toEqual(["ws-exact"]);
  expect(matches.get(siblingTarget.info.id)).toEqual(["ws-nested"]);
});
