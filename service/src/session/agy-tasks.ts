import { spawn, type ChildProcess } from "child_process";
import * as fs from "fs";
import { z } from "zod";
import type { PanelTool } from "../project/tools";

// Commands the panel runs for an agy agent, through its `run` tool. agy's
// own background commands follow rules that changed with nearly every
// release (since 1.5.15 they hold the prompt open, and a load cancels it):
// a long command runs here instead, as `bash -c` leading a process group of
// its own, all its output in a log agy can read, and its end reaches agy as
// a new prompt (agy.ts).

export const WAIT_DEFAULT_S = 30;
export const WAIT_MAX_S = 50;
const KILL_AFTER_MS = 3_000;

export interface TaskEnd {
  exitCode: number | null;
  signal: string | null;
  // Its output's last lines (all of it is in `log`).
  output: string;
  log: string;
  durationMs: number;
  stopped: boolean;
}

export class ShellTask {
  readonly startedAt = Date.now();
  readonly ended: Promise<TaskEnd>;
  private child: ChildProcess | null = null;
  private stopped = false;
  private done = false;
  private groupGone = false;

  constructor(
    readonly id: string,
    readonly command: string,
    cwd: string,
    readonly log: string,
  ) {
    let child: ChildProcess;
    try {
      const fd = fs.openSync(log, "w");
      try {
        child = spawn("bash", ["-c", command], {
          cwd,
          detached: true,
          stdio: ["ignore", fd, fd],
        });
      } finally {
        fs.closeSync(fd);
      }
    } catch (e) {
      this.done = true;
      this.ended = Promise.resolve(
        this.end(null, null, e instanceof Error ? e.message : String(e)),
      );
      return;
    }
    this.child = child;
    this.ended = new Promise((resolve) => {
      child.once("error", (e) => {
        this.done = true;
        resolve(this.end(null, null, e.message));
      });
      child.once("exit", (code, signal) => {
        this.done = true;
        resolve(this.end(code, signal));
      });
    });
  }

  get running(): boolean {
    return !this.done;
  }

  get isStopped(): boolean {
    return this.stopped;
  }

  // The whole group: what the command started in the background too.
  stop(): void {
    if (this.done) return;
    this.stopped = true;
    this.killGroup();
  }

  // Also once bash is gone: what it left running in its group (`now`:
  // SIGKILL at once too). A group found empty once is never signalled
  // again: its id may be another's by then.
  killGroup(now = false): void {
    if (!this.groupAlive()) return;
    const pid = this.child!.pid!;
    const kill = (signal: NodeJS.Signals) => {
      try {
        if (this.groupAlive()) process.kill(-pid, signal);
      } catch {
        // gone
      }
    };
    kill("SIGTERM");
    // The group outlives bash when a child of it ignores SIGTERM.
    if (now) kill("SIGKILL");
    else setTimeout(() => kill("SIGKILL"), KILL_AFTER_MS).unref();
  }

  groupAlive(): boolean {
    const pid = this.child?.pid;
    if (!pid || this.groupGone) return false;
    if (!this.done) return true;
    try {
      process.kill(-pid, 0);
      return true;
    } catch {
      this.groupGone = true;
      return false;
    }
  }

  private end(exitCode: number | null, signal: string | null, error?: string): TaskEnd {
    return {
      exitCode,
      signal,
      output: error ?? logTail(this.log),
      log: this.log,
      durationMs: Date.now() - this.startedAt,
      stopped: this.stopped,
    };
  }
}

export function logStat(file: string): { size: number; mtimeMs: number } | null {
  try {
    const st = fs.statSync(file);
    return { size: st.size, mtimeMs: st.mtimeMs };
  } catch {
    return null;
  }
}

// A log's last lines, at most `lines` of them and `bytes` long.
export function logTail(file: string, lines = 40, bytes = 8_192): string {
  let text = "";
  let cut = false;
  try {
    const size = fs.statSync(file).size;
    const fd = fs.openSync(file, "r");
    try {
      const len = Math.min(size, bytes);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len);
      text = buf.toString("utf8");
      cut = len < size;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return "";
  }
  // A line as a terminal shows it: what follows its last carriage return
  // (a progress meter's updates). The window's first line is cut, unless
  // it is the only one.
  let out = text
    .replace(/\r\n/g, "\n")
    .trimEnd()
    .split("\n")
    .map((l) => l.slice(l.lastIndexOf("\r") + 1));
  if (cut && out.length > 1) out = out.slice(1);
  return out.slice(-lines).join("\n");
}

