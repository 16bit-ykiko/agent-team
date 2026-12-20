import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import type {
  IssueModule,
  IssueModules,
  Objective,
  ObjectiveStatus,
  Project,
} from "../state/useServer";
import { IssueRefContext, ProsePathContext, type IssueRefs } from "../chat/markdown";
import { FileOpenContext, parseFileRef } from "../chat/fileRef";
import { Icon } from "../panels/Icon";
import { compareObjectives, isBroken, matches, relations, type BoardFilter } from "./board";
import {
  DEFAULT_ISSUE_FILTER,
  duplicateIds,
  isBrokenModule,
  isOpen,
  issueEntries,
  issueIdPattern,
  issueMatches,
  issuesByObjective,
  type IssueEntry,
  type IssueFilter,
} from "./issues";
import { IssueDetail, IssueList, IssueNav } from "./IssuesView";
import { NotesView, openInEditor, reachable, type BoardFile } from "./NotesView";
import type { ReaderTarget } from "../documents/documentTypes";
import { BoardNav } from "./BoardNav";
import { DependencyGraph } from "./DependencyGraph";
import { ObjectiveDetail } from "./ObjectiveDetail";
import { ObjectiveList } from "./ObjectiveList";
import { ProjectName } from "./ProjectNameEditor";
import { STATUSES, reveal, type SessionInfo } from "./boardShared";
import { inVSCode } from "../vscode";

export type { SessionInfo };

const NO_ISSUES: IssueEntry[] = [];
const NO_MODULES: IssueModules = [];

