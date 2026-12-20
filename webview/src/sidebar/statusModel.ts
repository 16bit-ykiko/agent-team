import type { QuotaEntry, QuotaWindow, SystemStatus } from "../state/types";
import { formatCompactBytePair, formatRelative, formatResetTime, formatUptime } from "../format";

export type QuotaSource = "claude" | "codex" | "agy";
export type QuotaSeverity = "healthy" | "warning" | "critical" | "exhausted" | "unknown";

const STALE_THRESHOLD_MS: Record<QuotaSource, number> = {
  claude: 12 * 60_000,
  codex: 12 * 60_000,
  agy: 22 * 60_000,
};

export interface QuotaWindowModel {
  key: string;
  id: "5h" | "7d";
  remaining: number | null;
  barPct: number;
  pctText: string;
  severity: QuotaSeverity;
  exhausted: boolean;
  resetsAt: number;
  expired: boolean;
  resetText: string;
  resetDisplay: string;
  live: boolean;
  isMostConstrained: boolean;
}

export interface QuotaGroupModel {
  key: string;
  source: QuotaSource;
  rawLabel: string;
  displayName: string;
  shortName: string;
  metaTag: string | null;
  isDefault: boolean;
  fetchedAt: number;
  ageText: string | null;
  stale: boolean;
  windows: QuotaWindowModel[];
}

export interface HostSummary {
  cpuPct: number | null;
  memPct: number | null;
  cpuText: string;
  memPctText: string;
  memDetail: string;
  footerLine: string;
  compactFooterLine: string;
  metaLine: string | null;
}

export interface FooterSummary {
  kind: "quota" | "unavailable" | "stale" | "offline" | "connecting";
  label: string;
  providerLabel: string;
  shortProviderLabel: string;
  windowLabel: "5h" | "7d" | null;
  shortLabel: string;
  compactLabel: string;
  pctText: string | null;
  severity: QuotaSeverity;
  secondary: string;
  compactSecondary: string;
}

export interface StatusViewModel {
  groups: QuotaGroupModel[];
  summary: FooterSummary;
  host: HostSummary;
}

export function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

export function remainingFraction(utilization: number): number | null {
  if (typeof utilization !== "number" || !Number.isFinite(utilization)) return null;
  return clamp01(1 - utilization);
}

export function quotaSeverity(remaining: number | null): QuotaSeverity {
  if (remaining === null) return "unknown";
  if (remaining <= 0) return "exhausted";
  if (remaining <= 0.1) return "critical";
  if (remaining <= 0.25) return "warning";
  return "healthy";
}

export function formatRemainingPct(remaining: number | null): string {
  if (remaining === null) return "—";
  if (remaining <= 0) return "0% left";
  if (remaining < 0.01) return "<1% left";
  return `${Math.round(remaining * 100)}% left`;
}

export function resolveQuotaSource(entry: QuotaEntry): QuotaSource {
  if (entry.source === "claude" || entry.source === "codex" || entry.source === "agy") {
    return entry.source;
  }
  return entry.label === "Codex" ? "codex" : "claude";
}

function normalizeWindow(
  groupKey: string,
  id: "5h" | "7d",
  window: QuotaWindow,
  stale: boolean,
  now: number,
): QuotaWindowModel {
  const remaining = remainingFraction(window.utilization);
  const severity = quotaSeverity(remaining);
  const exhausted = remaining !== null && remaining <= 0;
  const validReset = Number.isFinite(window.resetsAt) && window.resetsAt > 0;
  const expired = validReset && window.resetsAt * 1000 <= now;
  const resetText = expired ? "Awaiting refresh" : formatResetTime(window.resetsAt, now);
  const resetDisplay = expired
    ? "Awaiting refresh"
    : resetText === "—"
      ? "Reset unknown"
      : `Resets in ${resetText}`;
  return {
    key: `${groupKey}:${id}`,
    id,
    remaining,
    barPct: remaining === null ? 0 : remaining * 100,
    pctText: formatRemainingPct(remaining),
    severity,
    exhausted,
    resetsAt: window.resetsAt,
    expired,
    resetText,
    resetDisplay,
    live: !stale && !expired && remaining !== null,
    isMostConstrained: false,
  };
}

function buildHostSummary(status: SystemStatus | null): HostSummary {
  if (!status) {
    return {
      cpuPct: null,
      memPct: null,
      cpuText: "—",
      memPctText: "—",
      memDetail: "—",
      footerLine: "CPU — · Mem —",
      compactFooterLine: "—",
      metaLine: null,
    };
  }
  const cpuPct = Number.isFinite(status.cpuUsage)
    ? Math.max(0, Math.min(100, Math.round(status.cpuUsage)))
    : null;
  const memPct =
    Number.isFinite(status.memUsed) && Number.isFinite(status.memTotal) && status.memTotal > 0
      ? Math.max(0, Math.min(100, Math.round((status.memUsed / status.memTotal) * 100)))
      : null;
  const cpuText = cpuPct !== null ? `${cpuPct}%` : "—";
  const memPctText = memPct !== null ? `${memPct}%` : "—";
  const memDetail = formatCompactBytePair(status.memUsed, status.memTotal);
  const metaParts: string[] = [];
  if (Number.isFinite(status.cpuCores) && status.cpuCores > 0) {
    metaParts.push(`${status.cpuCores} core${status.cpuCores === 1 ? "" : "s"}`);
  }
  if (Number.isFinite(status.uptime) && status.uptime > 0) {
    metaParts.push(`Up ${formatUptime(status.uptime)}`);
  }
  return {
    cpuPct,
    memPct,
    cpuText,
    memPctText,
    memDetail,
    footerLine: `CPU ${cpuText} · Mem ${memPctText}`,
    compactFooterLine: `${cpuText} · ${memPctText}`,
    metaLine: metaParts.length > 0 ? metaParts.join(" · ") : null,
  };
}