export function exitText(end: TaskEnd): string {
  if (end.stopped) return "was stopped";
  if (end.exitCode !== null) return `exited with code ${end.exitCode}`;
  if (end.signal) return `was killed by ${end.signal}`;
  return "could not start";
}

const seconds = (ms: number) => `${Math.round(ms / 1000)} s`;

// What `run` answers for a command that finished within its wait.
export function finishedText(end: TaskEnd): string {
  const out = end.output || "(no output)";
  return `The command ${exitText(end)} after ${seconds(end.durationMs)}.\n\nOutput (its last lines; all of it in ${end.log}):\n${out}`;
}

// What agy is told when a task it left running ended.
export function endedText(id: string, command: string, end: TaskEnd): string {
  const header = end.log
    ? `Output (its last lines; all of it in ${end.log}):`
    : "Output (its last lines):";
  return [
    `[agent-team panel] Background task ${id} (\`${command}\`) ${exitText(end)} after ${seconds(end.durationMs)}.`,
    header,
    end.output || "(no output)",
  ].join("\n");
}

export const TASK_INSTRUCTIONS = `Run a shell command with the panel's \`run\` tool, not run_command, whenever it may take more than a few seconds or is meant to keep running (builds, tests, installs, downloads, servers, watchers, waits). \`run\` waits up to \`wait_seconds\` (${WAIT_DEFAULT_S} by default, at most ${WAIT_MAX_S}; 0 leaves it in the background at once) and returns its exit code and output. Set \`daemon: true\` for processes meant to stay up indefinitely (dev servers, watchers, tunnels). One still running after \`wait_seconds\` goes on in the background as a panel task, and the panel sends you its exit code and output in a new message when it ends: never poll a task, sleep or wait for it, or set a timer for it, and end your turn when nothing else is left to do. For non-daemon tasks that keep running, the panel periodically wakes you to verify they are not stuck — avoid unbounded \`while ... sleep\` wait loops without failure checks or a timeout, and print progress when waiting on external state. \`task_output\` shows a task's output so far, \`task_stop\` ends it. Keep run_command for quick commands, with a WaitMsBeforeAsync they finish within.`;

// `run` gets its arguments as agy sent them: the session matches them to
// agy's call.
export interface TaskHandlers {
  run(args: Record<string, unknown>): Promise<string>;
  output(id: string): string;
  stop(id: string): string;
}

export function taskTools(h: TaskHandlers): PanelTool[] {
  return [
    {
      name: "run",
      description:
        "Run a shell command (bash -c) in the workspace folder, in the panel. Waits up to wait_seconds for it to end and returns its exit code and output; one still running then goes on in the background as a task, and the panel tells you in a new message when it ends: do not poll it.",
      shape: {
        command: z.string().describe("The command line"),
        description: z
          .string()
          .optional()
          .describe("A few words on what it does, shown on its card"),
        wait_seconds: z
          .number()
          .int()
          .min(0)
          .max(WAIT_MAX_S)
          .optional()
          .describe(`How long to wait for it to end (${WAIT_DEFAULT_S} if left out)`),
        daemon: z
          .boolean()
          .optional()
          .describe(
            "Set true for long-running support processes meant to stay up indefinitely (dev servers, watchers, tunnels) so the panel does not wake you to check on them",
          ),
      },
      handler: (a) => h.run(a),
    },
    {
      name: "task_output",
      description:
        "The output so far of a task `run` left in the background, and whether it still runs.",
      shape: { task_id: z.string() },
      handler: (a) => new Promise((r) => r(h.output(a.task_id as string))),
    },
    {
      name: "task_stop",
      description: "Stop a task `run` left in the background, with what it started.",
      shape: { task_id: z.string() },
      handler: (a) => new Promise((r) => r(h.stop(a.task_id as string))),
    },
  ];
}
