// @vitest-environment node
import { describe, it, expect } from "vitest";
import {
  buildStatusModel,
  formatRemainingPct,
  quotaSeverity,
  remainingFraction,
  resolveQuotaSource,
} from "../src/sidebar/statusModel";
import type { SystemStatus } from "../src/state/types";

const NOW = 1_800_000_000_000;
const BASE_SEC = Math.floor(NOW / 1000);
const GiB = 1024 ** 3;

const makeStatus = (quota: SystemStatus["quota"] = []): SystemStatus => ({
  osName: "Linux",
  osArch: "x64",
  cpuModel: "AMD",
  cpuCores: 32,
  cpuUsage: 1.2,
  memUsed: Math.round(5.8 * GiB),
  memTotal: Math.round(62.5 * GiB),
  uptime: 12 * 86400 + 4 * 3600,
  hostname: "host",
  quota,
});

describe("remaining capacity normalization", () => {
  it("clamps utilization and maps severity from unrounded remaining fraction", () => {
    expect(remainingFraction(0)).toBe(1);
    expect(remainingFraction(0.16)).toBeCloseTo(0.84);
    expect(remainingFraction(-0.5)).toBe(1);
    expect(remainingFraction(1.4)).toBe(0);
    expect(remainingFraction(Number.NaN)).toBeNull();

    expect(quotaSeverity(0.84)).toBe("healthy");
    expect(quotaSeverity(0.251)).toBe("healthy");
    expect(quotaSeverity(0.25)).toBe("warning");
    expect(quotaSeverity(0.101)).toBe("warning");
    expect(quotaSeverity(0.1)).toBe("critical");
    expect(quotaSeverity(0.004)).toBe("critical");
    expect(quotaSeverity(0)).toBe("exhausted");
    expect(quotaSeverity(null)).toBe("unknown");

    expect(formatRemainingPct(0.84)).toBe("84% left");
    expect(formatRemainingPct(0.004)).toBe("<1% left");
    expect(formatRemainingPct(0)).toBe("0% left");
    expect(formatRemainingPct(null)).toBe("—");
  });

  it("infers legacy sources when omitted", () => {
    expect(
      resolveQuotaSource({ label: "local", fiveHour: null, sevenDay: null, fetchedAt: 0 }),
    ).toBe("claude");
    expect(
      resolveQuotaSource({ label: "Codex", fiveHour: null, sevenDay: null, fetchedAt: 0 }),
    ).toBe("codex");
    expect(
      resolveQuotaSource({
        label: "Gemini",
        source: "agy",
        fiveHour: null,
        sevenDay: null,
        fetchedAt: 0,
      }),
    ).toBe("agy");
  });
});

