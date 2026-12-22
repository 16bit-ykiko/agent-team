import { useEffect, useMemo, useRef, useState } from "react";
import type { HtmlViewportPreset, ReaderContext } from "../documents/documentTypes";
import {
  createHtmlPreview,
  revokeHtmlPreview,
  type HtmlPreviewGrantResponse,
} from "./htmlPreviewClient";
import {
  buildSnippetSrcdoc,
  detectHtmlFeatures,
  HTML_VIEWPORT_WIDTHS,
  sandboxAttrFor,
  type HtmlPreviewMode,
} from "./htmlPreviewPolicy";

export type HtmlPreviewInput =
  | { kind: "snippet"; source: string }
  | {
      kind: "file";
      context: ReaderContext;
      path: string;
      fallbackSource?: string;
      revision?: number;
    };

export interface HtmlPreviewMeta {
  hasScripts: boolean;
  hasExternalRefs: boolean;
  truncated: boolean;
}

export function HtmlPreview({
  input,
  mode: controlledMode,
  onModeChange,
  onMetaChange,
  hideBanner = false,
  viewport = "responsive",
  compact = false,
  title = "HTML preview",
  onPreviewUrl,
}: {
  input: HtmlPreviewInput;
  mode?: HtmlPreviewMode;
  onModeChange?: (mode: HtmlPreviewMode) => void;
  onMetaChange?: (meta: HtmlPreviewMeta) => void;
  hideBanner?: boolean;
  viewport?: HtmlViewportPreset;
  compact?: boolean;
  title?: string;
  onPreviewUrl?: (url: string | null) => void;
}) {
  const [internalMode, setInternalMode] = useState<HtmlPreviewMode>("static");
  const mode = controlledMode ?? internalMode;
  const setMode = (next: HtmlPreviewMode) => {
    if (controlledMode === undefined) setInternalMode(next);
    onModeChange?.(next);
  };
  const [grant, setGrant] = useState<HtmlPreviewGrantResponse | null>(null);
  const [loading, setLoading] = useState(input.kind === "file");
  const [error, setError] = useState<string | null>(null);
  const [fallbackOnly, setFallbackOnly] = useState(false);
  const [stageWidth, setStageWidth] = useState(0);
  const stageRef = useRef<HTMLDivElement>(null);

  const fileKey =
    input.kind === "file"
      ? `${input.context.kind === "workspace" ? input.context.wsId : input.context.projectId}:${input.path}:${input.revision ?? 0}`
      : "snippet";

  // Reset to static preview whenever a different HTML file is opened.
  useEffect(() => {
    if (controlledMode === undefined) setInternalMode("static");
  }, [fileKey, controlledMode]);

  // Measure available stage width so fixed desktop/tablet viewports fit cleanly
  // while keeping the iframe's real CSS layout viewport width intact.
  useEffect(() => {
    const el = stageRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const update = () => setStageWidth(el.clientWidth);
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const contextKind = input.kind === "file" ? input.context.kind : null;
  const contextId =
    input.kind === "file"
      ? input.context.kind === "workspace"
        ? input.context.wsId
        : input.context.projectId
      : "";
  const filePath = input.kind === "file" ? input.path : "";
  const fileRevision = input.kind === "file" ? (input.revision ?? 0) : 0;
  const hasFallbackSource = input.kind === "file" && input.fallbackSource !== undefined;

  const onPreviewUrlRef = useRef(onPreviewUrl);
  onPreviewUrlRef.current = onPreviewUrl;
  const onMetaChangeRef = useRef(onMetaChange);
  onMetaChangeRef.current = onMetaChange;

  useEffect(() => {
    if (!contextKind) {
      setGrant(null);
      setLoading(false);
      setError(null);
      setFallbackOnly(false);
      onPreviewUrlRef.current?.(null);
      return;
    }
    const fileContext: ReaderContext =
      contextKind === "workspace"
        ? { kind: "workspace", wsId: contextId }
        : { kind: "project", projectId: contextId };
    const controller = new AbortController();
    let activeId: string | null = null;
    setLoading(true);
    setError(null);
    setFallbackOnly(false);

    void createHtmlPreview(fileContext, filePath, mode, controller.signal)
      .then((created) => {
        if (controller.signal.aborted) {
          revokeHtmlPreview(created.id);
          return;
        }
        activeId = created.id;
        setGrant(created);
        setLoading(false);
        onPreviewUrlRef.current?.(created.url);
      })
      .catch((e: unknown) => {
        if (controller.signal.aborted) return;
        const status = (e as { status?: number })?.status;
        if (status === 404 && hasFallbackSource) {
          setFallbackOnly(true);
          setGrant(null);
          setLoading(false);
          onPreviewUrlRef.current?.(null);
          return;
        }
        setGrant(null);
        setError(e instanceof Error ? e.message : String(e));
        setLoading(false);
        onPreviewUrlRef.current?.(null);
      });

    return () => {
      controller.abort();
      if (activeId) revokeHtmlPreview(activeId);
    };
  }, [contextKind, contextId, filePath, fileRevision, mode, hasFallbackSource]);

  const snippetSource =
    input.kind === "snippet" ? input.source : fallbackOnly ? (input.fallbackSource ?? "") : null;

  const snippetFeatures = useMemo(
    () => (snippetSource !== null ? detectHtmlFeatures(snippetSource) : null),
    [snippetSource],
  );
  const srcdoc = useMemo(
    () => (snippetSource !== null ? buildSnippetSrcdoc(snippetSource, mode) : undefined),
    [snippetSource, mode],
  );

  const hasScripts = grant?.hasScripts ?? snippetFeatures?.hasScripts ?? false;
  const hasExternalRefs = grant?.hasExternalRefs ?? snippetFeatures?.hasExternalRefs ?? false;
  const truncated = Boolean(grant?.truncated);

  useEffect(() => {
    onMetaChangeRef.current?.({ hasScripts, hasExternalRefs, truncated });
  }, [hasScripts, hasExternalRefs, truncated]);

  const showBanner =
    !hideBanner && (hasScripts || hasExternalRefs || mode === "interactive" || truncated);

  const targetWidth = HTML_VIEWPORT_WIDTHS[viewport];
  const availWidth = Math.max(0, stageWidth - 24);
  const scale =
    targetWidth && availWidth > 0 && availWidth < targetWidth
      ? Number((availWidth / targetWidth).toFixed(3))
      : 1;

  const iframeKey = grant
    ? `${grant.id}:${grant.mode}`
    : `${fileKey}:${mode}:${snippetSource?.length ?? 0}`;

  return (
    <div className={compact ? "html-preview is-compact" : "html-preview"}>
      {showBanner && (
        <div className="html-preview-banner">
          <div className="html-preview-banner-text">
            {mode === "interactive" ? (
              <span className="html-preview-status is-active">JavaScript active (sandboxed)</span>
            ) : hasScripts ? (
              <span className="html-preview-status">Scripts disabled</span>
            ) : null}
            {hasExternalRefs && (
              <span className="html-preview-note">External resources blocked</span>
            )}
            {grant?.truncated && (
              <span className="html-preview-note">Some folder assets omitted by limit</span>
            )}
          </div>
          <div className="html-preview-banner-actions">
            {mode === "static" && hasScripts && (
              <button
                type="button"
                className="html-preview-action"
                onClick={() => setMode("interactive")}
              >
                Run JavaScript
              </button>
            )}
            {mode === "interactive" && (
              <button
                type="button"
                className="html-preview-action is-stop"
                onClick={() => setMode("static")}
              >
                Stop
              </button>
            )}
          </div>
        </div>
      )}

      {targetWidth && (
        <div className="html-preview-meta">
          <span>
            {viewport[0].toUpperCase() + viewport.slice(1)} · {targetWidth}px
            {scale < 1 ? ` · ${Math.round(scale * 100)}%` : ""}
          </span>
        </div>
      )}

      <div className="html-preview-stage" ref={stageRef}>
        {loading && <div className="file-note">Loading preview…</div>}
        {error && <div className="file-note file-error">{error}</div>}
        {!loading && !error && (grant || srcdoc !== undefined) && (
          <div
            className={`html-preview-frame-shell${targetWidth ? " is-sized" : ""}`}
            style={
              targetWidth
                ? {
                    width: Math.round(targetWidth * scale),
                    height: "100%",
                  }
                : undefined
            }
          >
            <iframe
              key={iframeKey}
              title={title}
              sandbox={sandboxAttrFor(mode)}
              referrerPolicy="no-referrer"
              src={grant ? grant.url : undefined}
              srcDoc={grant ? undefined : srcdoc}
              className="html-preview-frame"
              style={
                targetWidth
                  ? {
                      width: targetWidth,
                      height: scale < 1 ? `${Math.round(100 / scale)}%` : "100%",
                      transform: scale < 1 ? `scale(${scale})` : undefined,
                      transformOrigin: "top left",
                    }
                  : undefined
              }
            />
          </div>
        )}
      </div>
    </div>
  );
}
