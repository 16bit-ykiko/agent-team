import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { copyText } from "../chat/clipboard";
import type { FileRef } from "../chat/fileRef";
import { decodeMediaPath } from "../media/mediaUrl";
import { HTML_VIEWPORT_LABELS, type HtmlPreviewMode } from "../media/htmlPreviewPolicy";
import type { HtmlPreviewMeta } from "../media/HtmlPreview";
import { formatSize } from "../format";
import type { DocumentHeading } from "../documents/DocumentOutline";
import { FileReader } from "../documents/FileReader";
import { parentDirOf, resolveRelativePath } from "../documents/documentLinks";
import {
  classifyDocument,
  type HtmlViewportPreset,
  type ReaderContext,
  type ReaderTarget,
} from "../documents/documentTypes";
import { useDocumentNavigation } from "../documents/useDocumentNavigation";
import { CodeView, languageFor, type FileView } from "./CodeView";
import { FileIcon } from "./FileIcon";
import { FilesChangesPane } from "./FilesChangesPane";
import { Icon } from "./Icon";
import type { PickedLines } from "./selection";

export { CodeView, languageFor, type FileView };

// Lines picked out of a file or a diff, to ask about in the chat.
export interface CodeQuote extends PickedLines {
  path: string;
  lang: string | null;
}

type Load =
  | { loading: true; view?: FileView }
  | { error: string; path?: string; view?: FileView }
  | { view: FileView };

function parentOf(path: string): string {
  const trimmed = path.replace(/\/+$/, "");
  if (!trimmed.startsWith("/")) return trimmed === "." ? ".." : `${trimmed}/..`;
  return parentDirOf(trimmed);
}

