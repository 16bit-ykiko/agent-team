// QuotaMonitor with https/http stubbed (no request leaves the process) and
// HOME pointed at a scratch dir holding a fake local login.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "events";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import type { RateLimitSnapshot } from "../../src/session/codex-rpc";

type Reply = { headers: Record<string, string>; delay?: number } | "error" | "timeout";

const net = vi.hoisted(() => ({
  replies: new Map<string, Reply>(),
  requests: [] as string[],
}));

vi.mock("https", () => {
  const request = (
    _url: unknown,
    opts: { headers: Record<string, string> },
    onResponse: (res: unknown) => void,
  ) => {
    const token = opts.headers["x-api-key"];
    net.requests.push(token);
    const req = Object.assign(new EventEmitter(), {
      write: () => {},
      destroy: () => req.emit("error", new Error("destroyed")),
      end: () => {
        const reply = net.replies.get(token) ?? "error";
        const delay = typeof reply === "object" ? (reply.delay ?? 0) : 0;
        setTimeout(() => {
          if (reply === "error") req.emit("error", new Error("down"));
          else if (reply === "timeout") req.emit("timeout");
          else onResponse({ headers: reply.headers, resume: () => {} });
        }, delay);
      },
    });
    return req;
  };
  return { request, default: { request } };
});
vi.mock("http", () => {
  const request = () => {
    throw new Error("the quota probe must not go through a proxy in this test");
  };
  return { request, default: { request } };
});

// The Codex limits come from a short-lived app-server; none is started here.
const codex = vi.hoisted(() => ({ reads: 0, limits: null as RateLimitSnapshot | null }));
vi.mock("../../src/session/codex", () => ({
  readCodexRateLimits: () => {
    codex.reads++;
    return Promise.resolve(codex.limits);
  },
}));

import { QuotaMonitor, parseAgyQuota, type QuotaEntry } from "../../src/server/quota";

const flush = () => new Promise((r) => setTimeout(r, 5));
const ENV_KEYS = ["HOME", "CODEX_HOME", "https_proxy", "HTTPS_PROXY", "http_proxy", "HTTP_PROXY"];
let savedEnv: Record<string, string | undefined>;
let home: string;

beforeEach(() => {
  // Keys are restored one by one: replacing process.env itself detaches it
  // from the real environment os.homedir() reads.
  savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  // CODEX_HOME would point every monitor at a real Codex login.
  for (const k of ["CODEX_HOME", "https_proxy", "HTTPS_PROXY", "http_proxy", "HTTP_PROXY"]) {
    delete process.env[k];
  }
  home = fs.mkdtempSync(path.join(os.tmpdir(), "agent-team-quota-"));
  fs.mkdirSync(path.join(home, ".claude"));
  fs.writeFileSync(
    path.join(home, ".claude", ".credentials.json"),
    JSON.stringify({ claudeAiOauth: { accessToken: "tok-local" } }),
  );
  process.env.HOME = home;
  net.replies.clear();
  net.requests.length = 0;
});
afterEach(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(home, { recursive: true, force: true });
});

const window = (u: string, reset: string) => ({
  utilization: parseFloat(u),
  resetsAt: Number(reset),
});

