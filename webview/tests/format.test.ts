// @vitest-environment node
import { describe, it, expect } from "vitest";
import {
  formatSize,
  formatCompactBytes,
  formatCompactBytePair,
  formatDuration,
  formatRunTime,
  formatRelative,
  formatResetTime,
  formatUptime,
  formatTokens,
  shortModel,
} from "../src/format";

const NOW = 1_800_000_000_000;

describe("formatRelative", () => {
  it("rounds to the coarsest sensible unit", () => {
    expect(formatRelative(NOW - 10_000, NOW)).toBe("just now");
    expect(formatRelative(NOW - 5 * 60_000, NOW)).toBe("5m ago");
    expect(formatRelative(NOW - 3 * 3_600_000, NOW)).toBe("3h ago");
    expect(formatRelative(NOW - 16 * 86_400_000, NOW)).toBe("16d ago");
    expect(formatRelative(NOW - 70 * 86_400_000, NOW)).toBe("2mo ago");
    expect(formatRelative(NOW - 400 * 86_400_000, NOW)).toBe("1y ago");
    expect(formatRelative(NOW + 60_000, NOW)).toBe("just now");
  });
});

describe("formatResetTime", () => {
  it("formats the remaining time until a unix-seconds reset with day and space rules", () => {
    const base = NOW / 1000;
    expect(formatResetTime(0, NOW)).toBe("—");
    expect(formatResetTime(-10, NOW)).toBe("—");
    expect(formatResetTime(Number.NaN, NOW)).toBe("—");
    expect(formatResetTime(Number.POSITIVE_INFINITY, NOW)).toBe("—");
    expect(formatResetTime(base, NOW)).toBe("now");
    expect(formatResetTime(base - 1, NOW)).toBe("now");
    expect(formatResetTime(base + 1, NOW)).toBe("<1m");
    expect(formatResetTime(base + 59, NOW)).toBe("<1m");
    expect(formatResetTime(base + 60, NOW)).toBe("1m");
    expect(formatResetTime(base + 30 * 60, NOW)).toBe("30m");
    expect(formatResetTime(base + 59 * 60 + 59, NOW)).toBe("59m");
    expect(formatResetTime(base + 60 * 60, NOW)).toBe("1h");
    expect(formatResetTime(base + 90 * 60, NOW)).toBe("1h 30m");
    expect(formatResetTime(base + 120 * 60, NOW)).toBe("2h");
    expect(formatResetTime(base + 4 * 3600 + 30 * 60, NOW)).toBe("4h 30m");
    expect(formatResetTime(base + 23 * 3600 + 59 * 60, NOW)).toBe("23h 59m");
    expect(formatResetTime(base + 24 * 3600, NOW)).toBe("1d");
    expect(formatResetTime(base + 25 * 3600, NOW)).toBe("1d 1h");
    expect(formatResetTime(base + 158 * 3600 + 18 * 60, NOW)).toBe("6d 14h");
    expect(formatResetTime(base + 157 * 3600 + 56 * 60, NOW)).toBe("6d 13h");
    expect(formatResetTime(base + 168 * 3600, NOW)).toBe("7d");
  });
});

describe("formatCompactBytes and formatCompactBytePair", () => {
  const KiB = 1024;
  const MiB = 1024 * KiB;
  const GiB = 1024 * MiB;
  const TiB = 1024 * GiB;

  it("formats compact single byte quantities and invalid values", () => {
    expect(formatCompactBytes(0)).toBe("0 B");
    expect(formatCompactBytes(812)).toBe("812 B");
    expect(formatCompactBytes(2 * KiB)).toBe("2 KB");
    expect(formatCompactBytes(768 * MiB)).toBe("768 MB");
    expect(formatCompactBytes(5.8 * GiB)).toBe("5.8 GB");
    expect(formatCompactBytes(32 * GiB)).toBe("32 GB");
    expect(formatCompactBytes(62.5 * GiB)).toBe("62.5 GB");
    expect(formatCompactBytes(1.5 * TiB)).toBe("1.5 TB");
    expect(formatCompactBytes(-1)).toBe("—");
    expect(formatCompactBytes(Number.NaN)).toBe("—");
  });

  it("shares units when in the same scale and keeps separate units across boundaries", () => {
    expect(formatCompactBytePair(5.8 * GiB, 62.5 * GiB)).toBe("5.8 / 62.5 GB");
    expect(formatCompactBytePair(12 * GiB, 32 * GiB)).toBe("12 / 32 GB");
    expect(formatCompactBytePair(768 * MiB, 16 * GiB)).toBe("768 MB / 16 GB");
    expect(formatCompactBytePair(0, 16 * GiB)).toBe("0 / 16 GB");
    expect(formatCompactBytePair(100, 0)).toBe("—");
    expect(formatCompactBytePair(-5, 16 * GiB)).toBe("—");
  });
});

