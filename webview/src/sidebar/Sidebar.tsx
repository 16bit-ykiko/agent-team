import { memo, useState, type ReactNode, type Ref } from "react";
import type { Workspace, Project, SystemStatus, SearchHit } from "../state/useServer";
import { groupWorkspaces, isGroupExpanded, type WorkspaceGroup } from "./groups";
import { isAgentActive } from "../workspace/agents";
import { Icon } from "../panels/Icon";
import { DEFAULT_BRANCH } from "../panels/scope";
import { formatRelative } from "../format";
import { SystemStatusPanel, footerDensityFor } from "./SystemStatusPanel";
import { useArchives } from "./useArchives";
import { RoleTag } from "../workspace/RoleTag";
import { NameInput } from "../project/NameInput";

function gitTitle(git: { dirty: number; ahead: number; behind: number }): string {
  const parts: string[] = [];
  if (git.dirty) parts.push(`${git.dirty} changed file${git.dirty === 1 ? "" : "s"}`);
  if (git.ahead) parts.push(`${git.ahead} ahead`);
  if (git.behind) parts.push(`${git.behind} behind`);
  return parts.length ? parts.join(", ") : "clean";
}

export interface SidebarProps {
  workspaces: Workspace[];
  projects?: Project[];
  activeWsId: string | null;
  connected: boolean;
  groupOverrides: Record<string, boolean>;
  finishedStatus: Record<string, "done" | "failed">;
  searchQuery: string;
  searchHits: SearchHit[] | null;
  systemStatus: SystemStatus | null;
  accounts: string[];
  defaultAccount: string | null;
  sidebarWidth?: number;
  statusOpen?: boolean;
  statusButtonRef?: Ref<HTMLButtonElement>;
  onOpenStatus?: () => void;
  previewCount?: number;
  previewActive?: boolean;
  previewPending?: boolean;
  previewsOpen?: boolean;
  previewButtonRef?: Ref<HTMLButtonElement>;
  onOpenPreviews?: () => void;
  workspacePreviews?: Map<string, { id: string; label: string; branch: string; active: boolean }>;
  onOpenWorkspacePreview?: (previewId: string, wsId: string) => void;
  now?: number;
  onSelect: (wsId: string) => void;
  onDelete: (wsId: string) => void;
  // The × on a project's lead deletes the project (after confirming).
  onDeleteProject?: (projectId: string) => void;
  onToggleGroup: (key: string, expanded: boolean) => void;
  onSearchChange: (q: string) => void;
  onJump: (wsId: string, msgId: string) => void;
  onCreate: () => void;
  // Create a workspace in a group's folder (the "+" on the group header).
  onCreateIn: (cwd: string) => void;
  onReplayDemo: () => void;
  // Save a layout snapshot on the server (see debugSnapshot.ts).
  onDebugSnapshot: () => void;
  // One project's archived sessions, or (null) those in no project.
  onPurgeArchived: (projectId: string | null) => void;
  onArchiveProject?: (projectId: string) => void;
  onRenameProject?: (projectId: string, name: string) => void;
  onRestoreProject?: (projectId: string) => void;
  onSetDefaultAccount: (account: string | null) => void;
  // Inline files/changes workbench drawer rendered inside the active session card.
  renderActiveWorkspace?: (ws: Workspace) => ReactNode;
}

