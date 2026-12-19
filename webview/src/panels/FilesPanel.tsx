import { useCallback, useEffect, useRef, useState } from "react";
import { copyText } from "../chat/clipboard";
import { MdBlock } from "../chat/markdown";
import { FileOpenContext, parseFileRef, type FileRef } from "../chat/fileRef";
import { AudioPlayer, ImagePreview, VideoPlayer } from "../media/MediaView";
import { MediaUrlContext } from "../media/mediaUrl";
import { formatSize, utf8Length } from "../format";
import { CodeView, languageFor, type FileView } from "./CodeView";
import { FileIcon } from "./FileIcon";
import { Icon } from "./Icon";
import {
  ChangeCount,
  ChangesList,
  changeTotals,
  DiffView,
  type ChangedFile,
  type Changes,
  type FileDiff,
} from "./ChangesView";
import type { PickedLines } from "./selection";

export { CodeView, languageFor, type FileView };

// Lines picked out of a file or a diff, to ask about in the chat.
export interface CodeQuote extends PickedLines {
  path: string;
  lang: string | null;
}

type Load = { loading: true } | { error: string; path?: string } | { view: FileView };
type Fetched<T> = { loading: true } | { error: string } | { value: T };

function fetchJson<T>(url: string, done: (r: Fetched<T>) => void): () => void {
  let cancelled = false;
  done({ loading: true });
  fetch(url)
    .then(async (res) => {
      const body = (await res.json()) as T & { error?: string };
      if (!cancelled) done(res.ok ? { value: body } : { error: body.error ?? res.statusText });
    })
    .catch((e: unknown) => {
      if (!cancelled) done({ error: e instanceof Error ? e.message : String(e) });
    });
  return () => {
    cancelled = true;
  };
}

