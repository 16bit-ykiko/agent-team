import { useEffect, useRef, useState, type ComponentType } from "react";
import type { FileRef } from "../chat/fileRef";
import { MarkdownDocument } from "../documents/MarkdownDocument";
import { HtmlPreview } from "../media/HtmlPreview";
import { AudioPlayer, ImagePreview, VideoPlayer } from "../media/MediaView";
import { formatSize, utf8Length } from "../format";
import { CodeView, languageFor, type FileView } from "../panels/CodeView";
import { DiffView, type FileDiff } from "../panels/ChangesView";
import type { PickedLines } from "../panels/selection";
import {
  EXTERNAL_ROOT_ID,
  type CodeQuote,
  type DocumentViewerProps,
  type EditorTab,
  type FileRootDescriptor,
} from "./model";

export type { DocumentViewerProps };

export interface DocumentViewerOverrides {
  markdown?: ComponentType<DocumentViewerProps>;
  html?: ComponentType<DocumentViewerProps>;
}

type FileLoad = { loading: true } | { error: string; path?: string } | { view: FileView };
type DiffLoad = { loading: true } | { error: string } | { diff: FileDiff };

function parentOf(p: string): string {
  const trimmed = p.replace(/\/+$/, "");
  if (!trimmed.startsWith("/")) return trimmed === "." ? ".." : `${trimmed}/..`;
  const cut = trimmed.lastIndexOf("/");
  return cut <= 0 ? "/" : trimmed.slice(0, cut);
}

function resolveFrom(dir: string, ref: string): string {
  if (ref.startsWith("/") || ref.startsWith("~")) return ref;
  const parts = dir.split("/");
  for (const seg of ref.split("/")) {
    if (seg === "..") parts.pop();
    else if (seg && seg !== ".") parts.push(seg);
  }
  return parts.join("/") || "/";
}