export const Sidebar = memo(function Sidebar(p: SidebarProps) {
  const now = p.now ?? Date.now();
  const known = new Set((p.projects ?? []).map((pr) => pr.id));
  // A lead takes its project with it; one whose project is unknown (its
  // project.json unreadable) is just a workspace.
  const deleteButton = (ws: Workspace) => {
    const link = ws.projectLink;
    const project = link?.role === "lead" && known.has(link.projectId) ? link.projectId : null;
    return (
      <button
        className="task-delete"
        title={project ? "Delete project" : "Delete"}
        onClick={(e) => {
          e.stopPropagation();
          if (project && p.onDeleteProject) p.onDeleteProject(project);
          else p.onDelete(ws.id);
        }}
      >
        <Icon name="close" />
      </button>
    );
  };
  const groups = groupWorkspaces(p.workspaces, p.projects);
  const live = groups.filter((g) => !g.project?.archivedAt);
  const { archiveList, renderArchives, hasArchived } = useArchives(p, groups, now, deleteButton);
  // The project whose name is being edited.
  const [renaming, setRenaming] = useState<string | null>(null);
  // A folder's group or a project's (its row is its lead), with its archived
  // sessions folded under it; `shelf` for an archived project's.
  const renderGroup = (g: WorkspaceGroup, shelf = false) => {
    const expanded = isGroupExpanded(
      g,
      p.groupOverrides,
      now,
      [...g.workspaces, ...g.archived].some((w) => w.id === p.activeWsId),
    );
    const toggle = () => p.onToggleGroup(g.key, !expanded);
    // A project's own row is its lead, archived with it or not: it opens the
    // lead, which is not listed again under it; the arrow folds the sessions
    // it started.
    const lead = g.project
      ? [...g.workspaces, ...g.archived].find((w) => w.projectLink?.role === "lead")
      : undefined;
    const items = g.workspaces.filter((w) => w !== lead);
    const past = g.archived.filter((w) => w !== lead);
    const leadUnread = lead?.unread ?? 0;
    const hasContent = items.length > 0 || past.length > 0;
    // A project of archived sessions only (its lead archived too) has no live one.
    const git = (g.workspaces[0] ?? g.archived[0])?.git;
    // The group of the open session: on touch only its row offers a new one.
    const current = [...g.workspaces, ...g.archived].some((w) => w.id === p.activeWsId);
    const leadActive = !!lead && lead.id === p.activeWsId;
    const leadInline =
      leadActive && lead && p.renderActiveWorkspace ? p.renderActiveWorkspace(lead) : null;
    const headerRow = (
      <div
        className={`ws-group-header${g.project ? " ws-group-project" : ""}${leadActive ? " active" : ""}${current ? " current" : ""}`}
        title={lead ? `Open the lead of ${g.label}` : (g.project?.root ?? g.key)}
        onClick={() => (lead ? p.onSelect(lead.id) : toggle())}
      >
        {lead && !hasContent ? (
          // Nothing to fold: an empty slot keeps the name in line.
          <span className="events-toggle" />
        ) : lead ? (
          <button
            className="events-toggle ws-group-toggle"
            aria-label={expanded ? `Fold ${g.label}` : `Unfold ${g.label}`}
            aria-expanded={expanded}
            onClick={(e) => {
              e.stopPropagation();
              toggle();
            }}
          >
            {expanded ? "▾" : "▸"}
          </button>
        ) : (
          <span className="events-toggle">{expanded ? "▾" : "▸"}</span>
        )}
        {g.project && renaming === g.project.id ? (
          <NameInput
            name={g.label}
            label="Project name"
            className="ws-group-rename"
            onDone={(name) => {
              setRenaming(null);
              if (name) p.onRenameProject?.(g.project!.id, name);
            }}
          />
        ) : (
          <span
            className="ws-group-label"
            {...(g.project &&
              p.onRenameProject && {
                title: "Double-click to rename",
                onDoubleClick: (e: React.MouseEvent) => {
                  e.stopPropagation();
                  setRenaming(g.project!.id);
                },
              })}
          >
            {g.label}
          </span>
        )}
        {leadUnread > 0 && lead!.id !== p.activeWsId && (
          <span className="unread-badge">{leadUnread}</span>
        )}
        {git?.branch && !DEFAULT_BRANCH.test(git.branch) && (
          <span className="ws-group-branch" title={gitTitle(git)}>
            {git.branch}
          </span>
        )}
        <button
          className="ws-group-add"
          title={g.project ? `New session in ${g.project.name}` : `New workspace in ${g.key}`}
          onClick={(e) => {
            e.stopPropagation();
            p.onCreateIn(g.project?.root ?? g.key);
          }}
        >
          <Icon name="plus" />
        </button>
        {!expanded && items.length > 0 && <span className="ws-group-count">{items.length}</span>}
        {g.running && <span className="streaming-dot" />}
        {!shelf && g.project && p.onArchiveProject && (
          <button
            className="ws-group-pill ws-group-archive"
            title={`Archive ${g.label} with its sessions`}
            onClick={(e) => {
              e.stopPropagation();
              p.onArchiveProject!(g.project!.id);
            }}
          >
            Archive
          </button>
        )}
        {shelf && g.project && p.onRestoreProject && (
          <button
            className="ws-group-pill"
            title={`Bring ${g.label} back among the projects`}
            onClick={(e) => {
              e.stopPropagation();
              p.onRestoreProject!(g.project!.id);
            }}
          >
            Restore
          </button>
        )}
        {lead &&
          (() => {
            const lp = p.workspacePreviews?.get(lead.id);
            if (!lp || !p.onOpenWorkspacePreview) return null;
            return (
              <button
                type="button"
                className={`task-preview-btn ws-group-preview${lp.active ? " is-active" : ""}`}
                title={`Open preview · ${lp.branch || lp.label}`}
                aria-label={`Open preview for ${g.label}`}
                onClick={(e) => {
                  e.stopPropagation();
                  p.onOpenWorkspacePreview!(lp.id, lead.id);
                }}
              >
                <Icon name="preview" />
              </button>
            );
          })()}
        {lead && deleteButton(lead)}
      </div>
    );
    return (
      <div key={g.key} className="ws-group">
        {leadInline ? (
          <div className="ws-active-card ws-active-card-lead">
            {headerRow}
            {leadInline}
          </div>
        ) : (
          headerRow
        )}
        {expanded && hasContent && (
          <div className="ws-group-items">
            {items.map((ws) => {
              const active = ws.id === p.activeWsId;
              const running = ws.agents.some(isAgentActive);
              const unread = ws.unread ?? 0;
              const awaits = ws.awaitsUser && !running && !active;
              const wp = p.workspacePreviews?.get(ws.id);
              const inlineWorkspace =
                active && p.renderActiveWorkspace ? p.renderActiveWorkspace(ws) : null;
              const row = (
                <div
                  key={inlineWorkspace ? undefined : ws.id}
                  className={`task-item ${active ? "active" : ""}${running ? " task-item-active" : ""}${wp ? " has-preview" : ""}`}
                  onClick={() => p.onSelect(ws.id)}
                >
                  <div
                    className={`task-status ${running ? "running" : (p.finishedStatus[ws.id] ?? "idle")}`}
                  />
                  <div className="task-info">
                    <div className="task-name">
                      <span className="task-name-text">
                        <RoleTag link={ws.projectLink} />
                        <span className="clip" title={ws.name}>
                          {ws.name}
                        </span>
                        {awaits && (
                          <span className="awaits-tag" title="Waiting for your reply">
                            your turn
                          </span>
                        )}
                        {unread > 0 && !active && <span className="unread-badge">{unread}</span>}
                      </span>
                    </div>
                  </div>
                  <span className="task-hover">
                    <span className="task-time">
                      {formatRelative(ws.lastMessageAt ?? ws.createdAt, now)}
                    </span>
                    {deleteButton(ws)}
                  </span>
                  {wp && p.onOpenWorkspacePreview && (
                    <button
                      type="button"
                      className={`task-preview-btn${wp.active ? " is-active" : ""}`}
                      title={`Open preview · ${wp.branch || wp.label}`}
                      aria-label={`Open preview for ${ws.name}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        p.onOpenWorkspacePreview!(wp.id, ws.id);
                      }}
                    >
                      <Icon name="preview" />
                    </button>
                  )}
                </div>
              );
              if (!inlineWorkspace) return row;
              return (
                <div key={ws.id} className="ws-active-card">
                  {row}
                  {inlineWorkspace}
                </div>
              );
            })}
            {past.length > 0 && archiveList(g, past)}
          </div>
        )}
      </div>
    );
  };

  return (
    <>
      <div className="sidebar-header">
        <span className="sidebar-title">
          Workspaces {!p.connected && <span className="disconnected">offline</span>}
        </span>
        <span className="sidebar-actions">
          <button
            title="Replay rendering demo (synthetic events for visual review)"
            onClick={p.onReplayDemo}
          >
            <Icon name="play" />
          </button>
          <button title="New workspace" onClick={p.onCreate}>
            <Icon name="plus" />
          </button>
          <button
            className="sidebar-debug"
            title="Save a layout debug snapshot (viewport, geometry, DOM) on the server"
            onClick={p.onDebugSnapshot}
          >
            <Icon name="snapshot" />
          </button>
        </span>
      </div>
      <div className="search-bar">
        <input
          type="text"
          value={p.searchQuery}
          onChange={(e) => p.onSearchChange(e.target.value)}
          placeholder="Search messages…"
          autoComplete="off"
        />
        {p.searchQuery && (
          <button className="search-clear" onClick={() => p.onSearchChange("")}>
            ×
          </button>
        )}
      </div>
      {p.searchQuery.trim() ? (
        <div className="search-results">
          {p.searchHits === null ? (
            <div className="search-empty">Searching…</div>
          ) : p.searchHits.length === 0 ? (
            <div className="search-empty">No results</div>
          ) : (
            p.searchHits.map((r, i) => (
              <div
                key={i}
                className="search-result-item"
                onClick={() => p.onJump(r.workspaceId, r.messageId)}
              >
                <div className="search-result-ws">{r.workspaceName}</div>
                <div className="search-result-snippet">{r.snippet}</div>
                <div className="search-result-time">
                  {new Date(r.timestamp).toLocaleString([], {
                    month: "short",
                    day: "numeric",
                    hour: "2-digit",
                    minute: "2-digit",
                  })}
                </div>
              </div>
            ))
          )}
        </div>
      ) : (
        <div className="task-list">
          {groups.length === 0 && !hasArchived && (
            <div className="sidebar-empty">No workspaces yet</div>
          )}
          {live.map((g) => renderGroup(g))}
          {renderArchives(renderGroup)}
        </div>
      )}
      <SystemStatusPanel
        status={p.systemStatus}
        connected={p.connected}
        accounts={p.accounts}
        defaultAccount={p.defaultAccount}
        now={p.now}
        density={footerDensityFor(p.sidebarWidth ?? 260)}
        statusOpen={p.statusOpen}
        statusButtonRef={p.statusButtonRef}
        onOpenStatus={p.onOpenStatus}
        previewCount={p.previewCount}
        previewActive={p.previewActive}
        previewPending={p.previewPending}
        previewsOpen={p.previewsOpen}
        previewButtonRef={p.previewButtonRef}
        onOpenPreviews={p.onOpenPreviews}
      />
    </>
  );
});
