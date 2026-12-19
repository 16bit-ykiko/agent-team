import { useEffect, useState } from "react";
import { copyText } from "./clipboard";
import { MediaLightbox } from "../media/MediaLightbox";

type MermaidModule = typeof import("./mermaidRenderer");
let mermaidMod: MermaidModule | null = null;
let mermaidLoading: Promise<MermaidModule> | null = null;

export function loadMermaid(): Promise<MermaidModule> {
  mermaidLoading ??= import("./mermaidRenderer").then(
    (mod) => {
      mermaidMod = mod;
      return mod;
    },
    (e: unknown) => {
      // Offline, or a chunk gone after a redeploy: the next block retries.
      mermaidLoading = null;
      throw e;
    },
  );
  return mermaidLoading;
}

type RenderState =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "svg"; svg: string; forCode: string }
  | { kind: "error"; message: string; forCode: string };

export function MermaidBlock({ code, streaming = false }: { code: string; streaming?: boolean }) {
  const trimmed = code.trim();
  const [state, setState] = useState<RenderState>(() => {
    const hit = !streaming && trimmed ? mermaidMod?.cachedMermaidSvg(trimmed) : undefined;
    return hit ? { kind: "svg", svg: hit, forCode: trimmed } : { kind: "idle" };
  });
  const [showSource, setShowSource] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!trimmed) {
      setState({ kind: "idle" });
      return;
    }
    if (streaming) return;

    const cached = mermaidMod?.cachedMermaidSvg(trimmed);
    if (cached) {
      setState({ kind: "svg", svg: cached, forCode: trimmed });
      return;
    }

    let cancelled = false;
    setState((prev) =>
      prev.kind === "svg" && prev.forCode === trimmed ? prev : { kind: "loading" },
    );

    const timer = setTimeout(() => {
      void loadMermaid()
        .then((mod) => mod.renderMermaid(trimmed))
        .then(
          (svg) => {
            if (!cancelled) setState({ kind: "svg", svg, forCode: trimmed });
          },
          (e: unknown) => {
            if (!cancelled) {
              const message = e instanceof Error ? e.message : String(e);
              setState({ kind: "error", message, forCode: trimmed });
            }
          },
        );
    }, 60);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [trimmed, streaming]);

  const hasSvg = state.kind === "svg";
  const showingDiagram = hasSvg && !showSource && !streaming;

  return (
    <div className="mermaid-block" data-mermaid-source={code}>
      <div className="mermaid-bar">
        <span className="mermaid-label">
          mermaid
          {streaming && <span className="mermaid-status"> · streaming…</span>}
          {!streaming && state.kind === "loading" && (
            <span className="mermaid-status"> · rendering…</span>
          )}
          {!streaming && state.kind === "error" && (
            <span className="mermaid-status is-error" title={state.message}>
              {" "}
              · syntax error
            </span>
          )}
        </span>
        <div className="mermaid-actions">
          {hasSvg && !streaming && (
            <>
              <button
                type="button"
                className="mermaid-btn"
                onClick={() => setShowSource((v) => !v)}
              >
                {showSource ? "Diagram" : "Source"}
              </button>
              <button type="button" className="mermaid-btn" onClick={() => setExpanded(true)}>
                Expand
              </button>
            </>
          )}
          <button
            type="button"
            className="mermaid-btn"
            onClick={() => {
              void copyText(code).then((ok) => {
                if (!ok) return;
                setCopied(true);
                setTimeout(() => setCopied(false), 1500);
              });
            }}
          >
            {copied ? "Copied" : "Copy"}
          </button>
        </div>
      </div>

      {showingDiagram ? (
        <div
          className="mermaid-diagram"
          role="button"
          tabIndex={0}
          aria-label="Expand Mermaid diagram"
          onClick={() => setExpanded(true)}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              setExpanded(true);
            }
          }}
          dangerouslySetInnerHTML={{ __html: state.svg }}
        />
      ) : (
        <pre className="mermaid-source">
          <code>{code}</code>
        </pre>
      )}

      {!streaming && state.kind === "error" && (
        <div className="mermaid-error-note">{state.message}</div>
      )}

      {expanded && hasSvg && (
        <MediaLightbox
          item={{ kind: "svg", svg: state.svg, title: "Mermaid diagram" }}
          onClose={() => setExpanded(false)}
        />
      )}
    </div>
  );
}