describe("buildStatusModel", () => {
  it("selects the most constrained live window and handles ties by preferring 5h", () => {
    const model = buildStatusModel(
      makeStatus([
        {
          label: "Codex",
          source: "codex",
          fiveHour: null,
          sevenDay: { utilization: 0.16, resetsAt: BASE_SEC + 158 * 3600 + 18 * 60 },
          fetchedAt: NOW - 2 * 60_000,
        },
        {
          label: "Gemini",
          source: "agy",
          fiveHour: { utilization: 0.01, resetsAt: BASE_SEC + 4 * 3600 + 30 * 60 },
          sevenDay: { utilization: 0.05, resetsAt: BASE_SEC + 157 * 3600 + 56 * 60 },
          fetchedAt: NOW - 4 * 60_000,
        },
      ]),
      { connected: true, accounts: [], defaultAccount: null, now: NOW },
    );

    expect(model.summary).toMatchObject({
      kind: "quota",
      label: "Codex 7d",
      pctText: "84% left",
      severity: "healthy",
      secondary: "CPU 1% · Mem 9%",
    });
    expect(model.host.memDetail).toBe("5.8 / 62.5 GB");
    expect(model.host.metaLine).toBe("32 cores · Up 12d 4h");
    expect(model.groups[0].windows[0].resetDisplay).toBe("Resets in 6d 14h");
    expect(model.groups[0].windows[0].isMostConstrained).toBe(true);
    expect(model.groups[1].metaTag).toBe("agy");

    const tied = buildStatusModel(
      makeStatus([
        {
          label: "Codex",
          source: "codex",
          fiveHour: null,
          sevenDay: { utilization: 0.5, resetsAt: BASE_SEC + 3600 },
          fetchedAt: NOW - 60_000,
        },
        {
          label: "local",
          source: "claude",
          fiveHour: { utilization: 0.5, resetsAt: BASE_SEC + 3600 },
          sevenDay: null,
          fetchedAt: NOW - 60_000,
        },
      ]),
      { connected: true, accounts: [], defaultAccount: null, now: NOW },
    );
    expect(tied.summary.label).toBe("Claude 5h");
  });

  it("enforces provider staleness thresholds and marks expired resets awaiting refresh", () => {
    const model = buildStatusModel(
      makeStatus([
        {
          label: "local",
          source: "claude",
          fiveHour: { utilization: 0.9, resetsAt: BASE_SEC + 3600 },
          sevenDay: null,
          fetchedAt: NOW - 13 * 60_000,
        },
        {
          label: "Gemini",
          source: "agy",
          fiveHour: { utilization: 0.2, resetsAt: BASE_SEC - 10 },
          sevenDay: { utilization: 0.1, resetsAt: BASE_SEC + 3600 },
          fetchedAt: NOW - 20 * 60_000,
        },
      ]),
      { connected: true, accounts: [], defaultAccount: null, now: NOW },
    );

    expect(model.groups[0].stale).toBe(true);
    expect(model.groups[1].stale).toBe(false);
    expect(model.groups[1].windows[0].expired).toBe(true);
    expect(model.groups[1].windows[0].resetDisplay).toBe("Awaiting refresh");
    // Stale Claude (10% left) and expired Gemini 5h (80% left) are excluded from live summary.
    expect(model.summary.label).toBe("Gemini 7d");
    expect(model.summary.pctText).toBe("90% left");

    const allStale = buildStatusModel(
      makeStatus([
        {
          label: "Gemini",
          source: "agy",
          fiveHour: { utilization: 0.2, resetsAt: BASE_SEC + 3600 },
          sevenDay: null,
          fetchedAt: NOW - 23 * 60_000,
        },
      ]),
      { connected: true, accounts: [], defaultAccount: null, now: NOW },
    );
    expect(allStale.summary.kind).toBe("stale");
    expect(allStale.summary.label).toBe("Quota data stale");
  });

  it("marks default Claude account and handles offline, connecting, and unavailable states", () => {
    const multi = buildStatusModel(
      makeStatus([
        {
          label: "local",
          source: "claude",
          fiveHour: { utilization: 0.36, resetsAt: BASE_SEC + 7800 },
          sevenDay: null,
          fetchedAt: NOW - 60_000,
        },
        {
          label: "work",
          source: "claude",
          fiveHour: { utilization: 0.14, resetsAt: BASE_SEC + 7800 },
          sevenDay: null,
          fetchedAt: NOW - 60_000,
        },
      ]),
      { connected: true, accounts: ["work"], defaultAccount: "work", now: NOW },
    );
    expect(multi.groups.map((g) => [g.displayName, g.isDefault])).toEqual([
      ["Claude · local", false],
      ["Claude · work", true],
    ]);

    expect(
      buildStatusModel(null, { connected: false, accounts: [], defaultAccount: null, now: NOW })
        .summary.label,
    ).toBe("Offline");
    expect(
      buildStatusModel(null, { connected: true, accounts: [], defaultAccount: null, now: NOW })
        .summary.label,
    ).toBe("Connecting…");
    expect(
      buildStatusModel(makeStatus([]), {
        connected: true,
        accounts: [],
        defaultAccount: null,
        now: NOW,
      }).summary.label,
    ).toBe("AI quota unavailable");
  });
});
