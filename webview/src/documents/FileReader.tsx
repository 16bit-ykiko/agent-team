import { AudioPlayer, ImagePreview, VideoPlayer } from "../media/MediaView";
import { HtmlPreview, type HtmlPreviewMeta } from "../media/HtmlPreview";
import type { HtmlPreviewMode } from "../media/htmlPreviewPolicy";
import { CodeView, languageFor, type FileView } from "../panels/CodeView";
import type { PickedLines } from "../panels/selection";
import { formatSize, utf8Length } from "../format";
import type { DocumentHeading } from "./DocumentOutline";
import { MarkdownDocument } from "./MarkdownDocument";
import {
  classifyDocument,
  type HtmlViewportPreset,
  type ReaderContext,
  type ReaderMode,
  type ReaderTarget,
} from "./documentTypes";

export function FileReader({
  context,
  view,
  target,
  mode,
  htmlMode = "static",
  onHtmlModeChange,
  onHtmlMetaChange,
  viewport = "responsive",
  revision = 0,
  initialScrollTop = 0,
  outlineOpen,
  onCloseOutline,
  onHeadingsChange,
  onPreviewUrl,
  onNavigate,
  onOpenLine,
  onScrollChange,
  resolveMedia,
  rawUrl,
  onPick,
}: {
  context: ReaderContext;
  view: Exclude<FileView, { kind: "dir" }>;
  target: ReaderTarget;
  mode: ReaderMode;
  htmlMode?: HtmlPreviewMode;
  onHtmlModeChange?: (mode: HtmlPreviewMode) => void;
  onHtmlMetaChange?: (meta: HtmlPreviewMeta) => void;
  viewport?: HtmlViewportPreset;
  revision?: number;
  initialScrollTop?: number;
  outlineOpen: boolean;
  onCloseOutline: () => void;
  onHeadingsChange?: (headings: readonly DocumentHeading[]) => void;
  onPreviewUrl?: (url: string | null) => void;
  onNavigate: (target: ReaderTarget) => void;
  onOpenLine: (line: number, endLine?: number) => void;
  onScrollChange?: (scrollTop: number) => void;
  resolveMedia: (src: string) => string | null;
  rawUrl: string;
  onPick?: (lines: PickedLines | null) => void;
}) {
  const filePath = view.path;
  const fileName = filePath.split("/").pop() ?? filePath;
  const docKind = view.kind === "text" ? classifyDocument(filePath) : "source";

  return (
    <>
      {view.kind === "text" &&
        (docKind === "markdown" && mode === "preview" ? (
          <MarkdownDocument
            path={filePath}
            content={view.content}
            fragment={target.fragment}
            initialScrollTop={initialScrollTop}
            outlineOpen={outlineOpen}
            onCloseOutline={onCloseOutline}
            onHeadingsChange={onHeadingsChange}
            onOpenFile={onNavigate}
            onOpenLine={onOpenLine}
            resolveMedia={resolveMedia}
            onScrollChange={onScrollChange}
          />
        ) : docKind === "html" && mode === "preview" ? (
          <HtmlPreview
            input={{
              kind: "file",
              context,
              path: target.path,
              fallbackSource: view.content,
              revision,
            }}
            mode={htmlMode}
            onModeChange={onHtmlModeChange}
            onMetaChange={onHtmlMetaChange}
            hideBanner
            viewport={viewport}
            title={fileName}
            onPreviewUrl={onPreviewUrl}
          />
        ) : (
          <CodeView
            content={view.content}
            lang={languageFor(filePath)}
            target={target}
            onPick={onPick}
          />
        ))}
      {view.kind === "text" && view.truncated && (
        <div className="file-note">
          Showing the first {formatSize(utf8Length(view.content))} of {formatSize(view.size)}.
        </div>
      )}
      {view.kind === "image" && (
        <div className="file-image">
          <ImagePreview
            rawUrl={rawUrl}
            alt={filePath}
            path={filePath}
            size={view.size}
            previewWidth={1200}
            showToolbar
          />
        </div>
      )}
      {view.kind === "video" && <VideoPlayer src={rawUrl} name={fileName} size={view.size} />}
      {view.kind === "audio" && <AudioPlayer src={rawUrl} name={fileName} size={view.size} />}
      {view.kind === "binary" && (
        <div className="file-note">
          Binary file · {formatSize(view.size)} ·{" "}
          <a href={rawUrl} target="_blank" rel="noopener noreferrer">
            open raw
          </a>
        </div>
      )}
    </>
  );
}
