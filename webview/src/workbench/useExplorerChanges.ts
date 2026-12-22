import { useEffect, useMemo, useState } from "react";
import type { ChangedFile, Changes, ChangeStatus } from "../panels/ChangesView";
import { checkoutIdentityKey, recordBranchDiffMeta } from "./branchDiffCache";
import type { ChangesScope, DiffComparison, FileRootDescriptor } from "./model";

export interface LocalChangesPayload {
  top: string;
  branch: string | null;
  mode: "local";
  staged: ChangedFile[];
  unstaged: ChangedFile[];
  untracked: ChangedFile[];
  truncated: boolean;
}

export interface PathChanges {
  path: string;
  staged?: ChangedFile;
  unstaged?: ChangedFile;
  untracked?: ChangedFile;
  branch?: ChangedFile;
}

export interface ResolvedChangeRow {
  file: ChangedFile;
  comparison: DiffComparison;
  statusLetter: string;
  colorStatus: ChangeStatus;
  against?: string;
  tooltip: string;
  availableComparisons: DiffComparison[];
}

export interface ExplorerChangesState {
  loading: boolean;
  error: string | null;
  localSupported: boolean;
  localLoaded: boolean;
  byPath: Map<string, PathChanges>;
  counts: {
    local: number;
    staged: number;
    unstaged: number;
    untracked: number;
    branch: number | null;
  };
  truncated: boolean;
  branchBase: string | null;
  branchAgainst: string | undefined;
}

const LETTER: Record<ChangeStatus, string> = {
  added: "A",
  modified: "M",
  deleted: "D",
  renamed: "R",
  untracked: "?",
};

function formatDelta(f: ChangedFile): string {
  if (f.added == null && f.removed == null) return "binary/uncounted";
  const parts: string[] = [];
  if (f.added) parts.push(`+${f.added}`);
  if (f.removed) parts.push(`-${f.removed}`);
  return parts.length ? parts.join(" ") : "0";
}

export function resolveChangeForScope(
  entry: PathChanges,
  scope: ChangesScope,
  branchAgainst?: string,
): ResolvedChangeRow | null {
  const available: DiffComparison[] = [];
  if (entry.unstaged) available.push("unstaged");
  if (entry.staged) available.push("staged");
  if (entry.untracked) available.push("untracked");
  if (entry.branch) available.push("branch");

  if (scope === "branch") {
    const f = entry.branch;
    if (!f) return null;
    const comparison: DiffComparison = f.status === "untracked" ? "untracked" : "branch";
    const tooltip = f.oldPath ? `${f.oldPath} → ${f.path}` : f.path;
    return {
      file: f,
      comparison,
      statusLetter: LETTER[f.status],
      colorStatus: f.status,
      against: branchAgainst,
      tooltip,
      availableComparisons: available,
    };
  }

  if (scope === "staged") {
    const f = entry.staged;
    if (!f) return null;
    return {
      file: f,
      comparison: "staged",
      statusLetter: LETTER[f.status],
      colorStatus: f.status,
      tooltip: f.oldPath ? `Staged: ${f.oldPath} → ${f.path}` : `Staged: ${f.path}`,
      availableComparisons: available,
    };
  }

  if (scope === "unstaged") {
    const f = entry.unstaged;
    if (!f) return null;
    return {
      file: f,
      comparison: "unstaged",
      statusLetter: LETTER[f.status],
      colorStatus: f.status,
      tooltip: f.oldPath ? `Unstaged: ${f.oldPath} → ${f.path}` : `Unstaged: ${f.path}`,
      availableComparisons: available,
    };
  }

  if (scope === "untracked") {
    const f = entry.untracked;
    if (!f) return null;
    return {
      file: f,
      comparison: "untracked",
      statusLetter: "?",
      colorStatus: "untracked",
      tooltip: `Untracked: ${f.path}`,
      availableComparisons: available,
    };
  }

  // "local": union of staged + unstaged + untracked. Partially staged files
  // appear once with a two-letter git code (e.g. MM / AM), and clicking opens
  // unstaged first while preserving staged/branch switching in EditorStage.
  if (entry.staged && entry.unstaged) {
    const statusLetter = `${LETTER[entry.staged.status]}${LETTER[entry.unstaged.status]}`;
    const tooltip = [
      entry.path,
      `Staged (${entry.staged.status}): ${formatDelta(entry.staged)}`,
      `Unstaged (${entry.unstaged.status}): ${formatDelta(entry.unstaged)}`,
      "Click to review unstaged changes",
    ].join("\n");
    return {
      file: entry.unstaged,
      comparison: "unstaged",
      statusLetter,
      colorStatus: entry.unstaged.status,
      tooltip,
      availableComparisons: available,
    };
  }

  if (entry.unstaged) {
    return {
      file: entry.unstaged,
      comparison: "unstaged",
      statusLetter: LETTER[entry.unstaged.status],
      colorStatus: entry.unstaged.status,
      tooltip: entry.unstaged.oldPath
        ? `${entry.unstaged.oldPath} → ${entry.unstaged.path}`
        : entry.unstaged.path,
      availableComparisons: available,
    };
  }

  if (entry.staged) {
    return {
      file: entry.staged,
      comparison: "staged",
      statusLetter: LETTER[entry.staged.status],
      colorStatus: entry.staged.status,
      tooltip: entry.staged.oldPath
        ? `Staged: ${entry.staged.oldPath} → ${entry.staged.path}`
        : `Staged: ${entry.staged.path}`,
      availableComparisons: available,
    };
  }

  if (entry.untracked) {
    return {
      file: entry.untracked,
      comparison: "untracked",
      statusLetter: "?",
      colorStatus: "untracked",
      tooltip: `Untracked: ${entry.untracked.path}`,
      availableComparisons: available,
    };
  }

  return null;
}

