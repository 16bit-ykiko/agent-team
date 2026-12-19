import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

let root: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-team-runner-"));
  for (const dir of ["scripts", "service", "webview", "node_modules/.bin"]) {
    fs.mkdirSync(path.join(root, dir), { recursive: true });
  }
  for (const script of ["check.mjs", "test.mjs", "runner.mjs"]) {
    const file = path.resolve(__dirname, "../../../scripts", script);
    fs.copyFileSync(file, path.join(root, "scripts", script));
  }
  for (const name of ["vitest", "eslint", "prettier", "tsc"]) {
    fs.writeFileSync(
      path.join(root, "node_modules/.bin", name),
      `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
console.log(path.basename(process.cwd()), ...process.argv.slice(2));
if (process.env.WAIT_FOR_SIGNAL && ["eslint","vitest"].includes(path.basename(process.argv[1]))) {
  const mark = name => fs.writeFileSync(path.join(process.env.WAIT_FOR_SIGNAL,name), "");
  process.on("SIGINT", () => mark("interrupted"));
  process.on("SIGTERM", () => { mark("terminated"); process.exit(0); });
  mark("ready");
  setTimeout(() => process.exit(1), 4000);
}
`,
      { mode: 0o755 },
    );
  }
});

afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

it.each(["service", "webview"])("runs a filter only in the selected %s suite", (name) => {
  const output = execFileSync(
    process.execPath,
    ["scripts/test.mjs", "--" + name, "one.test.ts", "--maxWorkers=3"],
    { cwd: root, encoding: "utf8" },
  );
  expect(output).toContain(name + " run one.test.ts --maxWorkers=3");
  expect(output).not.toContain(name === "service" ? "webview" : "service");
});

it.each(["check", "test"])("forwards SIGTERM to a %s child that ignored SIGINT", async (name) => {
  const proc = spawn(
    process.execPath,
    ["scripts/" + name + ".mjs", ...(name === "test" ? ["--service"] : [])],
    { cwd: root, env: { ...process.env, WAIT_FOR_SIGNAL: root } },
  );
  const closed = once(proc, "close");
  const waitFor = (file: string) =>
    vi.waitFor(() => expect(fs.existsSync(path.join(root, file))).toBe(true), {
      timeout: 2000,
      interval: 10,
    });
  try {
    await waitFor("ready");
    proc.kill("SIGINT");
    await waitFor("interrupted");
    proc.kill("SIGTERM");
    await waitFor("terminated");
    expect(await closed).toEqual([143, null]);
  } finally {
    if (proc.exitCode === null && !proc.signalCode) proc.kill("SIGTERM");
    await closed;
  }
});