// The project's objectives on a page of their own: areas on the left, the
// objectives as cards or as a dependency graph in the middle, the selected
// one in full on the right, and the archive of finished ones; its issues
// the same way, a switch away. Read-only: the lead keeps the board, the
// user talks to it ("Ask the lead").
export const BoardPage = memo(function BoardPage({
  project,
  issues = NO_MODULES,
  sessions,
  initialObjectiveId = null,
  onClose,
  onOpenSession,
  onAskLead,
  onRename,
  onArchive,
  onDelete,
}: {
  project: Project;
  issues?: IssueModules;
  sessions: Map<string, SessionInfo>;
  initialObjectiveId?: string | null;
  onClose: () => void;
  onOpenSession: (workspaceId: string) => void;
  onAskLead: ((objectiveId: string) => void) | null;
  onRename: (name: string) => void;
  // File the project away (true) or bring it back (false).
  onArchive?: (archived: boolean) => void;
  onDelete: () => void;
}) {
  const [mode, setMode] = useState<"objectives" | "issues" | "notes">("objectives");
  const [noteFile, setNoteFile] = useState<BoardFile | null>(null);
  // Where the open file was opened from: closing it goes back there.
  const [fileFrom, setFileFrom] = useState<"objectives" | "issues" | null>(null);
  const modeRef = useRef(mode);
  modeRef.current = mode;
  // Bumped by every file opened and every step elsewhere: an answer from
  // VS Code that comes after the user moved on is dropped.
  const opening = useRef(0);
  // The details' scroll when a file was opened from them, to come back to.
  const returnScroll = useRef<number | null>(null);
  const [view, setView] = useState<"list" | "graph">("list");
  const initialObj = initialObjectiveId
    ? project.objectives.find((o): o is Objective => !isBroken(o) && o.id === initialObjectiveId)
    : undefined;
  const [filter, setFilter] = useState<BoardFilter>(() => ({
    area: null,
    statuses:
      initialObj && initialObj.status !== "active" && initialObj.status !== "later"
        ? ["active", "later", initialObj.status]
        : ["active", "later"],
    search: "",
    archive: Boolean(initialObj?.archived),
  }));
  const [selected, setSelected] = useState<string | null>(() => initialObj?.id ?? null);
  const [issueFilter, setIssueFilter] = useState<IssueFilter>(DEFAULT_ISSUE_FILTER);
  const [selectedIssue, setSelectedIssue] = useState<string | null>(null);
  useEffect(() => {
    opening.current++;
  }, [mode, selected, selectedIssue, noteFile]);
  const pageRef = useRef<HTMLDivElement>(null);
  const mainRef = useRef<HTMLElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const revealedInitial = useRef(false);
  useEffect(() => {
    if (!revealedInitial.current && initialObjectiveId) {
      revealedInitial.current = true;
      reveal(mainRef.current, initialObjectiveId);
    }
  }, [initialObjectiveId]);

  const objectives = useMemo(
    () => project.objectives.filter((o): o is Objective => !isBroken(o)),
    [project.objectives],
  );
  const broken = project.objectives.filter(isBroken);
  const rel = useMemo(() => relations(objectives), [objectives]);
  const shown = useMemo(
    () => objectives.filter((o) => matches(o, filter)).sort(compareObjectives),
    [objectives, filter],
  );
  const current = objectives.find((o) => o.id === selected) ?? null;
  const onBoard = objectives.filter((o) => !o.archived);
  const counts = Object.fromEntries(
    STATUSES.map((s) => [s, onBoard.filter((o) => o.status === s).length]),
  ) as Record<ObjectiveStatus, number>;
  const archivedCount = objectives.length - onBoard.length;

  const modules = useMemo(
    () => issues.filter((m): m is IssueModule => !isBrokenModule(m)),
    [issues],
  );
  const brokenModules = issues.filter(isBrokenModule);
  const duplicates = useMemo(() => duplicateIds(issues), [issues]);
  const entries = useMemo(() => issueEntries(issues), [issues]);
  const byObjective = useMemo(() => issuesByObjective(entries), [entries]);
  const shownIssues = useMemo(
    () => entries.filter((e) => issueMatches(e, issueFilter)),
    [entries, issueFilter],
  );
  const currentIssue = entries.find((e) => e.issue.id === selectedIssue) ?? null;
  const issueFilterRef = useRef(issueFilter);
  issueFilterRef.current = issueFilter;
  const openIssues = entries.filter(isOpen).length;
  const issueRefs = useMemo<IssueRefs | null>(() => {
    const pattern = issueIdPattern(entries.map((e) => e.issue.id));
    return pattern
      ? {
          pattern,
          open: (id) => {
            const e = entries.find((x) => x.issue.id === id);
            setMode("issues");
            setSelectedIssue(id);
            // One the filter hides is shown with the defaults and its state.
            if (e && !issueMatches(e, issueFilterRef.current)) {
              setIssueFilter({
                ...DEFAULT_ISSUE_FILTER,
                states: [...new Set([...DEFAULT_ISSUE_FILTER.states, e.issue.state])],
              });
            }
          },
        }
      : null;
  }, [entries]);
  const openObjective = (id: string) => {
    const o = objectives.find((x) => x.id === id);
    setMode("objectives");
    setSelected(id);
    // One the filter hides is shown: its archive or its status, all areas.
    if (o && !matches(o, filter)) {
      setFilter({
        area: null,
        statuses: [...new Set([...filter.statuses, o.status])],
        search: "",
        archive: !!o.archived,
      });
    }
  };
  const detail = mode === "objectives" ? current : mode === "issues" ? currentIssue : null;

  // A file the board names: in VS Code when the panel is open in VS Code's
  // own browser, else (or when VS Code is not there) in the notes view.
  const editor = useMemo(() => inVSCode(), []);
  const openNoteTarget = useCallback((target: ReaderTarget) => {
    setMode("notes");
    setNoteFile(target);
  }, []);
  const showFile = useCallback((ref: string, notice?: string) => {
    const from = modeRef.current;
    if (from !== "notes") {
      setFileFrom(from);
      returnScroll.current = pageRef.current?.querySelector(".bp-detail")?.scrollTop ?? null;
    }
    setMode("notes");
    setNoteFile({ ...(parseFileRef(ref) ?? { path: ref }), ...(notice && { notice }) });
  }, []);
  const openRef = useCallback(
    (ref: string) => {
      const n = ++opening.current;
      if (!editor) return showFile(ref);
      void openInEditor(project.id, parseFileRef(ref) ?? { path: ref }).then((why) => {
        if (why === null || n !== opening.current) return;
        showFile(ref, why && `${why}: the file is shown here instead.`);
      });
    },
    [editor, project.id, showFile],
  );
  const closeFile = () => {
    setNoteFile(null);
    if (fileFrom) setMode(fileFrom);
    else returnScroll.current = null;
    setFileFrom(null);
  };
  useLayoutEffect(() => {
    const detailEl = pageRef.current?.querySelector(".bp-detail");
    if (mode === "notes" || returnScroll.current === null || !detailEl) return;
    detailEl.scrollTop = returnScroll.current;
    returnScroll.current = null;
  }, [mode]);
  const choose = (m: typeof mode) => {
    setFileFrom(null);
    returnScroll.current = null;
    setMode(m);
  };
  const resolveFile = useCallback((path: string) => setNoteFile((f) => f && { ...f, path }), []);
  const accept = useCallback((path: string) => reachable(path, project.root), [project.root]);
  // Around the details and the notes: the issues and the files their text
  // names link.
  const links = (children: ReactNode) => (
    <IssueRefContext.Provider value={issueRefs}>
      <FileOpenContext.Provider value={openRef}>
        <ProsePathContext.Provider value={accept}>{children}</ProsePathContext.Provider>
      </FileOpenContext.Provider>
    </IssueRefContext.Provider>
  );

  // A selection whose objective is gone (deleted by the lead) is dropped, so
  // it neither swallows the next Escape nor comes back by itself.
  useEffect(() => {
    if (selected && !current) setSelected(null);
  }, [selected, current]);
  useEffect(() => {
    if (selectedIssue && !currentIssue) setSelectedIssue(null);
  }, [selectedIssue, currentIssue]);
  // So is the archive once its last objective is deleted: its filter goes
  // with it.
  useEffect(() => {
    if (filter.archive && archivedCount === 0) setFilter((f) => ({ ...f, archive: false }));
  }, [filter.archive, archivedCount]);

  // Focus moves into the page and goes back where it was on close.
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    const page = pageRef.current;
    page?.focus();
    return () => {
      if (document.activeElement === document.body || page?.contains(document.activeElement))
        opener?.focus?.();
    };
  }, []);

  // A new view starts at its top-left, unless it opens on a selection: the
  // list (whose effects run first) has brought that into view.
  const opensOn = useRef(false);
  opensOn.current =
    mode === "issues"
      ? shownIssues.some((e) => e.issue.id === selectedIssue)
      : shown.some((o) => o.id === selected);
  useEffect(() => {
    if (!opensOn.current) mainRef.current?.scrollTo?.(0, 0);
  }, [mode, view, filter.archive]);

  // Escape steps back: clears the search, then leaves the details, then the
  // page. Not while composing text, and not for a dialog over the page.
  const showIssues = mode === "issues";
  const showNotes = mode === "notes";
  const state = useRef({
    issues: showIssues,
    notes: showNotes,
    file: !!noteFile,
    closeFile,
    selected,
    search: filter.search,
    onClose,
  });
  state.current = {
    issues: showIssues,
    notes: showNotes,
    file: !!noteFile,
    closeFile,
    selected: showIssues ? selectedIssue : selected,
    search: showIssues ? issueFilter.search : filter.search,
    onClose,
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.isComposing || e.defaultPrevented) return;
      const target = e.target as Node | null;
      if (target instanceof Element && target.closest(".dialog-overlay")) return;
      const s = state.current;
      if (s.notes) {
        if (s.file) s.closeFile();
        else s.onClose();
      } else if (target === searchRef.current && s.search) {
        if (s.issues) setIssueFilter((f) => ({ ...f, search: "" }));
        else setFilter((f) => ({ ...f, search: "" }));
      } else if (s.selected) {
        if (s.issues) setSelectedIssue(null);
        else setSelected(null);
      } else {
        s.onClose();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  const toggleStatus = (s: ObjectiveStatus) =>
    setFilter((f) => ({
      ...f,
      statuses: f.statuses.includes(s) ? f.statuses.filter((x) => x !== s) : [...f.statuses, s],
    }));
  const inView = objectives.filter((o) => matches(o, { ...filter, area: null })).length;

  return (
    <div className="board-overlay" onClick={onClose}>
      <div
        ref={pageRef}
        className={`board-page${detail ? " has-detail" : ""}`}
        role="dialog"
        aria-modal="true"
        aria-label={`${project.name} objectives`}
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
      >
        <header className={`bp-head${showNotes ? " no-search" : ""}`}>
          <ProjectName name={project.name} onRename={onRename} />
          <div className="bp-views bp-modes" role="group" aria-label="Show">
            <button aria-pressed={mode === "objectives"} onClick={() => choose("objectives")}>
              Objectives
            </button>
            <button aria-pressed={showIssues} onClick={() => choose("issues")}>
              Issues{openIssues > 0 && <span className="bp-count">{openIssues}</span>}
            </button>
            <button aria-pressed={showNotes} onClick={() => choose("notes")}>
              Notes
            </button>
          </div>
          {!showNotes && (
            <span className="bp-summary">
              {showIssues
                ? `${entries.filter((e) => e.issue.state === "open").length} open · ${entries.filter((e) => e.issue.state === "decision").length} to decide · ${entries.filter((e) => e.issue.state === "accepted").length} accepted`
                : `${counts.active} active · ${counts.later} later · ${counts.done} done`}
            </span>
          )}
          {!showNotes && (
            <input
              ref={searchRef}
              className="bp-search"
              type="search"
              placeholder={showIssues ? "Search issues…" : "Search objectives…"}
              value={showIssues ? issueFilter.search : filter.search}
              onChange={(e) =>
                showIssues
                  ? setIssueFilter((f) => ({ ...f, search: e.target.value }))
                  : setFilter((f) => ({ ...f, search: e.target.value }))
              }
            />
          )}
          {mode === "objectives" && (
            <div className="bp-views" role="group" aria-label="View">
              <button aria-pressed={view === "list"} onClick={() => setView("list")}>
                List
              </button>
              <button aria-pressed={view === "graph"} onClick={() => setView("graph")}>
                Dependencies
              </button>
            </div>
          )}
          <button className="side-panel-btn bp-close" aria-label="Close" onClick={onClose}>
            <Icon name="close" />
          </button>
        </header>

        {showNotes ? (
          links(
            <NotesView
              project={project.id}
              file={noteFile}
              onOpen={(path) => {
                setFileFrom(null);
                returnScroll.current = null;
                setNoteFile({ path });
              }}
              onRef={openRef}
              onNavigateInternal={openNoteTarget}
              onResolve={resolveFile}
              onClose={closeFile}
            />,
          )
        ) : showIssues ? (
          <div className="bp-body">
            <IssueNav
              modules={modules}
              entries={entries}
              filter={issueFilter}
              onFilter={setIssueFilter}
            />
            <main className="bp-main" ref={mainRef}>
              {brokenModules.map((b) => (
                <div key={b.id} className="bp-broken">
                  <strong>{b.id}.toml</strong> cannot be read: {b.error}
                </div>
              ))}
              {duplicates.map((d) => (
                <div key={d.id} className="bp-broken">
                  <strong>{d.id}</strong> is in {d.modules.join(" and ")}
                  {d.modules.length === 1 ? " twice" : ""}: only the first is shown, and the agents
                  cannot change it until one is renamed.
                </div>
              ))}
              {entries.length === 0 ? (
                brokenModules.length === 0 && (
                  <div className="bp-empty">
                    No issues yet. The agents record the known defects here, each with its evidence
                    and the objectives that work on it, and delete one once its fix is merged.
                  </div>
                )
              ) : shownIssues.length === 0 ? (
                <div className="bp-empty">Nothing matches.</div>
              ) : (
                links(
                  <IssueList
                    shown={shownIssues}
                    grouped={issueFilter.module === null}
                    selected={selectedIssue}
                    onSelect={setSelectedIssue}
                  />,
                )
              )}
            </main>
            {currentIssue &&
              links(
                <IssueDetail
                  key={currentIssue.issue.id}
                  entry={currentIssue}
                  objectives={objectives}
                  onSelectObjective={openObjective}
                  onClose={() => setSelectedIssue(null)}
                />,
              )}
          </div>
        ) : (
          <div className="bp-body">
            <BoardNav
              objectives={objectives}
              filter={filter}
              counts={counts}
              inView={inView}
              archivedCount={archivedCount}
              projectArchived={Boolean(project.archivedAt)}
              onSelectArea={(area) => setFilter((f) => ({ ...f, area }))}
              onToggleStatus={toggleStatus}
              onToggleArchiveFilter={() => {
                setSelected(null);
                setFilter((f) => ({ ...f, archive: !f.archive }));
              }}
              onArchive={onArchive}
              onDelete={onDelete}
            />

            <main className="bp-main" ref={mainRef}>
              {!filter.archive &&
                broken.map((b) => (
                  <div key={b.id} className="bp-broken">
                    <strong>{b.id}.toml</strong> cannot be read: {b.error}
                  </div>
                ))}
              {objectives.length === 0 ? (
                broken.length === 0 && (
                  <div className="bp-empty">
                    No objectives yet. Tell the lead what you want done, put off or dropped; it
                    keeps the board.
                  </div>
                )
              ) : shown.length === 0 ? (
                <div className="bp-empty">
                  {filter.archive && !filter.search && !filter.area
                    ? "Nothing archived."
                    : "Nothing matches."}
                </div>
              ) : view === "list" || filter.archive ? (
                <ObjectiveList
                  objectives={shown}
                  rel={rel}
                  grouped={filter.area === null}
                  selected={selected}
                  sessions={sessions}
                  issues={byObjective}
                  onSelect={setSelected}
                />
              ) : (
                <DependencyGraph
                  objectives={shown}
                  rel={rel}
                  selected={selected}
                  onSelect={setSelected}
                />
              )}
            </main>

            {current &&
              links(
                <ObjectiveDetail
                  key={current.id}
                  objective={current}
                  all={objectives}
                  rel={rel.get(current.id)!}
                  sessions={sessions}
                  issues={byObjective.get(current.id) ?? NO_ISSUES}
                  onSelect={setSelected}
                  onClose={() => setSelected(null)}
                  onOpenSession={onOpenSession}
                  onOpenIssue={(id) => issueRefs?.open(id)}
                  onAskLead={onAskLead}
                />,
              )}
          </div>
        )}
      </div>
    </div>
  );
});
