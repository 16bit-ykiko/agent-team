import { createContext, useContext, useState, type ComponentProps, type ReactNode } from "react";
import { CodeCard } from "./CodeCard";

// Prevents recursive infinite previewing when a markdown snippet contains
// another markdown snippet.
export const MarkdownPreviewDepthContext = createContext(0);

// Injected by markdown.tsx to avoid a circular static import between
// markdown.tsx, markdownElements.tsx, and MarkdownCodeBlock.tsx.
export const NestedMarkdownContext = createContext<((source: string) => ReactNode) | null>(null);

export function MarkdownCodeBlock({
  lang,
  source,
  preProps,
  children,
}: {
  lang: string;
  source: string;
  preProps?: ComponentProps<"pre">;
  children: ReactNode;
}) {
  const depth = useContext(MarkdownPreviewDepthContext);
  const renderNested = useContext(NestedMarkdownContext);
  const [mode, setMode] = useState<"source" | "preview">("preview");

  const canPreview = depth < 1 && renderNested !== null;
  const showingPreview = canPreview && mode === "preview";

  return (
    <CodeCard
      label={lang.toLowerCase()}
      lang={lang}
      source={source}
      className="markdown-code-card"
      actions={
        canPreview ? (
          <div className="code-card-seg" role="group" aria-label="Markdown view mode">
            <button
              type="button"
              className={`code-card-btn${showingPreview ? " active" : ""}`}
              aria-pressed={showingPreview}
              onClick={() => setMode("preview")}
            >
              Preview
            </button>
            <button
              type="button"
              className={`code-card-btn${!showingPreview ? " active" : ""}`}
              aria-pressed={!showingPreview}
              onClick={() => setMode("source")}
            >
              Source
            </button>
          </div>
        ) : undefined
      }
    >
      {showingPreview ? (
        <MarkdownPreviewDepthContext.Provider value={depth + 1}>
          <div className="md-prose md-card-preview">{renderNested(source)}</div>
        </MarkdownPreviewDepthContext.Provider>
      ) : (
        <pre
          {...preProps}
          className={
            preProps?.className ? `code-card-source ${preProps.className}` : "code-card-source"
          }
        >
          {children}
        </pre>
      )}
    </CodeCard>
  );
}
