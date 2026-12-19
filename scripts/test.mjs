import { spawn } from "node:child_process";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const binExt = process.platform === "win32" ? ".cmd" : "";
const vitestBin = path.join(rootDir, "node_modules", ".bin", `vitest${binExt}`);

const extraArgs = process.argv.slice(2);
const hasMaxWorkers = extraArgs.some(
  (arg) => arg === "--maxWorkers" || arg.startsWith("--maxWorkers="),
);

const cpus = os.availableParallelism();
const memGiB = os.totalmem() / 1024 ** 3;
// Split available cores evenly across the two Vitest suites with a memory cap
// so concurrent jsdom/node workers do not thrash CPU or RAM.
const workerBudget = Math.max(2, cpus - (cpus >= 6 ? 2 : 0));
const memCap = Math.max(1, Math.floor(memGiB / 2));
const serviceWorkers = Math.max(1, Math.min(8, memCap, Math.floor(workerBudget / 2)));
const webviewWorkers = Math.max(1, Math.min(8, memCap, Math.ceil(workerBudget / 2)));

const suites = [
  { name: "service", cwd: path.join(rootDir, "service"), workers: serviceWorkers },
  { name: "webview", cwd: path.join(rootDir, "webview"), workers: webviewWorkers },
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

function runSuite(suite) {
  return new Promise((resolve) => {
    const start = performance.now();
    const args = ["run"];
    if (!hasMaxWorkers) args.push("--maxWorkers", String(suite.workers));
    args.push(...extraArgs);

    const env = { ...process.env };
    if (env.FORCE_COLOR === undefined && process.stdout.isTTY) env.FORCE_COLOR = "1";

    const child = spawn(vitestBin, args, {
      cwd: suite.cwd,
      stdio: ["ignore", "pipe", "pipe"],
      shell: process.platform === "win32",
      env,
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
        name: suite.name,
        ok: false,
        code: 1,
        durationMs: performance.now() - start,
        output: `${output}${err.message}\n`,
      });
    });
    child.on("close", (code, signal) => {
      active.delete(child);
      resolve({
        name: suite.name,
        ok: code === 0 && !signal,
        code: code ?? 1,
        signal,
        durationMs: performance.now() - start,
        output,
      });
    });
  });
}

const totalStart = performance.now();
const results = await Promise.all(
  suites.map(async (suite) => {
    const res = await runSuite(suite);
    const status = res.ok ? "ok" : "FAIL";
    const header = `\n=== [test] ${res.name} ${status} (${formatDuration(res.durationMs)}) ===\n`;
    const stream = res.ok ? process.stdout : process.stderr;
    stream.write(header);
    if (res.output) stream.write(res.output);
    return res;
  }),
);

const totalMs = performance.now() - totalStart;
const failed = results.filter((r) => !r.ok);
const breakdown = results
  .map((r) => `${r.name} ${r.ok ? "ok" : "FAIL"} (${formatDuration(r.durationMs)})`)
  .join(", ");

if (aborted) {
  process.exitCode ||= 1;
} else if (failed.length > 0) {
  console.error(`\n[test] FAILED in ${formatDuration(totalMs)}: ${breakdown}`);
  process.exitCode = 1;
} else {
  console.log(`\n[test] passed in ${formatDuration(totalMs)}: ${breakdown}`);
}