export function buildStatusModel(
  status: SystemStatus | null,
  {
    connected,
    accounts,
    defaultAccount,
    now = Date.now(),
  }: {
    connected: boolean;
    accounts: string[];
    defaultAccount: string | null;
    now?: number;
  },
): StatusViewModel {
  const host = buildHostSummary(status);
  const rawEntries = status?.quota ?? [];
  const merged = new Map<string, QuotaEntry>();
  for (const entry of rawEntries) {
    const source = resolveQuotaSource(entry);
    const key = `${source}:${entry.label}`;
    const existing = merged.get(key);
    if (!existing || entry.fetchedAt >= existing.fetchedAt) {
      merged.set(key, entry);
    }
  }
  const entries = [...merged.values()];
  const claudeCount = entries.filter((e) => resolveQuotaSource(e) === "claude").length;

  const groups: QuotaGroupModel[] = [];
  for (const entry of entries) {
    const source = resolveQuotaSource(entry);
    const key = `${source}:${entry.label}`;
    let displayName: string;
    let shortName: string;
    let metaTag: string | null = null;
    if (source === "claude") {
      displayName = claudeCount > 1 ? `Claude · ${entry.label}` : "Claude";
      shortName = claudeCount > 1 ? entry.label : "Claude";
    } else if (source === "codex") {
      displayName = entry.label || "Codex";
      shortName = displayName;
    } else {
      displayName = entry.label;
      if (entry.label === "Gemini") {
        shortName = "Gemini";
        metaTag = "agy";
      } else {
        shortName = entry.label.replace(/^agy\s+/i, "") || entry.label;
      }
    }

    const hasFetchedAt = Number.isFinite(entry.fetchedAt) && entry.fetchedAt > 0;
    const stale = hasFetchedAt && now - entry.fetchedAt > STALE_THRESHOLD_MS[source];
    const ageText = hasFetchedAt ? formatRelative(entry.fetchedAt, now) : null;
    const isDefault =
      source === "claude" &&
      accounts.length > 0 &&
      (defaultAccount === null ? entry.label === "local" : entry.label === defaultAccount);

    const windows: QuotaWindowModel[] = [];
    if (entry.fiveHour) {
      windows.push(normalizeWindow(key, "5h", entry.fiveHour, stale, now));
    }
    if (entry.sevenDay) {
      windows.push(normalizeWindow(key, "7d", entry.sevenDay, stale, now));
    }

    if (windows.length === 0) continue;
    groups.push({
      key,
      source,
      rawLabel: entry.label,
      displayName,
      shortName,
      metaTag,
      isDefault,
      fetchedAt: entry.fetchedAt,
      ageText,
      stale,
      windows,
    });
  }

  let best: { group: QuotaGroupModel; window: QuotaWindowModel } | null = null;
  let hasAnyWindow = false;
  for (const group of groups) {
    for (const win of group.windows) {
      hasAnyWindow = true;
      if (!win.live || win.remaining === null) continue;
      if (!best) {
        best = { group, window: win };
        continue;
      }
      const bestRem = best.window.remaining!;
      if (
        win.remaining < bestRem ||
        (win.remaining === bestRem && win.id === "5h" && best.window.id !== "5h")
      ) {
        best = { group, window: win };
      }
    }
  }

  if (best) {
    best.window.isMostConstrained = true;
  }

  let summary: FooterSummary;
  if (!connected) {
    summary = {
      kind: "offline",
      label: "Offline",
      providerLabel: "Offline",
      shortProviderLabel: "Offline",
      windowLabel: null,
      shortLabel: "Offline",
      compactLabel: "Offline",
      pctText: null,
      severity: "unknown",
      secondary: "Last known status",
      compactSecondary: "Offline",
    };
  } else if (!status) {
    summary = {
      kind: "connecting",
      label: "Connecting…",
      providerLabel: "Connecting…",
      shortProviderLabel: "Connecting…",
      windowLabel: null,
      shortLabel: "Connecting…",
      compactLabel: "…",
      pctText: null,
      severity: "unknown",
      secondary: host.footerLine,
      compactSecondary: host.compactFooterLine,
    };
  } else if (best) {
    summary = {
      kind: "quota",
      label: `${best.group.displayName} ${best.window.id}`,
      providerLabel: best.group.displayName,
      shortProviderLabel: best.group.shortName,
      windowLabel: best.window.id,
      shortLabel: `${best.group.shortName} ${best.window.id}`,
      compactLabel: "AI",
      pctText: best.window.pctText,
      severity: best.window.severity,
      secondary: host.footerLine,
      compactSecondary: host.compactFooterLine,
    };
  } else if (hasAnyWindow) {
    summary = {
      kind: "stale",
      label: "Quota data stale",
      providerLabel: "Quota data stale",
      shortProviderLabel: "Quota stale",
      windowLabel: null,
      shortLabel: "Quota stale",
      compactLabel: "Stale",
      pctText: null,
      severity: "unknown",
      secondary: host.footerLine,
      compactSecondary: host.compactFooterLine,
    };
  } else {
    summary = {
      kind: "unavailable",
      label: "AI quota unavailable",
      providerLabel: "AI quota unavailable",
      shortProviderLabel: "No AI quota",
      windowLabel: null,
      shortLabel: "No AI quota",
      compactLabel: "No quota",
      pctText: null,
      severity: "unknown",
      secondary: host.footerLine,
      compactSecondary: host.compactFooterLine,
    };
  }

  return { groups, summary, host };
}