describe("formatUptime", () => {
  it("formats server uptime compactly", () => {
    expect(formatUptime(-1)).toBe("—");
    expect(formatUptime(42)).toBe("<1m");
    expect(formatUptime(45 * 60)).toBe("45m");
    expect(formatUptime(3 * 3600 + 12 * 60)).toBe("3h 12m");
    expect(formatUptime(12 * 86400 + 4 * 3600)).toBe("12d 4h");
  });
});

describe("shortModel", () => {
  it("turns model ids into short human labels", () => {
    expect(shortModel("claude-fable-5-1[1m]")).toBe("fable 5.1 [1m]");
    expect(shortModel("claude-fable-5-1")).toBe("fable 5.1");
    expect(shortModel("claude-fable-5")).toBe("fable 5");
    expect(shortModel("claude-opus-4-6")).toBe("opus 4.6");
    expect(shortModel("claude-opus-5-5[1m]")).toBe("opus 5.5 [1m]");
    expect(shortModel("claude-haiku-4-5-20251001")).toBe("haiku 4.5");
    expect(shortModel("gpt-5.6-sol")).toBe("gpt 5.6 sol");
    expect(shortModel("gpt-6.3-astra")).toBe("gpt 6.3 astra");
    expect(shortModel("gpt-6.3-astra[1m]")).toBe("gpt 6.3 astra [1m]");
    expect(shortModel("gpt-6.2-sol")).toBe("gpt 6.2 sol");
    expect(shortModel("gpt-6.1-terra")).toBe("gpt 6.1 terra");
    expect(shortModel("deepseek-v4-pro")).toBe("deepseek v4 pro");
    expect(shortModel("cursor/composer-2.5")).toBe("composer 2.5");
    expect(shortModel("cursor/gemini-4-argon")).toBe("gemini 4 argon");
    expect(shortModel("agy/gemini-4-carbon")).toBe("gemini 4 carbon");
    expect(shortModel("agy/gemini-3.8-flash")).toBe("gemini 3.8 flash");
  });
});

describe("formatTokens", () => {
  it("abbreviates token counts", () => {
    expect(formatTokens(512)).toBe("512");
    expect(formatTokens(84_000)).toBe("84k");
    expect(formatTokens(200_000)).toBe("200k");
    expect(formatTokens(1_000_000)).toBe("1M");
    expect(formatTokens(1_200_000)).toBe("1.2M");
  });
});

describe("formatDuration", () => {
  it("keeps a tenth of a second under a minute, then whole units", () => {
    expect(formatDuration(4_200)).toBe("4.2s");
    expect(formatDuration(13_700)).toBe("13.7s");
    expect(formatDuration(45_000)).toBe("45s");
    expect(formatDuration(65_400)).toBe("1m 5s");
    expect(formatDuration(3_900_000)).toBe("1h 5m");
    // Rounds before picking the unit.
    expect(formatDuration(59_960)).toBe("1m 0s");
  });
});

describe("formatRunTime", () => {
  it("gives a quick run in milliseconds, a longer one as a duration", () => {
    expect([0, 999, 1000, 59_960, 3_600_000].map(formatRunTime)).toEqual([
      "0ms",
      "999ms",
      "1s",
      "1m 0s",
      "1h 0m",
    ]);
  });
});

describe("formatSize", () => {
  it("reads as bytes, KB or MB", () => {
    expect([formatSize(812), formatSize(2048), formatSize(3.4 * 1024 * 1024)]).toEqual([
      "812 B",
      "2.0 KB",
      "3.4 MB",
    ]);
  });
});
