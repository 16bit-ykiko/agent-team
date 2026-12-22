import type { ChangedFile, Changes } from "../panels/ChangesView";

export interface BranchDiffMeta {
  base: string | null;
  against: string;
  files: ChangedFile[];
}

const cache = new Map<string, BranchDiffMeta>();

export function checkoutIdentityKey(
  wsId: string,
  rootId: string | null,
  rootPath: string | null,
): string {
  return rootId ? `${wsId}:${rootId}:${rootPath ?? ""}` : "";
}

export function recordBranchDiffMeta(key: string, data: Changes): void {
  if (!key || !data.against) return;
  cache.set(key, {
    base: data.base ?? null,
    against: data.against,
    files: Array.isArray(data.files) ? data.files : [],
  });
}

export function getBranchDiffMeta(key: string): BranchDiffMeta | null {
  return key ? (cache.get(key) ?? null) : null;
}

export function clearBranchDiffMetaCache(): void {
  cache.clear();
}

export async function resolveBranchDiffMeta(params: {
  wsId: string;
  rootId: string | null;
  rootPath: string | null;
  rootsApiSupported: boolean;
  signal?: AbortSignal;
}): Promise<BranchDiffMeta> {
  const { wsId, rootId, rootPath, rootsApiSupported, signal } = params;
  const key = checkoutIdentityKey(wsId, rootId, rootPath);
  const baseQuery =
    rootsApiSupported && rootId
      ? `ws=${encodeURIComponent(wsId)}&root=${encodeURIComponent(rootId)}`
      : `ws=${encodeURIComponent(wsId)}&dir=${encodeURIComponent(rootPath ?? ".")}`;
  const res = await fetch(`api/diff?${baseQuery}&mode=branch`, { signal });
  const body = (await res.json()) as Partial<Changes> & { error?: string };
  if (!res.ok) {
    throw new Error(body.error ?? res.statusText);
  }
  if (!body.against) {
    throw new Error("Could not resolve branch base commit");
  }
  const meta: BranchDiffMeta = {
    base: body.base ?? null,
    against: body.against,
    files: Array.isArray(body.files) ? body.files : [],
  };
  if (key) cache.set(key, meta);
  return meta;
}
