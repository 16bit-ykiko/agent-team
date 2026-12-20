export function formatBytes(bytes: number): string {
  const gb = bytes / (1024 * 1024 * 1024);
  return gb >= 1 ? `${gb.toFixed(1)} GB` : `${(bytes / (1024 * 1024)).toFixed(0)} MB`;
}

const COMPACT_BYTE_UNITS = ["B", "KB", "MB", "GB", "TB"] as const;

function compactByteUnit(bytes: number): { value: number; unitIndex: number } {
  let value = bytes;
  let unitIndex = 0;
  while (unitIndex < COMPACT_BYTE_UNITS.length - 1 && value >= 1024) {
    value /= 1024;
    unitIndex++;
  }
  if (unitIndex > 0 && unitIndex < COMPACT_BYTE_UNITS.length - 1) {
    const rounded = Math.round(value * 10) / 10;
    if (rounded >= 1024) {
      value = rounded / 1024;
      unitIndex++;
    }
  }
  return { value, unitIndex };
}

function formatCompactNumber(value: number, unitIndex: number): string {
  if (unitIndex === 0) return String(Math.round(value));
  return (Math.round(value * 10) / 10).toFixed(1).replace(/\.0$/, "");
}

export function formatCompactBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "—";
  if (bytes === 0) return "0 B";
  const { value, unitIndex } = compactByteUnit(bytes);
  return `${formatCompactNumber(value, unitIndex)} ${COMPACT_BYTE_UNITS[unitIndex]}`;
}

export function formatCompactBytePair(used: number, total: number): string {
  if (!Number.isFinite(used) || !Number.isFinite(total) || used < 0 || total <= 0) return "—";
  const totalUnit = compactByteUnit(total);
  const totalUnitName = COMPACT_BYTE_UNITS[totalUnit.unitIndex];
  const totalStr = formatCompactNumber(totalUnit.value, totalUnit.unitIndex);
  if (used === 0) return `0 / ${totalStr} ${totalUnitName}`;
  const usedUnit = compactByteUnit(used);
  if (usedUnit.unitIndex === totalUnit.unitIndex) {
    const usedStr = formatCompactNumber(usedUnit.value, usedUnit.unitIndex);
    return `${usedStr} / ${totalStr} ${totalUnitName}`;
  }
  const usedStr = formatCompactNumber(usedUnit.value, usedUnit.unitIndex);
  return `${usedStr} ${COMPACT_BYTE_UNITS[usedUnit.unitIndex]} / ${totalStr} ${totalUnitName}`;
}

// A file's size: 812 B, 2.0 KB, 3.4 MB.
export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

// Text's size as the server counts it.
export function utf8Length(text: string): number {
  return new TextEncoder().encode(text).length;
}

// Quota windows reset at a unix timestamp (seconds).
export function formatResetTime(resetsAt: number, now = Date.now()): string {
  if (!Number.isFinite(resetsAt) || resetsAt <= 0 || !Number.isFinite(now)) return "—";
  const delta = resetsAt * 1000 - now;
  if (delta <= 0) return "now";
  if (delta < 60_000) return "<1m";
  const totalMins = Math.floor(delta / 60_000);
  if (totalMins < 60) return `${totalMins}m`;
  const totalHours = Math.floor(totalMins / 60);
  if (totalHours < 24) {
    const remMins = totalMins % 60;
    return remMins > 0 ? `${totalHours}h ${remMins}m` : `${totalHours}h`;
  }
  const days = Math.floor(totalHours / 24);
  const remHours = totalHours % 24;
  return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`;
}

export function formatUptime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "—";
  if (seconds < 60) return "<1m";
  const totalMins = Math.floor(seconds / 60);
  if (totalMins < 60) return `${totalMins}m`;
  const totalHours = Math.floor(totalMins / 60);
  if (totalHours < 24) {
    const remMins = totalMins % 60;
    return remMins > 0 ? `${totalHours}h ${remMins}m` : `${totalHours}h`;
  }
  const days = Math.floor(totalHours / 24);
  const remHours = totalHours % 24;
  return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`;
}

// "3d ago", "2h ago", "just now" — for sidebar recency labels.
export function formatRelative(ts: number, now = Date.now()): string {
  const delta = Math.max(0, now - ts);
  const mins = Math.floor(delta / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  const months = Math.floor(days / 30);
  if (months < 12) return `${months}mo ago`;
  return `${Math.floor(months / 12)}y ago`;
}

// "claude-fable-5-1[1m]" → "fable 5.1 [1m]", "claude-opus-4-6" → "opus 4.6",
// "claude-haiku-4-5-20251001" → "haiku 4.5", "gpt-5.6-sol" → "gpt 5.6 sol".
// 84_000 → "84k", 1_200_000 → "1.2M".
export function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n % 1_000_000 ? 1 : 0)}M`;
  if (n >= 1000) return `${Math.round(n / 1000)}k`;
  return String(n);
}

// 4200 → "4.2s", 45000 → "45s", 65000 → "1m 5s", 3_900_000 → "1h 5m".
export function formatDuration(ms: number): string {
  // Rounded first, or 59.96 s would read "60s".
  const secs = Math.round(ms / 100) / 10;
  if (secs < 60) return `${secs.toFixed(1).replace(/\.0$/, "")}s`;
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins}m ${Math.floor(secs % 60)}s`;
  return `${Math.floor(mins / 60)}h ${mins % 60}m`;
}

// A tool call's or task's run: a quick one in milliseconds, not "0s".
export function formatRunTime(ms: number): string {
  return ms < 1000 ? `${Math.round(ms)}ms` : formatDuration(ms);
}

export function shortModel(model: string): string {
  const m = model.match(/^(.*?)(\[1m\])?$/i);
  let base = (m?.[1] ?? model).replace(/^(claude-|cursor\/|agy\/)/, "").replace(/-\d{8}$/, "");
  base = base.replace(/-(\d+)-(\d+)(?=-|$)/, " $1.$2").replace(/-/g, " ");
  return m?.[2] ? `${base} ${m[2]}` : base;
}
