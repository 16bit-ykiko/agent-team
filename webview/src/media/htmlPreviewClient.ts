import type { ReaderContext } from "../documents/documentTypes";
import type { HtmlPreviewMode } from "./htmlPreviewPolicy";

export interface HtmlPreviewGrantResponse {
  id: string;
  url: string;
  mode: HtmlPreviewMode;
  expiresAt: number;
  assetCount: number;
  truncated: boolean;
  singleFile: boolean;
  hasScripts: boolean;
  hasExternalRefs: boolean;
}

export async function createHtmlPreview(
  context: ReaderContext,
  filePath: string,
  mode: HtmlPreviewMode,
  signal?: AbortSignal,
): Promise<HtmlPreviewGrantResponse> {
  const baseUrl =
    typeof window !== "undefined" ? new URL(".", window.location.href).href : undefined;
  const payload =
    context.kind === "workspace"
      ? { ws: context.wsId, path: filePath, mode, baseUrl }
      : { project: context.projectId, path: filePath, mode, baseUrl };
  const res = await fetch("api/html-previews", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Agent-Team-UI": "1",
    },
    body: JSON.stringify(payload),
    signal,
  });
  const body = (await res.json().catch(() => ({}))) as HtmlPreviewGrantResponse & {
    error?: string;
  };
  if (!res.ok) {
    const err = new Error(body.error || res.statusText || `HTTP ${res.status}`) as Error & {
      status?: number;
    };
    err.status = res.status;
    throw err;
  }
  return body;
}

export function revokeHtmlPreview(id: string): void {
  void fetch(`api/html-previews/${encodeURIComponent(id)}`, {
    method: "DELETE",
    headers: { "X-Agent-Team-UI": "1" },
  }).catch(() => {});
}