// Within a root, the path from it: after the root picker, or after the
// root's own name when there is no picker.
function shownPath(path: string, root: FileRoot | undefined, picker: boolean): string {
  if (!root) return path;
  const rest = path.slice(root.path.length).replace(/^\//, "");
  if (picker) return rest || "/";
  const name = root.path.split("/").filter(Boolean).pop() ?? root.path;
  return rest ? `${name}/${rest}` : name;
}

function DirView({
  view,
  open,
}: {
  view: Extract<FileView, { kind: "dir" }>;
  open: (p: string) => void;
}) {
  return (
    <div className="dir-view">
      {view.entries.map((e) => (
        <button
          key={e.name}
          className={`dir-entry${e.dir ? " is-dir" : ""}`}
          onClick={() => open(`${view.path}/${e.name}`)}
        >
          <FileIcon name={e.name} dir={e.dir} />
          <span className="dir-entry-name">
            {e.name}
            {e.dir && <span className="dir-slash">/</span>}
          </span>
          {!e.dir && <span className="dir-entry-size">{formatSize(e.size)}</span>}
        </button>
      ))}
      {view.entries.length === 0 && <div className="file-note">Empty folder</div>}
      {view.truncated && <div className="file-note">Only the first entries are listed.</div>}
    </div>
  );
}

// A folder to start browsing from: the workspace's, or for a project each
// session's (the repository and its worktrees).
export interface FileRoot {
  label: string;
  path: string;
}

// Read-only preview of a file or folder, in the Files panel: code with line
// numbers (jumping to the referenced line), rendered markdown, sandboxed HTML,
// images, folder listings; and the branch's changes against its base, file by
// file. Lines selected in a file or a diff can be asked about in the chat.
export function FilesPanel({
  wsId,
  target,
  roots,
  onAsk,
  onOpen,
  changesOnly,
  openFile,
}: {
  wsId: string;
  target: FileRef;
  roots: FileRoot[];
  onAsk?: (quote: CodeQuote) => void;
  onOpen?: (ref: FileRef) => void;
  changesOnly?: boolean;
  openFile?: (path: string) => void;
}) {
  const nav = useDocumentNavigation(target);
  const ref = nav.current.target;
  const mode = nav.current.mode;
  const viewport = nav.current.viewport;

  const [load, setLoad] = useState<Load>({ loading: true });
  const [headings, setHeadings] = useState<readonly DocumentHeading[]>([]);
  const [outlineOpen, setOutlineOpen] = useState(false);
  const [htmlPreviewUrl, setHtmlPreviewUrl] = useState<string | null>(null);
  const [htmlMode, setHtmlMode] = useState<HtmlPreviewMode>("static");
  const [htmlMeta, setHtmlMeta] = useState<HtmlPreviewMeta>({
    hasScripts: false,
    hasExternalRefs: false,
    truncated: false,
  });
  const [copiedPath, setCopiedPath] = useState<string | null>(null);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
  const pathRef = useRef(ref.path);
  const lastFetchedPath = useRef<string | null>(null);

  const clearCopyTimer = useCallback(() => {
    if (copyTimer.current !== null) {
      clearTimeout(copyTimer.current);
      copyTimer.current = null;
    }
  }, []);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearCopyTimer();
    };
  }, [clearCopyTimer]);

  const [changesOn, setChangesOn] = useState(!!changesOnly);
  const [folded, setFolded] = useState<ReadonlySet<string>>(new Set());
  const fold = (folder: string) =>
    setFolded((c) => {
      const next = new Set(c);
      if (!next.delete(folder)) next.add(folder);
      return next;
    });
  const [picked, setPicked] = useState<PickedLines | null>(null);
  const pick = onAsk && setPicked;
  const askButton = (filePath: string, lang: string | null) =>
    onAsk &&
    picked && (
      <button
        className="fp-btn fp-ask"
        title="Ask about these lines in the chat"
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => {
          onAsk({ ...picked, path: filePath, lang });
          document.getSelection()?.removeAllRanges();
        }}
      >
        Ask · L{picked.from}
        {picked.to > picked.from && `–${picked.to}`}
      </button>
    );

  useEffect(() => {
    if (changesOnly) return;
    let cancelled = false;
    const isRefresh = lastFetchedPath.current === ref.path;
    lastFetchedPath.current = ref.path;
    setLoad((prev) =>
      isRefresh && "view" in prev && prev.view
        ? { loading: true, view: prev.view }
        : { loading: true },
    );
    const query = `ws=${encodeURIComponent(wsId)}&path=${encodeURIComponent(ref.path)}`;
    fetch(`api/file?${query}`)
      .then(async (res) => {
        const body = (await res.json()) as FileView & { error?: string };
        if (cancelled) return;
        setLoad((prev) =>
          res.ok
            ? { view: body }
            : {
                error: body.error ?? res.statusText,
                path: body.path,
                ...(isRefresh && prev.view && { view: prev.view }),
              },
        );
      })
      .catch((e: unknown) => {
        if (!cancelled) {
          setLoad((prev) => ({
            error: e instanceof Error ? e.message : String(e),
            ...(isRefresh && prev.view && { view: prev.view }),
          }));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [wsId, ref.path, changesOnly, nav.revision]);

  const view = load.view ?? null;
  const path = view?.path ?? ("path" in load && load.path ? load.path : ref.path);
  pathRef.current = path;

  useEffect(() => {
    clearCopyTimer();
    setCopiedPath(null);
  }, [path, clearCopyTimer]);

  useEffect(() => {
    setOutlineOpen(false);
    setHeadings([]);
    setHtmlPreviewUrl(null);
    setHtmlMode("static");
    setHtmlMeta({ hasScripts: false, hasExternalRefs: false, truncated: false });
  }, [ref.path]);

  const raw = `api/file/raw?ws=${encodeURIComponent(wsId)}&path=${encodeURIComponent(path)}`;
  const docKind = view?.kind === "text" ? classifyDocument(path) : "source";
  const isMarkdown = docKind === "markdown";
  const isHtml = docKind === "html";
  const isPreviewable = isMarkdown || isHtml;
  const isRefreshing = "loading" in load && Boolean(load.view);

  const go = useCallback(
    (next: ReaderTarget) => {
      nav.navigate(next);
      onOpen?.({ path: next.path, line: next.line, endLine: next.endLine });
    },
    [nav, onOpen],
  );
  const open = useCallback((p: string) => go({ path: p }), [go]);

  const viewRef = view?.ref;

  const noteRef = useCallback(
    (p: string): string => {
      if (!viewRef) return resolveRelativePath(parentOf(path), p);
      const notes = path.slice(0, path.length - viewRef.length + "notes".length);
      if (/^notes(\/|$)/.test(p)) return notes + p.slice("notes".length);
      return /^\.\.?\//.test(p) ? resolveRelativePath(parentOf(path), p) : p;
    },
    [path, viewRef],
  );

  const openTarget = useCallback(
    (next: ReaderTarget) => {
      go({
        ...next,
        path: viewRef ? noteRef(next.path) : resolveRelativePath(parentOf(path), next.path),
      });
    },
    [go, noteRef, path, viewRef],
  );

  const openLine = useCallback(
    (line: number, endLine?: number) => {
      nav.navigate({ path, line, ...(endLine && { endLine }) }, "source");
    },
    [nav, path],
  );

  const resolveMedia = useCallback(
    (src: string): string | null => {
      const decoded = decodeMediaPath(src);
      if (!decoded) return null;
      if (decoded.startsWith("uploads/") || decoded.startsWith("/uploads/")) {
        return decoded.replace(/^\/+/, "");
      }
      const resolved = viewRef ? noteRef(decoded) : resolveRelativePath(parentOf(path), decoded);
      return `api/file/raw?ws=${encodeURIComponent(wsId)}&path=${encodeURIComponent(resolved)}`;
    },
    [noteRef, path, viewRef, wsId],
  );

  const readerContext = useMemo<ReaderContext>(() => ({ kind: "workspace", wsId }), [wsId]);

  const root = roots
    .filter((r) => path === r.path || path.startsWith(r.path.endsWith("/") ? r.path : `${r.path}/`))
    .reduce<FileRoot | undefined>(
      (a, r) => (a && a.path.length >= r.path.length ? a : r),
      undefined,
    );

  if (changesOn) {
    return (
      <FilesChangesPane
        wsId={wsId}
        dir={root?.path ?? "."}
        rootLabel={root?.label}
        changesOnly={!!changesOnly}
        folded={folded}
        onToggleFold={fold}
        onExitChanges={() => setChangesOn(false)}
        onOpenChangedFile={(filePath) => {
          if (changesOnly) return openFile?.(filePath);
          setChangesOn(false);
          open(filePath);
        }}
        onPick={pick}
        renderAskButton={askButton}
      />
    );
  }

  return (
    <div className="files-panel">
      <div className="fp-bar">
        {(nav.canBack || nav.canForward) && (
          <>
            <button
              className="fp-btn fp-icon-btn"
              title="Back"
              aria-label="Back"
              disabled={!nav.canBack}
              onClick={nav.back}
            >
              <Icon name="chevronLeft" />
            </button>
            <button
              className="fp-btn fp-icon-btn"
              title="Forward"
              aria-label="Forward"
              disabled={!nav.canForward}
              onClick={nav.forward}
            >
              <Icon name="chevron" />
            </button>
          </>
        )}
        <button className="fp-btn fp-up" title="Parent folder" onClick={() => open(parentOf(path))}>
          <Icon name="up" />
        </button>
        {roots.length > 1 && (
          <select
            className="fp-roots"
            aria-label="Folder"
            value={root?.path ?? ""}
            onChange={(e) => open(e.target.value)}
          >
            {!root && <option value="">Elsewhere</option>}
            {roots.map((r) => (
              <option key={r.path} value={r.path}>
                {r.label}
              </option>
            ))}
          </select>
        )}
        <span className="fp-path" title={path}>
          <bdi>{shownPath(path, root, roots.length > 1)}</bdi>
        </span>
        {isMarkdown && mode === "preview" && headings.length > 0 && (
          <button
            className={`fp-btn fp-icon-btn${outlineOpen ? " is-active" : ""}`}
            title="Outline"
            aria-label="Outline"
            aria-pressed={outlineOpen}
            onClick={() => setOutlineOpen((v) => !v)}
          >
            <Icon name="outline" />
          </button>
        )}
        {isHtml && mode === "preview" && htmlMeta.hasScripts && (
          <button
            className={`fp-btn fp-js-btn${htmlMode === "interactive" ? " is-on" : ""}`}
            aria-pressed={htmlMode === "interactive"}
            title={
              htmlMode === "interactive"
                ? "JavaScript active in sandbox — click to disable"
                : "Run JavaScript in sandbox"
            }
            onClick={() => setHtmlMode((m) => (m === "interactive" ? "static" : "interactive"))}
          >
            {htmlMode === "interactive" ? "JS On" : "Run JS"}
          </button>
        )}
        {isHtml && mode === "preview" && (
          <select
            className="fp-viewport"
            aria-label="Viewport width"
            value={viewport}
            onChange={(e) => nav.setViewport(e.target.value as HtmlViewportPreset)}
          >
            {(Object.keys(HTML_VIEWPORT_LABELS) as HtmlViewportPreset[]).map((preset) => (
              <option key={preset} value={preset}>
                {HTML_VIEWPORT_LABELS[preset]}
              </option>
            ))}
          </select>
        )}
        {isHtml && mode === "preview" && htmlPreviewUrl && (
          <a
            className="fp-btn fp-icon-btn"
            href={htmlPreviewUrl}
            target="_blank"
            rel="noopener noreferrer"
            title="Open sandboxed preview in new tab"
            aria-label="Open preview in new tab"
          >
            <Icon name="external" />
          </a>
        )}
        {isPreviewable && (
          <button
            className="fp-btn"
            onClick={() => nav.setMode(mode === "source" ? "preview" : "source")}
          >
            {mode === "source" ? "Preview" : "Source"}
          </button>
        )}
        {view && view.kind !== "dir" && (
          <button
            className={`fp-btn fp-icon-btn${isRefreshing ? " is-spinning" : ""}`}
            title="Refresh"
            aria-label="Refresh"
            onClick={nav.refresh}
          >
            <Icon name="reload" />
          </button>
        )}
        <button
          className="fp-btn"
          title="Copy path"
          onClick={() => {
            const targetPath = path;
            void copyText(targetPath).then((ok) => {
              if (!ok || !mountedRef.current || pathRef.current !== targetPath) return;
              clearCopyTimer();
              setCopiedPath(targetPath);
              copyTimer.current = setTimeout(() => {
                copyTimer.current = null;
                setCopiedPath((cur) => (cur === targetPath ? null : cur));
              }, 1500);
            });
          }}
        >
          {copiedPath === path ? "Copied" : "Copy"}
        </button>
        {view && view.kind !== "dir" && (
          <a className="fp-btn" href={raw} target="_blank" rel="noopener noreferrer">
            Raw
          </a>
        )}
        <button
          className="fp-btn fp-toggle"
          title="Changes against the base branch"
          aria-pressed="false"
          onClick={() => setChangesOn(true)}
        >
          <Icon name="changes" />
        </button>
      </div>
      {"error" in load && view && <div className="bn-notice">{load.error}</div>}
      <div className="fp-body">
        {"loading" in load && !view && <div className="file-note">Loading…</div>}
        {"error" in load && !view && <div className="file-note file-error">{load.error}</div>}
        {view?.kind === "dir" && <DirView view={view} open={open} />}
        {view && view.kind !== "dir" && (
          <FileReader
            context={readerContext}
            view={view}
            target={ref}
            mode={mode}
            htmlMode={htmlMode}
            onHtmlModeChange={setHtmlMode}
            onHtmlMetaChange={setHtmlMeta}
            viewport={viewport}
            revision={nav.revision}
            initialScrollTop={nav.current.scrollTop}
            outlineOpen={outlineOpen}
            onCloseOutline={() => setOutlineOpen(false)}
            onHeadingsChange={setHeadings}
            onPreviewUrl={setHtmlPreviewUrl}
            onNavigate={openTarget}
            onOpenLine={openLine}
            onScrollChange={nav.saveScroll}
            resolveMedia={resolveMedia}
            rawUrl={raw}
            onPick={pick}
          />
        )}
      </div>
      {view?.kind === "text" && mode === "source" && askButton(path, languageFor(path))}
      {view?.kind === "text" && !isPreviewable && askButton(path, languageFor(path))}
    </div>
  );
}
