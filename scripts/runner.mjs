import { spawn } from "node:child_process";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

export const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const binExt = process.platform === "win32" ? ".cmd" : "";
export const binPath = (name) => path.join(rootDir, "node_modules", ".bin", `${name}${binExt}`);

const active = new Set();
export let aborted = false;

function terminateChildren(signal) {
  aborted = true;
  for (const child of active) {
    child.kill(signal);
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

export function formatDuration(ms) {
  return `${(ms / 1000).toFixed(2)}s`;
}

export function runTask(task) {
  return new Promise((resolve) => {
    const start = performance.now();
    const child = spawn(task.cmd, task.args, {
      cwd: task.cwd ?? rootDir,
      env: task.env,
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
    let failed = false;
    child.on("error", (err) => {
      failed = true;
      output += `${err.message}\n`;
    });
    child.on("close", (code, signal) => {
      active.delete(child);
      const ok = !failed && code === 0 && !signal;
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