describe("QuotaMonitor", () => {
  it("reads both windows per credential, skips failures and sorts by label", async () => {
    net.replies.set("tok-local", {
      headers: {
        "anthropic-ratelimit-unified-5h-utilization": "0.25",
        "anthropic-ratelimit-unified-5h-reset": "1700000000",
        "anthropic-ratelimit-unified-7d-utilization": "0.5",
        "anthropic-ratelimit-unified-7d-reset": "1700500000",
      },
    });
    net.replies.set("tok-b", {
      headers: {
        "anthropic-ratelimit-unified-5h-utilization": "1",
        "anthropic-ratelimit-unified-5h-reset": "1700000001",
      },
    });
    net.replies.set("tok-c", "error");
    const q = new QuotaMonitor(() => ({
      zeta: { oauth_token: "tok-b" },
      alpha: { oauth_token: "tok-c" },
      empty: { oauth_token: "" },
    }));
    q.refreshIfStale();
    await flush();
    expect(net.requests.sort()).toEqual(["tok-b", "tok-c", "tok-local"]);
    expect(q.entries.map((e) => e.label)).toEqual(["local", "zeta"]);
    expect(q.entries[0]).toMatchObject({
      fiveHour: window("0.25", "1700000000"),
      sevenDay: window("0.5", "1700500000"),
    });
    expect(q.entries[1]).toMatchObject({ fiveHour: window("1", "1700000001"), sevenDay: null });
  });

  it("counts a timed-out probe once, publishing only when every probe is back", async () => {
    net.replies.set("tok-local", "timeout");
    net.replies.set("tok-a", {
      headers: {
        "anthropic-ratelimit-unified-5h-utilization": "0.1",
        "anthropic-ratelimit-unified-5h-reset": "1",
      },
      delay: 20,
    });
    const q = new QuotaMonitor(() => ({ a: { oauth_token: "tok-a" } }));
    q.refreshIfStale();
    await flush();
    expect(q.entries).toEqual([]);
    await new Promise((r) => setTimeout(r, 40));
    // timeout + the error from destroy() must not count as two finished
    // probes, or the list is published early and the late one never lands.
    expect(q.entries.map((e) => e.label)).toEqual(["a"]);
  });

  it("probes at most every five minutes unless invalidated", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(10_000_000);
      net.replies.set("tok-local", { headers: {} });
      const q = new QuotaMonitor(() => ({}));
      q.refreshIfStale();
      q.refreshIfStale();
      expect(net.requests).toHaveLength(1);
      vi.setSystemTime(10_000_000 + 4 * 60_000);
      q.refreshIfStale();
      expect(net.requests).toHaveLength(1);
      q.invalidate();
      q.refreshIfStale();
      expect(net.requests).toHaveLength(2);
      vi.setSystemTime(10_000_000 + 4 * 60_000 + 5 * 60_000);
      q.refreshIfStale();
      expect(net.requests).toHaveLength(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("makes no request without any credential", () => {
    fs.rmSync(path.join(home, ".claude"), { recursive: true });
    const q = new QuotaMonitor(() => ({}));
    q.refreshIfStale();
    expect(net.requests).toEqual([]);
  });

  it("lists the Codex limits after the Claude ones, read only with a Codex login", async () => {
    fs.rmSync(path.join(home, ".claude"), { recursive: true });
    const codexHome = path.join(home, ".codex");
    const q = new QuotaMonitor(() => ({}), codexHome);
    q.refreshIfStale();
    expect(codex.reads).toBe(0);
    fs.mkdirSync(codexHome);
    fs.writeFileSync(path.join(codexHome, "auth.json"), "{}");
    codex.limits = {
      limitId: "codex",
      primary: { usedPercent: 12, windowDurationMins: 10080, resetsAt: 1794204562 },
      secondary: null,
      planType: "prolite",
    };
    q.invalidate();
    q.refreshIfStale();
    await flush();
    expect(codex.reads).toBe(1);
    expect(q.entries).toEqual([
      {
        label: "Codex",
        source: "codex",
        fiveHour: null,
        sevenDay: { utilization: 0.12, resetsAt: 1794204562 },
        fetchedAt: expect.any(Number) as number,
      },
    ]);
    // A session's update counts as fresh: no read of our own.
    q.noteCodex({
      limitId: "codex",
      primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: 1700000000 },
      secondary: { usedPercent: 50, windowDurationMins: 10080, resetsAt: 1700500000 },
      planType: null,
    });
    q.invalidate();
    q.refreshIfStale();
    expect(codex.reads).toBe(1);
    expect(q.entries[0]).toMatchObject({
      fiveHour: { utilization: 1, resetsAt: 1700000000 },
      sevenDay: { utilization: 0.5, resetsAt: 1700500000 },
    });
  });

  it("reads agy's pools, Gemini first, only while agy agents exist and ten minutes apart", async () => {
    let agents = false;
    let reads = 0;
    let answer: (e: QuotaEntry[] | null) => void = () => {};
    const q = new QuotaMonitor(
      () => ({}),
      undefined,
      () => agents,
      () => {
        reads++;
        return new Promise((r) => (answer = r));
      },
    );
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      q.refreshIfStale();
      expect(reads).toBe(0);
      agents = true;
      q.refreshIfStale();
      // One at a time, however often the timer asks.
      q.invalidate();
      q.refreshIfStale();
      expect(reads).toBe(1);
      answer(parseAgyQuota(AGY_QUOTA));
      await flush();
      expect(q.entries.map((e) => [e.label, e.source])).toEqual([
        ["Gemini", "agy"],
        ["agy Claude/GPT", "agy"],
      ]);
      vi.setSystemTime(Date.now() + 9 * 60_000);
      q.refreshIfStale();
      expect(reads).toBe(1);
      vi.setSystemTime(Date.now() + 2 * 60_000);
      q.refreshIfStale();
      expect(reads).toBe(2);
      answer(null);
      await flush();
      // A failed read keeps the last one.
      expect(q.entries).toHaveLength(2);
      // A valid empty read (e.g. all pools reset to 100%) clears stale entries.
      vi.setSystemTime(Date.now() + 11 * 60_000);
      q.refreshIfStale();
      expect(reads).toBe(3);
      answer([]);
      await flush();
      expect(q.entries).toEqual([]);
      agents = false;
      q.refreshIfStale();
      expect(q.entries).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
});

// `agy -p /quota` as agy 1.5.7 prints it.
const AGY_QUOTA = [
  "Gemini Models\tWeekly Limit Remaining\t100%\t2026-11-21T04:24:36Z",
  "Gemini Models\tFive Hour Limit Remaining\t62%\t2026-11-14T09:24:36Z",
  "Claude and GPT models\tWeekly Limit Remaining\t100%\t2026-11-21T04:24:36Z",
  "Claude and GPT models\tFive Hour Limit Remaining\t100%\t2026-11-14T09:24:36Z",
  "",
].join("\n");

// `agy usage --json` as agy 1.5.22+ prints it.
const AGY_USAGE_JSON = JSON.stringify({
  status: "SUCCESS",
  command: {
    name: "usage",
    data: {
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            {
              id: "gemini-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 0.427,
              reset_time: "2026-12-13T02:54:32Z",
            },
            {
              id: "gemini-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 0.897,
              reset_time: "2026-12-10T07:10:53Z",
            },
          ],
        },
        {
          name: "Claude and GPT models",
          buckets: [
            {
              id: "3p-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 1,
            },
            { id: "3p-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 1 },
          ],
        },
      ],
    },
  },
});

describe("parseAgyQuota", () => {
  it("parses agy usage --json fractions and skips buckets without a reset_time", () => {
    const entries = parseAgyQuota(AGY_USAGE_JSON, 9);
    expect(entries).toHaveLength(1);
    expect(entries[0].label).toBe("Gemini");
    expect(entries[0].source).toBe("agy");
    expect(entries[0].fetchedAt).toBe(9);
    expect(entries[0].fiveHour?.utilization).toBeCloseTo(0.103, 6);
    expect(entries[0].fiveHour?.resetsAt).toBe(Date.parse("2026-12-10T07:10:53Z") / 1000);
    expect(entries[0].sevenDay?.utilization).toBeCloseTo(0.573, 6);
    expect(entries[0].sevenDay?.resetsAt).toBe(Date.parse("2026-12-13T02:54:32Z") / 1000);
  });

  it("turns agy's remaining percentages into used fractions with their resets", () => {
    const [gemini, other] = parseAgyQuota(AGY_QUOTA, 5);
    expect(gemini).toEqual({
      label: "Gemini",
      source: "agy",
      fiveHour: { utilization: 0.38, resetsAt: Date.parse("2026-11-14T09:24:36Z") / 1000 },
      sevenDay: { utilization: 0, resetsAt: Date.parse("2026-11-21T04:24:36Z") / 1000 },
      fetchedAt: 5,
    });
    expect(other.label).toBe("agy Claude/GPT");
  });

  it("skips what it does not know: other lines, other pools, other windows", () => {
    expect(parseAgyQuota("Error: not logged in\n")).toEqual([]);
    expect(parseAgyQuota("{not json")).toEqual([]);
    expect(parseAgyQuota("{}")).toEqual([]);
    expect(parseAgyQuota("Other pool\tWeekly Limit Remaining\t5%\t2026-11-21T04:24:36Z")).toEqual(
      [],
    );
    expect(parseAgyQuota("Gemini Models\tDaily Limit Remaining\t5%\t2026-11-21T04:24:36Z")).toEqual(
      [],
    );
    expect(
      parseAgyQuota(
        JSON.stringify({
          command: {
            data: {
              groups: [
                null,
                {
                  name: "Gemini Models",
                  buckets: [
                    null,
                    { window: "5h", remaining_fraction: 0.5, reset_time: 12345 },
                    {
                      window: "weekly",
                      remaining_fraction: "bad",
                      reset_time: "2026-12-13T00:00:00Z",
                    },
                  ],
                },
              ],
            },
          },
        }),
      ),
    ).toEqual([]);
  });
});