function DefaultMarkdownViewer({
  document: doc,
  content = "",
  mode,
  onModeChange,
  onOpen,
  onAsk,
  resolvedPath,
  noteRefPath,
  targetLine,
  targetEndLine,
  jumpSeq,
  onPick,
}: DocumentViewerProps & {
  resolvedPath: string;
  noteRefPath?: string;
  targetLine?: number;
  targetEndLine?: number;
  jumpSeq?: number;
  onPick: (lines: PickedLines | null) => void;
}) {
  if (mode === "source") {
    return (
      <CodeView
        content={content}
        lang="markdown"
        target={{ path: resolvedPath, line: targetLine, endLine: targetEndLine }}
        jumpSeq={jumpSeq}
        onPick={onPick}
      />
    );
  }

  const noteRef = (p: string): string => {
    const notes = resolvedPath.slice(0, resolvedPath.length - noteRefPath!.length + "notes".length);
    if (/^notes(\/|$)/.test(p)) return notes + p.slice("notes".length);
    return /^\.\.?\//.test(p) ? resolveFrom(parentOf(resolvedPath), p) : p;
  };

  const resolveMedia = (src: string): string | null => {
    const clean = src.replace(/^file:\/\//i, "").trim();
    if (!clean || clean.startsWith("#")) return null;
    if (clean.startsWith("uploads/") || clean.startsWith("/uploads/")) {
      return clean.replace(/^\/+/, "");
    }
    const resolved = noteRefPath ? noteRef(clean) : resolveFrom(parentOf(resolvedPath), clean);
    return `api/file/raw?ws=${encodeURIComponent(doc.sourceWsId)}&path=${encodeURIComponent(resolved)}`;
  };

  void onAsk;
  return (
    <MarkdownDocument
      path={resolvedPath}
      content={content}
      outlineOpen={false}
      onCloseOutline={() => {}}
      onOpenFile={(target) => {
        const nextPath = noteRefPath
          ? noteRef(target.path)
          : resolveFrom(parentOf(resolvedPath), target.path);
        onOpen({ path: nextPath, line: target.line, endLine: target.endLine });
      }}
      onOpenLine={(line, endLine) => {
        onModeChange("source");
        onOpen({ path: resolvedPath, line, endLine });
      }}
      resolveMedia={resolveMedia}
    />
  );
}

function DefaultHtmlViewer({
  document: doc,
  content = "",
  mode,
  resolvedPath,
  targetLine,
  targetEndLine,
  jumpSeq,
  onPick,
}: DocumentViewerProps & {
  resolvedPath: string;
  targetLine?: number;
  targetEndLine?: number;
  jumpSeq?: number;
  onPick: (lines: PickedLines | null) => void;
}) {
  if (mode === "source") {
    return (
      <CodeView
        content={content}
        lang="xml"
        target={{ path: resolvedPath, line: targetLine, endLine: targetEndLine }}
        jumpSeq={jumpSeq}
        onPick={onPick}
      />
    );
  }
  return (
    <HtmlPreview
      input={{
        kind: "file",
        context: { kind: "workspace", wsId: doc.sourceWsId },
        path: resolvedPath,
        fallbackSource: content,
      }}
      title={doc.path}
    />
  );
}

export interface DocumentHostProps {
  wsId: string;
  tab: EditorTab;
  roots: FileRootDescriptor[];
  rootsApiSupported: boolean;
  diffRefreshSeq?: number;
  viewers?: DocumentViewerOverrides;
  onModeChange: (mode: EditorTab["mode"]) => void;
  onOpenRef: (sourceWsId: string, ref: FileRef) => void;
  onOpenLineFromDiff: (line: number) => void;
  onAsk: (quote: CodeQuote) => void;
  onResolvedPath?: (absPath: string) => void;
}

export function DocumentHost({
  wsId,
  tab,
  roots,
  rootsApiSupported,
  diffRefreshSeq = 0,
  viewers,
  onModeChange,
  onOpenRef,
  onOpenLineFromDiff,
  onAsk,
  onResolvedPath,
}: DocumentHostProps) {
  const [fileLoad, setFileLoad] = useState<FileLoad>({ loading: true });
  const [diffLoad, setDiffLoad] = useState<DiffLoad>({ loading: true });
  const [picked, setPicked] = useState<PickedLines | null>(null);
  const loadedFileKeyRef = useRef<string>("");
  const loadedDiffKeyRef = useRef<string>("");
  const onResolvedPathRef = useRef(onResolvedPath);
  onResolvedPathRef.current = onResolvedPath;

  const tabRoot = roots.find((r) => r.id === tab.document.rootId);
  const tabRootId = tabRoot?.id ?? null;
  const tabRootPath = tabRoot?.path ?? null;
  const isScoped =
    !tab.document.external && tab.document.rootId !== EXTERNAL_ROOT_ID && !!tabRootId;

  // Clear picked lines whenever active tab or view mode switches.
  useEffect(() => {
    setPicked(null);
  }, [tab.id, tab.mode]);

  // Load regular file / markdown / html / media document.
  useEffect(() => {
    if (tab.kind === "diff") return;
    let cancelled = false;
    const fileKey = `${wsId}:${tab.document.sourceWsId}:${tab.document.rootId}:${tab.document.path}:${tab.document.absPath ?? ""}:${tabRootPath ?? ""}`;
    if (loadedFileKeyRef.current !== fileKey) {
      setFileLoad({ loading: true });
    }

    const unscopedPath =
      isScoped && tabRootPath
        ? `${tabRootPath}/${tab.document.path}`
        : (tab.document.absPath ?? tab.document.path);
    const fetchUnscoped = () =>
      fetch(
        `api/file?ws=${encodeURIComponent(tab.document.sourceWsId)}&path=${encodeURIComponent(unscopedPath)}`,
      );

    const run = async () => {
      try {
        let res: Response;
        if (isScoped && rootsApiSupported) {
          res = await fetch(
            `api/file?ws=${encodeURIComponent(wsId)}&root=${encodeURIComponent(tab.document.rootId)}&path=${encodeURIComponent(tab.document.path)}`,
          );
          if (res.status === 404) res = await fetchUnscoped();
        } else {
          res = await fetchUnscoped();
        }
        const body = (await res.json()) as FileView & { error?: string };
        if (cancelled) return;
        loadedFileKeyRef.current = fileKey;
        if (res.ok) {
          setFileLoad({ view: body });
          onResolvedPathRef.current?.(body.path);
        } else {
          setFileLoad({ error: body.error ?? res.statusText, path: body.path });
        }
      } catch (e: unknown) {
        if (!cancelled) setFileLoad({ error: e instanceof Error ? e.message : String(e) });
      }
    };
    void run();

    return () => {
      cancelled = true;
    };
  }, [
    wsId,
    tab.kind,
    tab.document.rootId,
    tab.document.path,
    tab.document.absPath,
    tab.document.sourceWsId,
    tab.document.external,
    isScoped,
    tabRootPath,
    rootsApiSupported,
  ]);

  // Load diff document. Keep previously rendered diff mounted during background
  // refreshes of the same diff target to prevent flickering.
  useEffect(() => {
    if (tab.kind !== "diff") return;
    let cancelled = false;
    const comparison = tab.comparison ?? "branch";
    const diffKey = `${wsId}:${tab.document.sourceWsId}:${tab.document.rootId}:${tab.document.path}:${comparison}:${tab.oldPath ?? ""}:${tab.against ?? ""}:${tabRootPath ?? ""}`;
    if (loadedDiffKeyRef.current !== diffKey) {
      setDiffLoad({ loading: true });
    }

    const run = async () => {
      try {
        const q = new URLSearchParams({ path: tab.document.path });
        if (tab.oldPath) q.set("old", tab.oldPath);

        const fetchLegacy = () => {
          const lq = new URLSearchParams({
            ws: tab.document.sourceWsId || wsId,
            dir: tabRootPath ?? ".",
            path: tab.document.path,
            against: tab.against || "HEAD",
          });
          if (tab.oldPath) lq.set("old", tab.oldPath);
          if (comparison === "untracked") lq.set("untracked", "1");
          return fetch(`api/diff/file?${lq}`);
        };

        let res: Response;
        if (rootsApiSupported && tabRootId) {
          q.set("ws", wsId);
          q.set("root", tabRootId);
          q.set("scope", comparison);
          if (comparison === "branch" && tab.against) q.set("against", tab.against);
          res = await fetch(`api/diff/file?${q}`);
          if (res.status === 404 || res.status === 400) {
            res = await fetchLegacy();
          }
        } else {
          res = await fetchLegacy();
        }

        const body = (await res.json()) as FileDiff & { error?: string };
        if (cancelled) return;
        loadedDiffKeyRef.current = diffKey;
        setDiffLoad(res.ok ? { diff: body } : { error: body.error ?? res.statusText });
      } catch (e: unknown) {
        if (!cancelled) setDiffLoad({ error: e instanceof Error ? e.message : String(e) });
      }
    };
    void run();

    return () => {
      cancelled = true;
    };
  }, [
    wsId,
    tab.kind,
    tab.comparison,
    tab.document.rootId,
    tab.document.path,
    tab.document.sourceWsId,
    tab.oldPath,
    tab.against,
    tab.jumpSeq,
    diffRefreshSeq,
    tabRootId,
    tabRootPath,
    rootsApiSupported,
  ]);

  const askButton = (filePath: string, lang: string | null) =>
    picked && (
      <button
        type="button"
        className="fp-btn fp-ask"
        title="Ask about these lines in the chat"
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => {
          onAsk({
            ...picked,
            path: filePath,
            lang,
            rootLabel: tab.document.rootLabel,
            crossWorktree: tab.document.crossWorktree,
          });
          document.getSelection()?.removeAllRanges();
        }}
      >
        Ask · L{picked.from}
        {picked.to > picked.from && `–${picked.to}`}
      </button>
    );

  if (tab.kind === "diff") {
    const absPath =
      tab.document.absPath ??
      (tabRoot ? `${tabRoot.path}/${tab.document.path}` : tab.document.path);
    return (
      <div className="wb-doc-host">
        <div className="wb-doc-body">
          {"loading" in diffLoad && <div className="file-note">Loading…</div>}
          {"error" in diffLoad && <div className="file-note file-error">{diffLoad.error}</div>}
          {"diff" in diffLoad && (
            <DiffView
              diff={diffLoad.diff}
              lang={languageFor(tab.document.path)}
              onPick={setPicked}
              onOpenLine={onOpenLineFromDiff}
            />
          )}
        </div>
        {askButton(absPath, "diff")}
      </div>
    );
  }

  const view = "view" in fileLoad ? fileLoad.view : null;
  const resolvedPath =
    view?.path ??
    ("path" in fileLoad ? fileLoad.path : undefined) ??
    tab.document.absPath ??
    (tabRoot ? `${tabRoot.path}/${tab.document.path}` : tab.document.path);
  const rawUrl = `api/file/raw?ws=${encodeURIComponent(tab.document.sourceWsId)}&path=${encodeURIComponent(resolvedPath)}`;
  const lang = languageFor(resolvedPath);
  const isMarkdown = view?.kind === "text" && (tab.kind === "markdown" || lang === "markdown");
  const isHtml = view?.kind === "text" && tab.kind === "html";

  const viewerProps: DocumentViewerProps = {
    document: tab.document,
    content: view?.kind === "text" ? view.content : undefined,
    mode: tab.mode,
    readOnly: true,
    onModeChange,
    onOpen: (ref) => onOpenRef(tab.document.sourceWsId, ref),
    onAsk,
  };

  return (
    <div className="wb-doc-host">
      <div className="wb-doc-body">
        {"loading" in fileLoad && <div className="file-note">Loading…</div>}
        {"error" in fileLoad && <div className="file-note file-error">{fileLoad.error}</div>}
        {view?.kind === "dir" && (
          <div className="file-note">This path is a folder. Browse it in the left Explorer.</div>
        )}
        {view?.kind === "text" &&
          (isMarkdown ? (
            viewers?.markdown ? (
              <viewers.markdown {...viewerProps} />
            ) : (
              <DefaultMarkdownViewer
                {...viewerProps}
                resolvedPath={resolvedPath}
                noteRefPath={view.ref}
                targetLine={tab.line}
                targetEndLine={tab.endLine}
                jumpSeq={tab.jumpSeq}
                onPick={setPicked}
              />
            )
          ) : isHtml ? (
            viewers?.html ? (
              <viewers.html {...viewerProps} />
            ) : (
              <DefaultHtmlViewer
                {...viewerProps}
                resolvedPath={resolvedPath}
                targetLine={tab.line}
                targetEndLine={tab.endLine}
                jumpSeq={tab.jumpSeq}
                onPick={setPicked}
              />
            )
          ) : (
            <CodeView
              content={view.content}
              lang={lang}
              target={{ path: resolvedPath, line: tab.line, endLine: tab.endLine }}
              jumpSeq={tab.jumpSeq}
              onPick={setPicked}
            />
          ))}
        {view?.kind === "text" && view.truncated && (
          <div className="file-note">
            Showing the first {formatSize(utf8Length(view.content))} of {formatSize(view.size)}.
          </div>
        )}
        {view?.kind === "image" && (
          <div className="file-image">
            <ImagePreview
              rawUrl={rawUrl}
              alt={resolvedPath}
              path={resolvedPath}
              size={view.size}
              previewWidth={1200}
              showToolbar
            />
          </div>
        )}
        {view?.kind === "video" && (
          <VideoPlayer
            src={rawUrl}
            name={resolvedPath.split("/").pop() ?? resolvedPath}
            size={view.size}
          />
        )}
        {view?.kind === "audio" && (
          <AudioPlayer
            src={rawUrl}
            name={resolvedPath.split("/").pop() ?? resolvedPath}
            size={view.size}
          />
        )}
        {view?.kind === "binary" && (
          <div className="file-note">
            Binary file · {formatSize(view.size)} ·{" "}
            <a href={rawUrl} target="_blank" rel="noopener noreferrer">
              open raw
            </a>
          </div>
        )}
      </div>
      {view?.kind === "text" && askButton(resolvedPath, lang)}
    </div>
  );
}