export function useExplorerChanges(params: {
  wsId: string;
  root: FileRootDescriptor | null;
  rootsApiSupported: boolean;
  enabled: boolean;
  scope: ChangesScope;
  refreshTick: number;
  dirtyHint: number;
}): ExplorerChangesState {
  const { wsId, root, rootsApiSupported, enabled, scope, refreshTick, dirtyHint } = params;
  const rootId = root?.id ?? null;
  const rootPath = root?.path ?? null;

  const [localData, setLocalData] = useState<{
    key: string;
    value: LocalChangesPayload | null;
    error: string | null;
    loading: boolean;
    supported: boolean;
  }>({ key: "", value: null, error: null, loading: false, supported: true });

  const [branchData, setBranchData] = useState<{
    key: string;
    value: Changes | null;
    error: string | null;
    loading: boolean;
  }>({ key: "", value: null, error: null, loading: false });

  const checkoutKey = checkoutIdentityKey(wsId, rootId, rootPath);

  // Fetch local changes when Explorer is expanded (decoupled from folder expansion).
  useEffect(() => {
    if (!enabled || !rootId || !rootPath) return;
    let cancelled = false;
    const baseQuery = rootsApiSupported
      ? `ws=${encodeURIComponent(wsId)}&root=${encodeURIComponent(rootId)}`
      : `ws=${encodeURIComponent(wsId)}&dir=${encodeURIComponent(rootPath)}`;

    setLocalData((prev) =>
      prev.key === checkoutKey
        ? { ...prev, loading: prev.value === null && prev.supported, error: null }
        : { key: checkoutKey, value: null, error: null, loading: true, supported: true },
    );

    fetch(`api/diff?${baseQuery}&mode=local`)
      .then(async (res) => {
        const body = (await res.json()) as Partial<LocalChangesPayload> &
          Partial<Changes> & { error?: string };
        if (cancelled) return;
        if (!res.ok) {
          setLocalData({
            key: checkoutKey,
            value: null,
            error: body.error ?? res.statusText,
            loading: false,
            supported: true,
          });
          return;
        }
        if (
          body.mode === "local" &&
          Array.isArray(body.staged) &&
          Array.isArray(body.unstaged) &&
          Array.isArray(body.untracked)
        ) {
          setLocalData({
            key: checkoutKey,
            value: body as LocalChangesPayload,
            error: null,
            loading: false,
            supported: true,
          });
        } else {
          // Legacy backend returned branch diff for mode=local.
          recordBranchDiffMeta(checkoutKey, body as Changes);
          setLocalData({
            key: checkoutKey,
            value: null,
            error: null,
            loading: false,
            supported: false,
          });
          setBranchData({
            key: checkoutKey,
            value: body as Changes,
            error: null,
            loading: false,
          });
        }
      })
      .catch((e: unknown) => {
        if (!cancelled) {
          setLocalData({
            key: checkoutKey,
            value: null,
            error: e instanceof Error ? e.message : String(e),
            loading: false,
            supported: true,
          });
        }
      });

    return () => {
      cancelled = true;
    };
  }, [enabled, wsId, rootId, rootPath, rootsApiSupported, checkoutKey, refreshTick, dirtyHint]);

  // Fetch branch diff on demand when Branch scope is chosen (or legacy fallback).
  useEffect(() => {
    if (!enabled || !rootId || !rootPath || scope !== "branch") return;
    let cancelled = false;
    const baseQuery = rootsApiSupported
      ? `ws=${encodeURIComponent(wsId)}&root=${encodeURIComponent(rootId)}`
      : `ws=${encodeURIComponent(wsId)}&dir=${encodeURIComponent(rootPath)}`;

    setBranchData((prev) =>
      prev.key === checkoutKey
        ? { ...prev, loading: prev.value === null, error: null }
        : { key: checkoutKey, value: null, error: null, loading: true },
    );

    fetch(`api/diff?${baseQuery}&mode=branch`)
      .then(async (res) => {
        const body = (await res.json()) as Changes & { error?: string };
        if (cancelled) return;
        if (!res.ok) {
          setBranchData({
            key: checkoutKey,
            value: null,
            error: body.error ?? res.statusText,
            loading: false,
          });
          return;
        }
        recordBranchDiffMeta(checkoutKey, body);
        setBranchData({
          key: checkoutKey,
          value: body,
          error: null,
          loading: false,
        });
      })
      .catch((e: unknown) => {
        if (!cancelled) {
          setBranchData({
            key: checkoutKey,
            value: null,
            error: e instanceof Error ? e.message : String(e),
            loading: false,
          });
        }
      });

    return () => {
      cancelled = true;
    };
  }, [enabled, wsId, rootId, rootPath, rootsApiSupported, scope, checkoutKey, refreshTick]);

  return useMemo<ExplorerChangesState>(() => {
    const localMatched = Boolean(checkoutKey) && localData.key === checkoutKey;
    const branchMatched = Boolean(checkoutKey) && branchData.key === checkoutKey;
    const local = localMatched ? localData.value : null;
    const branch = branchMatched ? branchData.value : null;
    const localSupported = localMatched ? localData.supported : true;
    const byPath = new Map<string, PathChanges>();
    const ensure = (p: string): PathChanges => {
      let entry = byPath.get(p);
      if (!entry) {
        entry = { path: p };
        byPath.set(p, entry);
      }
      return entry;
    };

    const localPaths = new Set<string>();
    if (local) {
      for (const f of local.staged) {
        ensure(f.path).staged = f;
        localPaths.add(f.path);
      }
      for (const f of local.unstaged) {
        ensure(f.path).unstaged = f;
        localPaths.add(f.path);
      }
      for (const f of local.untracked) {
        ensure(f.path).untracked = f;
        localPaths.add(f.path);
      }
    }
    if (branch) {
      for (const f of branch.files) {
        ensure(f.path).branch = f;
      }
    }

    const effectiveBranch = scope === "branch" || !localSupported;
    const loading =
      Boolean(enabled && checkoutKey) &&
      (effectiveBranch ? !branchMatched || branchData.loading : !localMatched || localData.loading);
    const error = effectiveBranch
      ? branchMatched
        ? branchData.error
        : null
      : localMatched
        ? localData.error
        : null;
    const truncated = effectiveBranch ? Boolean(branch?.truncated) : Boolean(local?.truncated);

    return {
      loading,
      error,
      localSupported,
      localLoaded: local !== null || (!localSupported && branch !== null),
      byPath,
      counts: {
        local: local ? localPaths.size : (branch?.files.length ?? 0),
        staged: local?.staged.length ?? 0,
        unstaged: local?.unstaged.length ?? 0,
        untracked: local?.untracked.length ?? 0,
        branch: branch ? branch.files.length : null,
      },
      truncated,
      branchBase: branch?.base ?? null,
      branchAgainst: branch?.against,
    };
  }, [enabled, checkoutKey, localData, branchData, scope]);
}
