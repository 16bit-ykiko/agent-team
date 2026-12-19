import { useEffect, useState, type ReactNode } from "react";
import { languageFor } from "./CodeView";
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

export function FilesChangesPane({
  wsId,
  dir,
  rootLabel,
  changesOnly,
  folded,
  onToggleFold,
  onExitChanges,
  onOpenChangedFile,
  onPick,
  renderAskButton,
}: {
  wsId: string;
  dir: string;
  rootLabel?: string;
  changesOnly: boolean;
  folded: ReadonlySet<string>;
  onToggleFold: (folder: string) => void;
  onExitChanges: () => void;
  onOpenChangedFile: (path: string) => void;
  onPick?: (lines: PickedLines | null) => void;
  renderAskButton: (path: string, lang: string | null) => ReactNode;
}) {
  const [changes, setChanges] = useState<Fetched<Changes>>({ loading: true });
  const [changed, setChanged] = useState<ChangedFile | null>(null);
  const [diff, setDiff] = useState<Fetched<FileDiff>>({ loading: true });

  const repo = `ws=${encodeURIComponent(wsId)}&dir=${encodeURIComponent(dir)}`;
  useEffect(() => fetchJson<Changes>(`api/diff?${repo}`, setChanges), [repo]);
  const against = "value" in changes ? changes.value.against : null;
  useEffect(() => {
    if (!changed || !against) return;
    const q = new URLSearchParams({ path: changed.path, against });
    if (changed.oldPath) q.set("old", changed.oldPath);
    if (changed.status === "untracked") q.set("untracked", "1");
    return fetchJson<FileDiff>(`api/diff/file?${repo}&${q}`, setDiff);
  }, [changed, against, repo]);

  const top = "value" in changes ? changes.value.top : dir;
  const shown = changed ? `${top}/${changed.path}` : top;

  return (
    <div className="files-panel">
      <div className="fp-bar">
        {(changed || !changesOnly) && (
          <button
            className="fp-btn fp-up"
            title={changed ? "All changes" : "Files"}
            onClick={() => (changed ? setChanged(null) : onExitChanges())}
          >
            <Icon name="up" />
          </button>
        )}
        <span className="fp-path" title={shown}>
          <bdi>{changed ? changed.path : changesOnly ? (rootLabel ?? top) : "Changes"}</bdi>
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
              setChanged(null);
              onOpenChangedFile(shown);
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
              setChanged(null);
              onExitChanges();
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
          <ChangesList
            changes={changes.value}
            open={setChanged}
            closed={folded}
            toggle={onToggleFold}
          />
        )}
        {changed && "loading" in diff && <div className="file-note">Loading…</div>}
        {changed && "error" in diff && <div className="file-note file-error">{diff.error}</div>}
        {changed && "value" in diff && (
          <DiffView diff={diff.value} lang={languageFor(changed.path)} onPick={onPick} />
        )}
      </div>
      {changed && renderAskButton(shown, "diff")}
    </div>
  );
}