function parentOf(path: string): string {
  const trimmed = path.replace(/\/+$/, "");
  // Not yet resolved by the server (still loading, or failed).
  if (!trimmed.startsWith("/")) return trimmed === "." ? ".." : `${trimmed}/..`;
  const cut = trimmed.lastIndexOf("/");
  return cut <= 0 ? "/" : trimmed.slice(0, cut);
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

// A reference found inside a previewed file, relative to that file's folder.
function resolveFrom(dir: string, ref: string): string {
  if (ref.startsWith("/") || ref.startsWith("~")) return ref;
  const parts = dir.split("/");
  for (const seg of ref.split("/")) {
    if (seg === "..") parts.pop();
    else if (seg && seg !== ".") parts.push(seg);
  }
  return parts.join("/") || "/";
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
// numbers (jumping to the referenced line), rendered markdown, images,
// folder listings; and the branch's changes against its base, file by
// file. Lines selected in a file or a diff can be asked about in the chat.
// Relative paths resolve against `wsId`'s folder; the parent remounts it
// (a new key) for each file opened from the chat.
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
  // Each path the reader opens within the panel.
  onOpen?: (ref: FileRef) => void;
  // Only the changes of `target`'s folder, a changed file opened elsewhere.
  changesOnly?: boolean;
  openFile?: (path: string) => void;
}) {
  const [ref, setRef] = useState(target);
  const [load, setLoad] = useState<Load>({ loading: true });
  // A line to show is a line of the source, not of the rendered page.
  const [source, setSource] = useState(!!target.line);
  const [copiedPath, setCopiedPath] = useState<string | null>(null);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
  const pathRef = useRef(ref.path);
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
  // The branch's changes, and the one whose diff is shown.
  const [changesOn, setChangesOn] = useState(!!changesOnly);
  const [changes, setChanges] = useState<Fetched<Changes>>({ loading: true });
  const [changed, setChanged] = useState<ChangedFile | null>(null);
  const [diff, setDiff] = useState<Fetched<FileDiff>>({ loading: true });
  const [folded, setFolded] = useState<ReadonlySet<string>>(new Set());
  const fold = (folder: string) =>
    setFolded((c) => {
      const next = new Set(c);
      if (!next.delete(folder)) next.add(folder);
      return next;
    });
  const [picked, setPicked] = useState<PickedLines | null>(null);
  const pick = onAsk && setPicked;
  const askButton = (path: string, lang: string | null) =>
    onAsk &&
    picked && (
      <button
        className="fp-btn fp-ask"
        title="Ask about these lines in the chat"
        // Keeps the selection: the click reads it.
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => {
          onAsk({ ...picked, path, lang });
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
    setLoad({ loading: true });
    const query = `ws=${encodeURIComponent(wsId)}&path=${encodeURIComponent(ref.path)}`;
    fetch(`api/file?${query}`)
      .then(async (res) => {
        const body = (await res.json()) as FileView & { error?: string };
        if (cancelled) return;
        setLoad(res.ok ? { view: body } : { error: body.error ?? res.statusText, path: body.path });
      })
      .catch((e: unknown) => {
        if (!cancelled) setLoad({ error: e instanceof Error ? e.message : String(e) });
      });
    return () => {
      cancelled = true;
    };
  }, [wsId, ref.path, changesOnly]);

  const view = "view" in load ? load.view : null;
  const path = view?.path ?? ("path" in load && load.path ? load.path : ref.path);
  pathRef.current = path;
  useEffect(() => {
    clearCopyTimer();
    setCopiedPath(null);
  }, [path, clearCopyTimer]);
  const raw = `api/file/raw?ws=${encodeURIComponent(wsId)}&path=${encodeURIComponent(path)}`;
  const isMarkdown = view?.kind === "text" && languageFor(path) === "markdown";
  const go = (next: FileRef) => {
    setSource(!!next.line);
    setRef(next);
    onOpen?.(next);
  };
  const open = (p: string) => go({ path: p });
  // A note reads paths as the board does: notes/... in the project's notes,
  // ./ and ../ from the note, the rest from the session's folder.
  const noteRef = (p: string): string => {
    const notes = path.slice(0, path.length - view!.ref!.length + "notes".length);
    if (/^notes(\/|$)/.test(p)) return notes + p.slice("notes".length);
    return /^\.\.?\//.test(p) ? resolveFrom(parentOf(path), p) : p;
  };
  const openRef = (r: string) => {
    const parsed = parseFileRef(r) ?? { path: r };
    go({
      ...parsed,
      path: view?.ref ? noteRef(parsed.path) : resolveFrom(parentOf(path), parsed.path),
    });
  };
  const resolveMedia = (src: string): string | null => {
    const clean = src.replace(/^file:\/\//i, "").trim();
    if (!clean || clean.startsWith("#")) return null;
    if (clean.startsWith("uploads/") || clean.startsWith("/uploads/")) {
      return clean.replace(/^\/+/, "");
    }
    const resolved = view?.ref ? noteRef(clean) : resolveFrom(parentOf(path), clean);
    return `api/file/raw?ws=${encodeURIComponent(wsId)}&path=${encodeURIComponent(resolved)}`;
  };
  // Worktrees usually live inside the repository: the deepest folder wins.
  const root = roots
    .filter((r) => path === r.path || path.startsWith(r.path.endsWith("/") ? r.path : `${r.path}/`))
    .reduce<FileRoot | undefined>(
      (a, r) => (a && a.path.length >= r.path.length ? a : r),
      undefined,
    );

  const dir = root?.path ?? ".";
  const repo = `ws=${encodeURIComponent(wsId)}&dir=${encodeURIComponent(dir)}`;
  useEffect(
    () => (changesOn ? fetchJson<Changes>(`api/diff?${repo}`, setChanges) : undefined),
    [changesOn, repo],
  );
  const against = "value" in changes ? changes.value.against : null;
  useEffect(() => {
    if (!changed || !against) return;
    const q = new URLSearchParams({ path: changed.path, against });
    if (changed.oldPath) q.set("old", changed.oldPath);
    if (changed.status === "untracked") q.set("untracked", "1");
    return fetchJson<FileDiff>(`api/diff/file?${repo}&${q}`, setDiff);
  }, [changed, against, repo]);
  const top = "value" in changes ? changes.value.top : dir;

  if (changesOn) {
    const shown = changed ? `${top}/${changed.path}` : top;
    return (
      <div className="files-panel">
        <div className="fp-bar">
          {(changed || !changesOnly) && (
            <button
              className="fp-btn fp-up"
              title={changed ? "All changes" : "Files"}
              onClick={() => (changed ? setChanged(null) : setChangesOn(false))}
            >
              <Icon name="up" />
            </button>
          )}
          <span className="fp-path" title={shown}>
            <bdi>{changed ? changed.path : changesOnly ? (root?.label ?? top) : "Changes"}</bdi>
          </span>
          {changed ? (
            <ChangeCount added={changed.added} removed={changed.removed} />
          ) : (
            "value" in changes && <ChangeCount {...changeTotals(changes.value.files)} />
          )}
          {changed && changed.status !== "deleted" && (
            <button
              className="fp-btn"
              title="Open the file"
              onClick={() => {
                if (changesOnly) return openFile?.(shown);
                setChangesOn(false);
                setChanged(null);
                open(shown);
              }}
            >
              Open
            </button>
          )}
          {!changesOnly && (
            <button
              className="fp-btn fp-toggle on"
              title="Back to the files"
              aria-pressed="true"
              onClick={() => {
                setChangesOn(false);
                setChanged(null);
              }}
            >
              <Icon name="changes" />
            </button>
          )}
        </div>
        <div className="fp-body">
          {!changed && "loading" in changes && <div className="file-note">Loading…</div>}
          {!changed && "error" in changes && (
            <div className="file-note file-error">{changes.error}</div>
          )}
          {!changed && "value" in changes && (
            <ChangesList changes={changes.value} open={setChanged} closed={folded} toggle={fold} />
          )}
          {changed && "loading" in diff && <div className="file-note">Loading…</div>}
          {changed && "error" in diff && <div className="file-note file-error">{diff.error}</div>}
          {changed && "value" in diff && (
            <DiffView diff={diff.value} lang={languageFor(changed.path)} onPick={pick} />
          )}
        </div>
        {changed && askButton(shown, "diff")}
      </div>
    );
  }

  return (
    <div className="files-panel">
      <div className="fp-bar">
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
        {isMarkdown && (
          <button className="fp-btn" onClick={() => setSource((v) => !v)}>
            {source ? "Preview" : "Source"}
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
      <div className="fp-body">
        {"loading" in load && <div className="file-note">Loading…</div>}
        {"error" in load && <div className="file-note file-error">{load.error}</div>}
        {view?.kind === "dir" && <DirView view={view} open={open} />}
        {view?.kind === "text" &&
          (isMarkdown && !source ? (
            <div className="file-markdown message-content">
              <FileOpenContext.Provider value={openRef}>
                <MediaUrlContext.Provider value={resolveMedia}>
                  <MdBlock>{view.content}</MdBlock>
                </MediaUrlContext.Provider>
              </FileOpenContext.Provider>
            </div>
          ) : (
            <CodeView content={view.content} lang={languageFor(path)} target={ref} onPick={pick} />
          ))}
        {view?.kind === "text" && view.truncated && (
          <div className="file-note">
            Showing the first {formatSize(utf8Length(view.content))} of {formatSize(view.size)}.
          </div>
        )}
        {view?.kind === "image" && (
          <div className="file-image">
            <ImagePreview
              rawUrl={raw}
              alt={path}
              path={path}
              size={view.size}
              previewWidth={1200}
              showToolbar
            />
          </div>
        )}
        {view?.kind === "video" && (
          <VideoPlayer src={raw} name={path.split("/").pop() ?? path} size={view.size} />
        )}
        {view?.kind === "audio" && (
          <AudioPlayer src={raw} name={path.split("/").pop() ?? path} size={view.size} />
        )}
        {view?.kind === "binary" && (
          <div className="file-note">
            Binary file · {formatSize(view.size)} ·{" "}
            <a href={raw} target="_blank" rel="noopener noreferrer">
              open raw
            </a>
          </div>
        )}
      </div>
      {view?.kind === "text" && askButton(path, languageFor(path))}
    </div>
  );
}
