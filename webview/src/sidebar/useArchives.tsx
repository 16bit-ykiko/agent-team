import { useEffect, useRef, useState, type ReactNode } from "react";
import type { Workspace } from "../state/useServer";
import { Icon } from "../panels/Icon";
import { formatRelative } from "../format";
import { archivedWorkspaces, type WorkspaceGroup } from "./groups";
import type { SidebarProps } from "./Sidebar";

export function useArchives(
  p: Pick<SidebarProps, "workspaces" | "projects" | "activeWsId" | "onSelect" | "onPurgeArchived">,
  groups: WorkspaceGroup[],
  now: number,
  deleteButton: (ws: Workspace) => ReactNode,
) {
  const archived = archivedWorkspaces(p.workspaces, p.projects);
  const activeIsArchived = archived.some((w) => w.id === p.activeWsId);
  const [archivedOverride, setArchivedOverride] = useState<boolean | null>(null);
  const showArchived = archivedOverride ?? activeIsArchived;

  const shelved = groups.filter((g) => g.project?.archivedAt);
  const activeInShelf = shelved.some((g) =>
    [...g.workspaces, ...g.archived].some((w) => w.id === p.activeWsId),
  );
  const [shelfOverride, setShelfOverride] = useState<boolean | null>(null);
  const showShelf = shelfOverride ?? activeInShelf;

  // Explicit per-group fold overrides so the user can always fold an archive
  // section even while viewing one of its archived sessions.
  const [archiveOverrides, setArchiveOverrides] = useState<Record<string, boolean>>({});

  // When switching *to* a different archived session, clear any explicit fold
  // override for its section once so it is revealed; afterwards the user can
  // freely fold or unfold it.
  const prevActiveIdRef = useRef<string | null>(p.activeWsId);
  useEffect(() => {
    if (prevActiveIdRef.current === p.activeWsId) return;
    prevActiveIdRef.current = p.activeWsId;
    if (!p.activeWsId) return;
    if (activeIsArchived) setArchivedOverride(null);
    if (activeInShelf) setShelfOverride(null);
    const holder = groups.find((g) => g.archived.some((w) => w.id === p.activeWsId));
    if (holder) {
      setArchiveOverrides((prev) => {
        if (prev[holder.key] !== false) return prev;
        const next = { ...prev };
        delete next[holder.key];
        return next;
      });
    }
  }, [p.activeWsId, activeIsArchived, activeInShelf, groups]);

  const toggleArchive = (key: string, currentOpen: boolean) =>
    setArchiveOverrides((prev) => ({ ...prev, [key]: !currentOpen }));

  const archivedItem = (ws: Workspace, folder: string | null) => {
    const active = ws.id === p.activeWsId;
    return (
      <div
        key={ws.id}
        className={`task-item task-item-archived${active ? " active" : ""}`}
        onClick={() => p.onSelect(ws.id)}
        title={folder ? `${ws.name} · ${ws.cwd}` : ws.name}
      >
        <span className="task-status-slot">
          <span className="task-status idle" aria-hidden="true">
            <Icon name="sessions" className="task-icon" />
          </span>
        </span>
        <div className="task-info">
          <div className="task-name">
            <span className="task-name-text">
              <span className="clip" title={folder ? `${ws.name} (${folder})` : ws.name}>
                {ws.name}
              </span>
            </span>
            <span className="task-age">
              {formatRelative(ws.lastMessageAt ?? ws.createdAt, now)}
            </span>
          </div>
        </div>
        <span className="task-hover">
          <span className="task-time">{formatRelative(ws.lastMessageAt ?? ws.createdAt, now)}</span>
          {deleteButton(ws)}
        </span>
      </div>
    );
  };

  // A group's archived sessions: starts open if it holds the active session,
  // but an explicit user click always toggles it freely.
  const archiveList = (g: WorkspaceGroup, list: Workspace[]) => {
    const containsActive = list.some((w) => w.id === p.activeWsId);
    const open = archiveOverrides[g.key] ?? containsActive;
    const root = g.project?.root;
    return (
      <>
        <div
          className="ws-archive-toggle"
          role="button"
          aria-expanded={open}
          onClick={() => toggleArchive(g.key, open)}
        >
          <span className={`explorer-caret${open ? " open" : ""}`} aria-hidden="true">
            ▸
          </span>
          <span>Archived</span>
          {open && <span className="ws-group-count">{list.length}</span>}
          {open && g.project && (
            <button
              type="button"
              className="ws-archived-purge"
              title={`Delete the archived sessions of ${g.label}`}
              onClick={(e) => {
                e.stopPropagation();
                p.onPurgeArchived(g.project!.id);
              }}
            >
              Clear
            </button>
          )}
        </div>
        {open && (
          <div className="ws-archive-items">
            {list.map((w) =>
              archivedItem(
                w,
                w.cwd === root ? null : (w.cwd.split("/").filter(Boolean).pop() ?? w.cwd),
              ),
            )}
          </div>
        )}
      </>
    );
  };

  const renderArchives = (renderGroup: (group: WorkspaceGroup, shelf: boolean) => ReactNode) => (
    <>
      {shelved.length > 0 && (
        <div className="ws-group ws-shelf">
          <div
            className="ws-group-header ws-archived-header"
            onClick={() => setShelfOverride(!showShelf)}
            title="Projects filed away. Their leads and history are still there."
          >
            <span className={`explorer-caret${showShelf ? " open" : ""}`} aria-hidden="true">
              ▸
            </span>
            <span className="ws-group-label">Archived projects</span>
            <span className="ws-group-count">{shelved.length}</span>
            <span className="ws-group-dot-slot" aria-hidden="true" />
          </div>
          {showShelf && (
            <div className="ws-shelf-items">{shelved.map((g) => renderGroup(g, true))}</div>
          )}
        </div>
      )}
      {archived.length > 0 && (
        <div className="ws-group ws-archived">
          <div
            className="ws-group-header ws-archived-header"
            onClick={() => setArchivedOverride(!showArchived)}
            title="Idle workspaces. History stays on disk; sending a message restores one."
          >
            <span className={`explorer-caret${showArchived ? " open" : ""}`} aria-hidden="true">
              ▸
            </span>
            <span className="ws-group-label">Archived</span>
            {showArchived && <span className="ws-group-count">{archived.length}</span>}
            {showArchived && (
              <button
                type="button"
                className="ws-archived-purge"
                title="Delete the archived workspaces that belong to no project"
                onClick={(e) => {
                  e.stopPropagation();
                  p.onPurgeArchived(null);
                }}
              >
                Clear
              </button>
            )}
            <span className="ws-group-dot-slot" aria-hidden="true" />
          </div>
          {showArchived && (
            <div className="ws-group-items">
              {archived.map((ws) => archivedItem(ws, ws.project))}
            </div>
          )}
        </div>
      )}
    </>
  );
  return { archiveList, renderArchives, hasArchived: archived.length > 0 };
}
