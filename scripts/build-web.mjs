import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const root = path.resolve(import.meta.dirname, "..");

function directory(dir) {
  fs.mkdirSync(dir, { recursive: true });
  if (fs.realpathSync(dir) !== dir) throw new Error("Unexpected symlink: " + dir);
  return dir;
}

function seal(stage) {
  const hash = createHash("sha256");
  for (const name of fs.readdirSync(stage, { recursive: true }).sort()) {
    const file = path.join(stage, name);
    const stat = fs.lstatSync(file);
    if (stat.isDirectory()) continue;
    if (!stat.isFile() || path.basename(name) === "replay.jsonl")
      throw new Error("Forbidden output: " + name);
    hash.update(JSON.stringify([name, stat.size])).update(fs.readFileSync(file));
  }
  const index = path.join(stage, "index.html");
  const html = fs.readFileSync(index, "utf8");
  if (!html.includes("</head>") || !/<script\b[^>]*\bsrc=/.test(html))
    throw new Error("Missing web entry");
  for (const [, name] of html.matchAll(/\b(?:src|href)=["']([^"']+)["']/g)) {
    const file = path.resolve(stage, name);
    if (!file.startsWith(stage + path.sep) || !fs.statSync(file).isFile())
      throw new Error("Invalid web entry: " + name);
  }
  const buildId = hash.digest("hex").slice(0, 16);
  fs.writeFileSync(
    index,
    html.replace("</head>", `<meta name="agent-team-build" content="${buildId}"></head>`),
  );
  return buildId;
}

export function publish(worktree, preview, build) {
  const dist = directory(path.join(worktree, "dist"));
  const target = directory(path.join(dist, preview ? "webview-preview" : "webview"));
  const releases = directory(path.join(target, ".releases"));
  // SQLite holds an OS lock for the entire build and releases it even on SIGKILL.
  const lock = new DatabaseSync(path.join(target, ".lock"), { timeout: 600_000 });
  try {
    lock.exec("BEGIN IMMEDIATE");
    const stage = fs.mkdtempSync(path.join(dist, ".webview-stage-"));
    const pointer = path.join(target, ".current.json");
    const temp = pointer + "." + process.pid + ".tmp";
    try {
      build(stage);
      const buildId = seal(stage);
      const destination = path.join(releases, buildId);
      const current = fs.existsSync(pointer) ? JSON.parse(fs.readFileSync(pointer, "utf8")) : null;
      const publishedAt = Date.now();
      const history = current
        ? [{ buildId: current.buildId, retiredAt: publishedAt }, ...current.previous]
        : [];
      const previous = history
        .filter((item) => item.buildId !== buildId)
        .filter((item, i) => i < 2 || item.retiredAt >= publishedAt - 30 * 60_000);
      if (!fs.existsSync(destination)) fs.renameSync(stage, destination);
      fs.writeFileSync(temp, JSON.stringify({ buildId, publishedAt, previous }), { flag: "wx" });
      fs.renameSync(temp, pointer);
      const keep = new Set([buildId, ...previous.map((item) => item.buildId)]);
      for (const name of fs.readdirSync(releases)) {
        if (!keep.has(name)) fs.rmSync(path.join(releases, name), { recursive: true, force: true });
      }
      return buildId;
    } finally {
      fs.rmSync(stage, { recursive: true, force: true });
      fs.rmSync(temp, { force: true });
    }
  } finally {
    lock.close();
  }
}

if (import.meta.main) {
  const [, , mode, input] = process.argv;
  const preview = mode === "--preview";
  if ((mode && !preview) || process.argv.length > 4)
    throw new Error("Usage: build-web.mjs [--preview [worktree]]");
  const worktree = input ? fs.realpathSync(input) : root;
  if (preview) {
    const entries = execFileSync("git", ["-C", root, "worktree", "list", "--porcelain", "-z"], {
      encoding: "utf8",
    });
    if (!entries.split("\0").includes("worktree " + worktree)) throw new Error("Unknown worktree");
  }
  const id = publish(worktree, preview, (stage) => {
    const vite = path.join(worktree, "node_modules/vite/bin/vite.js");
    execFileSync(process.execPath, [vite, "build", "--outDir", stage], {
      cwd: path.join(worktree, "webview"),
      stdio: "inherit",
    });
  });
  console.log("Published", preview ? "preview" : "production", id);
}
