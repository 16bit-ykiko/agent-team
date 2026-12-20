import { useState, type ReactNode } from "react";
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
  const [archivedOpen, setArchivedOpen] = useState(false);
  const activeIsArchived = archived.some((w) => w.id === p.activeWsId);
  const showArchived = archivedOpen || activeIsArchived;
  const shelved = groups.filter((g) => g.project?.archivedAt);
  const [shelfOpen, setShelfOpen] = useState(false);
  const showShelf =
    shelfOpen ||
    shelved.some((g) => [...g.workspaces, ...g.archived].some((w) => w.id === p.activeWsId));
  // Groups whose archived sessions are unfolded.
  const [openArchives, setOpenArchives] = useState<ReadonlySet<string>>(new Set());
  const toggleArchive = (key: string) =>
    setOpenArchives((prev) => {
      const next = new Set(prev);
      if (!next.delete(key)) next.add(key);
      return next;
    });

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

  // A group's archived sessions, folded until asked for (or one is open).
  const archiveList = (g: WorkspaceGroup, list: Workspace[]) => {
    const open = openArchives.has(g.key) || list.some((w) => w.id === p.activeWsId);
    const root = g.project?.root;
    return (
      <>
        <div
          className="ws-archive-toggle"
          role="button"
          aria-expanded={open}
          onClick={() => toggleArchive(g.key)}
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
            onClick={() => setShelfOpen((v) => !v)}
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
            onClick={() => setArchivedOpen((v) => !v)}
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
