import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { spawn } from "child_process";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Assets } from "../../src/server/http/assets";

const script = path.resolve(__dirname, "../../../scripts/build-web.mjs");
let root: string;
let web: string;
let assets: Assets;
let publish: (root: string, preview: boolean, build: (stage: string) => void) => string;
beforeEach(async () => {
  ({ publish } = (await import(script)) as { publish: typeof publish });
  root = fs.mkdtempSync(path.join(os.tmpdir(), "publish-"));
  web = path.join(root, "dist/webview");
  assets = new Assets(web);
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function entry(stage: string, text: string) {
  fs.writeFileSync(
    path.join(stage, "index.html"),
    '<head><script src="./bundle.js"></script></head>',
  );
  fs.writeFileSync(path.join(stage, "bundle.js"), text);
}
function build(text: string) {
  return publish(root, false, (stage) => entry(stage, text));
}

it("observes flat changes, atomic releases, validation failures and a damaged pointer", () => {
  expect(assets.buildId()).toBe("");
  fs.mkdirSync(web, { recursive: true });
  const file = path.join(web, "index.html");
  fs.writeFileSync(file, "a");
  const flat = assets.buildId();
  fs.writeFileSync(file, "b");
  expect(assets.buildId()).not.toBe(flat);
  const a = build("a");
  expect(build("a")).toBe(a);
  expect(assets.buildId()).toBe(a);
  expect(fs.readFileSync(path.join(web, ".releases", a, "index.html"), "utf8")).toContain(
    `name="agent-team-build" content="${a}"`,
  );
  const pointer = path.join(web, ".current.json");
  const before = fs.readFileSync(pointer, "utf8");
  for (const failure of ["missing", "replay", "throw"]) {
    expect(() =>
      publish(root, false, (stage) => {
        entry(stage, "bad");
        if (failure === "throw") throw new Error("vite");
        if (failure === "missing") fs.unlinkSync(path.join(stage, "bundle.js"));
        else fs.writeFileSync(path.join(stage, "replay.jsonl"), "private");
      }),
    ).toThrow();
    expect(fs.readFileSync(pointer, "utf8")).toBe(before);
  }
  const b = build("b");
  expect(b).not.toBe(a);
  expect(assets.buildId()).toBe(b);
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  fs.writeFileSync(pointer, "{");
  expect(assets.buildId()).toBe(b);
  expect(log).toHaveBeenCalled();
});

it("keeps two prior releases plus thirty minutes from retirement and separates previews", () => {
  const now = vi.spyOn(Date, "now").mockReturnValue(1);
  const a = build("a");
  now.mockReturnValue(10_000_000);
  const keep = ["b", "c", "d"].map(build);
  const list = () => fs.readdirSync(path.join(web, ".releases")).sort();
  expect(list()).toEqual([a, ...keep].sort());
  now.mockReturnValue(12_000_000);
  const e = build("e");
  expect(list()).toEqual([...keep.slice(1), e].sort());
  publish(root, true, (stage) => entry(stage, "preview"));
  expect(assets.buildId()).toBe(e);
});

it("serializes the build itself and recovers the lock after a crash", async () => {
  const run = (name: string, delay: number) => {
    const child = spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
      import {publish} from ${JSON.stringify(script)};
      import fs from "node:fs";
      publish(process.cwd(),false,stage=>{
        console.log("locked");
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,${delay});
        fs.writeFileSync(stage+"/index.html",'<head><script src="bundle.js"></script></head>');
        fs.writeFileSync(stage+"/bundle.js","${name}");
      });`,
      ],
      { cwd: root },
    );
    return {
      child,
      locked: new Promise((resolve) => child.stdout.once("data", resolve)),
      done: new Promise((resolve) => child.once("exit", resolve)),
    };
  };
  const crash = run("crash", 10000);
  await crash.locked;
  crash.child.kill("SIGKILL");
  await crash.done;
  const first = run("slow", 300);
  await first.locked;
  const second = run("fast", 0);
  expect(await Promise.all([first.done, second.done])).toEqual([0, 0]);
  expect(fs.readFileSync(path.join(web, ".releases", assets.buildId(), "bundle.js"), "utf8")).toBe(
    "fast",
  );
});

it("honors an embedded build when the release is served as a flat web directory", () => {
  const id = build("a");
  expect(new Assets(path.join(web, ".releases", id)).buildId()).toBe(id);
});

it("replaces incomplete unreferenced releases left by interrupted pruning", () => {
  const id = build("a");
  const dir = path.join(web, ".releases", id);
  const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 1);
  ["b", "c", "d"].forEach(build);
  now.mockReturnValue(Date.now() + 2_000_000);
  build("e");
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "index.html"), "partial");
  expect(build("a")).toBe(id);
  expect(fs.readFileSync(path.join(dir, "bundle.js"), "utf8")).toBe("a");
});

it("does not propagate an invalid history into a new pointer", () => {
  build("a");
  const pointer = path.join(web, ".current.json");
  fs.writeFileSync(pointer, '{"previous":[]}');
  expect(() => build("b")).toThrow();
  expect(fs.readFileSync(pointer, "utf8")).toBe('{"previous":[]}');
});

it("retains hashed assets during the initial flat migration", () => {
  fs.mkdirSync(path.join(web, "assets"), { recursive: true });
  fs.writeFileSync(path.join(web, "assets/old.js"), "old");
  fs.writeFileSync(path.join(web, "index.html"), "old");
  const id = assets.buildId();
  build("a");
  const dir = path.join(web, ".releases", id);
  expect(assets.release()?.directories).toContain(dir);
  expect(fs.readFileSync(path.join(dir, "assets/old.js"), "utf8")).toBe("old");
});
