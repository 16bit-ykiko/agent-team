import { spawn } from "node:child_process";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const binExt = process.platform === "win32" ? ".cmd" : "";
const binPath = (name) => path.join(rootDir, "node_modules", ".bin", `${name}${binExt}`);

const cpus = os.availableParallelism();
const memGiB = os.totalmem() / 1024 ** 3;
// Keep ESLint uncached in the authoritative check so cross-file type edits are
// never missed; cap worker threads so projectService memory stays bounded.
const eslintWorkers = cpus >= 12 && memGiB >= 16 ? 3 : cpus >= 8 && memGiB >= 12 ? 2 : 1;
const maxParallel = Math.max(2, Math.min(5, Math.min(cpus, Math.floor(memGiB / 2))));

const eslintArgs = eslintWorkers > 1 ? [".", "--concurrency", String(eslintWorkers)] : ["."];

const tasks = [
  { name: "eslint", cmd: binPath("eslint"), args: eslintArgs },
  { name: "tsc:webview", cmd: binPath("tsc"), args: ["-p", "webview/tsconfig.json"] },
  { name: "tsc:service", cmd: binPath("tsc"), args: ["-p", "service/tsconfig.json"] },
  { name: "tsc:root", cmd: binPath("tsc"), args: ["-p", "tsconfig.json"] },
  {
    name: "prettier",
    cmd: binPath("prettier"),
    args: [
      "--check",
      ".",
      "--cache",
      "--cache-location",
      "node_modules/.cache/prettier/.prettiercache",
      "--cache-strategy",
      "content",
    ],
  },
];

const active = new Set();
let aborted = false;

function terminateChildren(signal) {
  aborted = true;
  for (const child of active) {
    if (!child.killed) child.kill(signal);
  }
}

process.on("SIGINT", () => {
  terminateChildren("SIGINT");
  process.exitCode = 130;
});
process.on("SIGTERM", () => {
  terminateChildren("SIGTERM");
  process.exitCode = 143;
});

function formatDuration(ms) {
  return `${(ms / 1000).toFixed(2)}s`;
}

function runTask(task) {
  return new Promise((resolve) => {
    const start = performance.now();
    const child = spawn(task.cmd, task.args, {
      cwd: rootDir,
      stdio: ["ignore", "pipe", "pipe"],
      shell: process.platform === "win32",
    });
    active.add(child);
    let output = "";
    child.stdout.on("data", (chunk) => {
      output += chunk.toString();
    });
    child.stderr.on("data", (chunk) => {
      output += chunk.toString();
    });
    child.on("error", (err) => {
      active.delete(child);
      resolve({
        name: task.name,
        ok: false,
        code: 1,
        durationMs: performance.now() - start,
        output: `${output}${err.message}\n`,
      });
    });
    child.on("close", (code, signal) => {
      active.delete(child);
      const ok = code === 0 && !signal;
      resolve({
        name: task.name,
        ok,
        code: code ?? 1,
        signal,
        durationMs: performance.now() - start,
        output,
      });
    });
  });
}

const totalStart = performance.now();
const queue = [...tasks];
const results = [];

async function worker() {
  while (queue.length > 0 && !aborted) {
    const task = queue.shift();
    if (!task) break;
    const res = await runTask(task);
    results.push(res);
    const status = res.ok ? "ok" : "FAIL";
    const line = `[check] ${res.name.padEnd(11)} ${status.padEnd(4)} (${formatDuration(res.durationMs)})`;
    if (res.ok) {
      console.log(line);
    } else {
      console.error(line);
      if (res.output.trim()) process.stderr.write(res.output);
    }
  }
}

await Promise.all(Array.from({ length: Math.min(maxParallel, tasks.length) }, () => worker()));

const failed = results.filter((r) => !r.ok);
const totalMs = performance.now() - totalStart;
if (aborted) {
  process.exitCode ||= 1;
} else if (failed.length > 0) {
  console.error(
    `[check] ${failed.length}/${results.length} failed in ${formatDuration(totalMs)}: ${failed.map((f) => f.name).join(", ")}`,
  );
  process.exitCode = 1;
} else {
  console.log(`[check] all ${results.length} checks passed in ${formatDuration(totalMs)}`);
}
