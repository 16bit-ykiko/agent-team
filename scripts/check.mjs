import * as os from "node:os";
import { aborted, binPath, formatDuration, runTask } from "./runner.mjs";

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
