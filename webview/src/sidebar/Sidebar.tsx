import {
  memo,
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type Ref,
} from "react";
import type { Workspace, Project, SystemStatus, SearchHit } from "../state/useServer";
import { groupWorkspaces, isGroupExpanded, type WorkspaceGroup } from "./groups";
import { isAgentActive } from "../workspace/agents";
import { Icon } from "../panels/Icon";
import { formatRelative } from "../format";
import { SystemStatusPanel, footerDensityFor } from "./SystemStatusPanel";
import { useArchives } from "./useArchives";
import { RoleTag } from "../workspace/RoleTag";
import { NameInput } from "../project/NameInput";

export interface SidebarFilesPaneConfig {
  workspacesExpanded: boolean;
  filesExpanded: boolean;
  filesRatio: number;
  filesDocked: boolean;
  isPhone?: boolean;
  onToggleWorkspaces: () => void;
  onFilesRatioChange: (ratio: number, opts?: { collapsed?: boolean }) => void;
  onFilesDockedChange: (docked: boolean) => void;
  onResetFilesRatio: () => void;
  filesPane: ReactNode;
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
  // Deleting a project's lead deletes the project (after confirming).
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
  // Optional bottom collapsible Files pane with draggable horizontal sash.
  panes?: SidebarFilesPaneConfig;
}

export const Sidebar = memo(function Sidebar(p: SidebarProps) {
  const now = p.now ?? Date.now();
  const known = new Set((p.projects ?? []).map((pr) => pr.id));
  const panesRef = useRef<HTMLDivElement>(null);
  const wsPaneRef = useRef<HTMLElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);

  const [searchOpen, setSearchOpen] = useState(false);
  const [headerMenuOpen, setHeaderMenuOpen] = useState(false);
  const [projectMenuKey, setProjectMenuKey] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);

  const showSearch = searchOpen || p.searchQuery.length > 0;

  useEffect(() => {
    if (searchOpen) {
      requestAnimationFrame(() => searchInputRef.current?.focus());
    }
  }, [searchOpen]);

  // Close open overflow menus on outside click or Escape.
  useEffect(() => {
    if (!headerMenuOpen && !projectMenuKey) return;
    const onDown = (e: PointerEvent) => {
      const target = e.target as Element | null;
      if (target?.closest(".sidebar-menu-anchor")) return;
      setHeaderMenuOpen(false);
      setProjectMenuKey(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setHeaderMenuOpen(false);
        setProjectMenuKey(null);
      }
    };
    window.addEventListener("pointerdown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [headerMenuOpen, projectMenuKey]);

  const onSashPointerDown = useCallback(
    (e: React.PointerEvent) => {
      if (!p.panes) return;
      e.preventDefault();
      const container = panesRef.current;
      if (!container) return;
      const rect = container.getBoundingClientRect();
      // Exclude the 1px sash height so pointer drag tracks the flex split 1:1.
      const avail = Math.max(120, rect.height - 1);
      const wsRect = wsPaneRef.current?.getBoundingClientRect();
      const collapsed = !p.panes.filesExpanded;
      const filesEl = container.querySelector(".sidebar-files-pane");
      const filesHeaderH = Math.max(28, filesEl?.getBoundingClientRect().height ?? 28);
      const startY = e.clientY;
      const startWsPx =
        wsRect && wsRect.height > 0
          ? wsRect.height
          : p.panes.filesDocked && collapsed
            ? Math.max(96, avail - filesHeaderH)
            : (1 - p.panes.filesRatio) * avail;
      const maxCollapsedWsPx = Math.max(96, avail - filesHeaderH);
      const onRatio = p.panes.onFilesRatioChange;
      const onDocked = p.panes.onFilesDockedChange;

      const onMove = (ev: PointerEvent) => {
        const deltaY = ev.clientY - startY;
        const nextWsPx = startWsPx + deltaY;
        if (collapsed && nextWsPx >= maxCollapsedWsPx - 10) {
          onDocked(true);
          return;
        }
        onRatio((avail - nextWsPx) / avail, { collapsed });
      };
      const onUp = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onUp);
        document.body.style.cursor = "";
        document.body.style.userSelect = "";
      };
      document.body.style.cursor = "row-resize";
      document.body.style.userSelect = "none";
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onUp);
    },
    [p.panes],
  );

  const deleteButton = (ws: Workspace) => {
    const link = ws.projectLink;
    const project = link?.role === "lead" && known.has(link.projectId) ? link.projectId : null;
    return (
      <button
        type="button"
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

  const renderGroup = (g: WorkspaceGroup, shelf = false) => {
    const expanded = isGroupExpanded(
      g,
      p.groupOverrides,
      now,
      [...g.workspaces, ...g.archived].some((w) => w.id === p.activeWsId),
    );
    const toggle = () => p.onToggleGroup(g.key, !expanded);
    const lead = g.project
      ? [...g.workspaces, ...g.archived].find((w) => w.projectLink?.role === "lead")
      : undefined;
    const items = g.workspaces.filter((w) => w !== lead);
    const past = g.archived.filter((w) => w !== lead);
    const leadUnread = lead?.unread ?? 0;
    const hasContent = items.length > 0 || past.length > 0;
    const current = [...g.workspaces, ...g.archived].some((w) => w.id === p.activeWsId);
    const leadActive = !!lead && lead.id === p.activeWsId;
    const leadPreview = lead ? p.workspacePreviews?.get(lead.id) : undefined;
    const leadProject =
      lead?.projectLink?.role === "lead" && known.has(lead.projectLink.projectId)
        ? lead.projectLink.projectId
        : null;
    const menuOpen = projectMenuKey === g.key;
    const hasOverflowMenu = Boolean(
      lead ||
      (g.project && (p.onRenameProject || p.onArchiveProject || p.onRestoreProject)) ||
      leadPreview,
    );

    return (
      <div key={g.key} className="ws-group">
        <div
          className={`ws-group-header${g.project ? " ws-group-project" : ""}${leadActive ? " active" : ""}${current ? " current" : ""}${menuOpen ? " menu-open" : ""}`}
          title={lead ? `Open the lead of ${g.label}` : (g.project?.root ?? g.key)}
          onClick={() => (lead ? p.onSelect(lead.id) : toggle())}
        >
          {lead && !hasContent ? (
            <span className="explorer-caret-spacer" aria-hidden="true" />
          ) : lead ? (
            <button
              type="button"
              className="ws-group-toggle"
              aria-label={expanded ? `Fold ${g.label}` : `Unfold ${g.label}`}
              aria-expanded={expanded}
              onClick={(e) => {
                e.stopPropagation();
                toggle();
              }}
            >
              <span className={`explorer-caret${expanded ? " open" : ""}`} aria-hidden="true">
                ▸
              </span>
            </button>
          ) : (
            <span className={`explorer-caret${expanded ? " open" : ""}`} aria-hidden="true">
              ▸
            </span>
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
            <span className="ws-group-label">{g.label}</span>
          )}

          {leadUnread > 0 && lead!.id !== p.activeWsId && (
            <span className="unread-badge">{leadUnread}</span>
          )}

          {!expanded && items.length > 0 && (
            <span className="ws-group-meta">
              <span className="ws-group-count">{items.length}</span>
            </span>
          )}

          <span className="ws-group-actions" onClick={(e) => e.stopPropagation()}>
            <button
              type="button"
              className="ws-group-add"
              title={g.project ? `New session in ${g.project.name}` : `New workspace in ${g.key}`}
              aria-label={
                g.project ? `New session in ${g.project.name}` : `New workspace in ${g.key}`
              }
              onClick={() => p.onCreateIn(g.project?.root ?? g.key)}
            >
              <Icon name="plus" />
            </button>
            {hasOverflowMenu && (
              <div className="sidebar-menu-anchor">
                <button
                  type="button"
                  className="ws-group-more"
                  title={`Actions for ${g.label}`}
                  aria-label={`Actions for ${g.label}`}
                  aria-haspopup="menu"
                  aria-expanded={menuOpen}
                  onClick={() => {
                    setHeaderMenuOpen(false);
                    setProjectMenuKey((cur) => (cur === g.key ? null : g.key));
                  }}
                >
                  <Icon name="more" />
                </button>
                {menuOpen && (
                  <div
                    className="sidebar-popover-menu"
                    role="menu"
                    aria-label={`${g.label} actions`}
                  >
                    {lead && leadPreview && p.onOpenWorkspacePreview && (
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setProjectMenuKey(null);
                          p.onOpenWorkspacePreview!(leadPreview.id, lead.id);
                        }}
                      >
                        <span className="sidebar-menu-label">
                          {leadPreview.active ? "Open active preview" : "Open preview"}
                        </span>
                      </button>
                    )}
                    {g.project && p.onRenameProject && (
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setProjectMenuKey(null);
                          setRenaming(g.project!.id);
                        }}
                      >
                        <span className="sidebar-menu-label">Rename project</span>
                      </button>
                    )}
                    {!shelf && g.project && p.onArchiveProject && (
                      <button
                        type="button"
                        role="menuitem"
                        title={`Archive ${g.label} with its sessions`}
                        onClick={() => {
                          setProjectMenuKey(null);
                          p.onArchiveProject!(g.project!.id);
                        }}
                      >
                        <span className="sidebar-menu-label">Archive project</span>
                      </button>
                    )}
                    {shelf && g.project && p.onRestoreProject && (
                      <button
                        type="button"
                        role="menuitem"
                        title={`Bring ${g.label} back among the projects`}
                        onClick={() => {
                          setProjectMenuKey(null);
                          p.onRestoreProject!(g.project!.id);
                        }}
                      >
                        <span className="sidebar-menu-label">Restore project</span>
                      </button>
                    )}
                    {lead && (
                      <>
                        <div className="sidebar-menu-sep" />
                        <button
                          type="button"
                          role="menuitem"
                          className="sidebar-menu-danger"
                          title={leadProject ? "Delete project" : "Delete"}
                          onClick={() => {
                            setProjectMenuKey(null);
                            if (leadProject && p.onDeleteProject) p.onDeleteProject(leadProject);
                            else p.onDelete(lead.id);
                          }}
                        >
                          <span className="sidebar-menu-label">
                            {leadProject ? "Delete project…" : "Delete"}
                          </span>
                        </button>
                      </>
                    )}
                  </div>
                )}
              </div>
            )}
          </span>

          {lead && leadPreview?.active && p.onOpenWorkspacePreview && (
            <button
              type="button"
              className="task-preview-btn ws-group-preview is-active"
              title={`Open preview · ${leadPreview.branch || leadPreview.label}`}
              aria-label={`Open preview for ${g.label}`}
              onClick={(e) => {
                e.stopPropagation();
                p.onOpenWorkspacePreview!(leadPreview.id, lead.id);
              }}
            >
              <Icon name="preview" />
            </button>
          )}

          <span className="ws-group-dot-slot" aria-hidden="true">
            {g.running && <span className="streaming-dot" />}
          </span>
        </div>

        {expanded && hasContent && (
          <div className="ws-group-items">
            {items.map((ws) => {
              const active = ws.id === p.activeWsId;
              const running = ws.agents.some(isAgentActive);
              const unread = ws.unread ?? 0;
              const wp = p.workspacePreviews?.get(ws.id);
              const statusKind = running ? "running" : (p.finishedStatus[ws.id] ?? "idle");
              return (
                <div
                  key={ws.id}
                  className={`task-item${active ? " active" : ""}${running ? " task-item-active" : ""}${wp ? " has-preview" : ""}`}
                  onClick={() => p.onSelect(ws.id)}
                >
                  <span className="task-status-slot">
                    <span className={`task-status ${statusKind}`} aria-hidden="true">
                      <Icon name="sessions" className="task-icon" />
                      {running && <span className="task-running-pip" />}
                    </span>
                  </span>
                  <div className="task-info">
                    <div className="task-name">
                      <span className="task-name-text">
                        <RoleTag link={ws.projectLink} />
                        <span className="clip" title={ws.name}>
                          {ws.name}
                        </span>
                        {unread > 0 && !active && <span className="unread-badge">{unread}</span>}
                      </span>
                      <span className="task-age">
                        {formatRelative(ws.lastMessageAt ?? ws.createdAt, now)}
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
            })}
            {past.length > 0 && archiveList(g, past)}
          </div>
        )}
      </div>
    );
  };

  const hasFilesPane = !!p.panes;
  const workspacesExpanded = p.panes ? p.panes.workspacesExpanded : true;
  const filesExpanded = p.panes ? p.panes.filesExpanded : false;
  const filesDocked = p.panes ? p.panes.filesDocked : true;
  const bothExpanded = hasFilesPane && workspacesExpanded && filesExpanded;
  const showSash = hasFilesPane && workspacesExpanded && !p.panes!.isPhone;

  const workspacesStyle: CSSProperties | undefined = !hasFilesPane
    ? { flex: "1 1 0px" }
    : !workspacesExpanded
      ? { flex: "0 0 auto" }
      : bothExpanded
        ? { flex: `${Math.round((1 - p.panes!.filesRatio) * 1000)} 1 0px` }
        : !p.panes!.isPhone && !filesDocked
          ? {
              flex: `0 0 calc((100% - 1px) * ${(1 - p.panes!.filesRatio).toFixed(4)})`,
              maxHeight: "calc(100% - 29px)",
            }
          : { flex: "1 1 0px" };

  return (
    <>
      <div className="sidebar-panes" ref={panesRef}>
        <section
          ref={wsPaneRef}
          className={`sidebar-pane sidebar-workspaces-pane${workspacesExpanded ? " is-expanded" : " is-collapsed"}`}
          aria-label="Workspaces"
          style={workspacesStyle}
        >
          <div className="sidebar-pane-header sidebar-header">
            {hasFilesPane ? (
              <button
                type="button"
                className="sidebar-pane-toggle"
                aria-expanded={workspacesExpanded}
                onClick={p.panes!.onToggleWorkspaces}
              >
                <span
                  className={`explorer-caret${workspacesExpanded ? " open" : ""}`}
                  aria-hidden="true"
                >
                  ▸
                </span>
                <span className="sidebar-pane-title sidebar-title">
                  WORKSPACES {!p.connected && <span className="disconnected">offline</span>}
                </span>
              </button>
            ) : (
              <span className="sidebar-pane-title sidebar-title">
                WORKSPACES {!p.connected && <span className="disconnected">offline</span>}
              </span>
            )}
            <span className="sidebar-pane-actions sidebar-actions">
              <button
                type="button"
                className={`sidebar-pane-icon-btn${showSearch ? " is-active" : ""}`}
                aria-label="Search messages"
                aria-pressed={showSearch}
                title="Search messages"
                onClick={() => {
                  if (showSearch) {
                    p.onSearchChange("");
                    setSearchOpen(false);
                  } else {
                    if (hasFilesPane && !workspacesExpanded) p.panes!.onToggleWorkspaces();
                    setSearchOpen(true);
                  }
                }}
              >
                <Icon name="search" />
              </button>
              <button
                type="button"
                className="sidebar-pane-icon-btn"
                title="New workspace"
                aria-label="New workspace"
                onClick={p.onCreate}
              >
                <Icon name="plus" />
              </button>
              <div className="sidebar-menu-anchor">
                <button
                  type="button"
                  className="sidebar-pane-icon-btn"
                  aria-label="More workspace actions"
                  aria-haspopup="menu"
                  aria-expanded={headerMenuOpen}
                  title="More actions"
                  onClick={() => {
                    setProjectMenuKey(null);
                    setHeaderMenuOpen((o) => !o);
                  }}
                >
                  <Icon name="more" />
                </button>
                {headerMenuOpen && (
                  <div className="sidebar-popover-menu" role="menu" aria-label="Workspace actions">
                    <button
                      type="button"
                      role="menuitem"
                      title="Replay rendering demo (synthetic events for visual review)"
                      onClick={() => {
                        setHeaderMenuOpen(false);
                        p.onReplayDemo();
                      }}
                    >
                      <span className="sidebar-menu-label">Replay rendering demo</span>
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      className="sidebar-debug"
                      title="Save a layout debug snapshot (viewport, geometry, DOM) on the server"
                      onClick={() => {
                        setHeaderMenuOpen(false);
                        p.onDebugSnapshot();
                      }}
                    >
                      <span className="sidebar-menu-label">Save debug snapshot</span>
                    </button>
                  </div>
                )}
              </div>
            </span>
          </div>

          {workspacesExpanded && showSearch && (
            <div className="search-bar">
              <input
                ref={searchInputRef}
                type="text"
                value={p.searchQuery}
                onChange={(e) => p.onSearchChange(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    e.preventDefault();
                    p.onSearchChange("");
                    setSearchOpen(false);
                  }
                }}
                placeholder="Search messages…"
                autoComplete="off"
              />
              <button
                type="button"
                className="search-clear"
                aria-label="Close message search"
                onClick={() => {
                  p.onSearchChange("");
                  setSearchOpen(false);
                }}
              >
                ×
              </button>
            </div>
          )}

          {workspacesExpanded && (
            <div className="sidebar-pane-body">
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
            </div>
          )}
        </section>

        {showSash && (
          <div
            className="sidebar-pane-sash"
            role="separator"
            aria-orientation="horizontal"
            aria-label="Resize workspaces and files"
            aria-valuemin={filesExpanded ? 20 : 0}
            aria-valuemax={75}
            aria-valuenow={
              filesDocked && !filesExpanded ? 0 : Math.round(p.panes!.filesRatio * 100)
            }
            tabIndex={0}
            onPointerDown={onSashPointerDown}
            onDoubleClick={p.panes!.onResetFilesRatio}
            onKeyDown={(e) => {
              const collapsed = !filesExpanded;
              if (e.key === "ArrowUp") {
                e.preventDefault();
                if (collapsed && filesDocked) {
                  p.panes!.onFilesRatioChange(0.25, { collapsed: true });
                } else {
                  p.panes!.onFilesRatioChange(p.panes!.filesRatio + 0.05, { collapsed });
                }
              } else if (e.key === "ArrowDown") {
                e.preventDefault();
                if (collapsed && p.panes!.filesRatio - 0.05 < 0.08) {
                  p.panes!.onFilesDockedChange(true);
                } else {
                  p.panes!.onFilesRatioChange(p.panes!.filesRatio - 0.05, { collapsed });
                }
              } else if (e.key === "Home") {
                e.preventDefault();
                p.panes!.onResetFilesRatio();
              }
            }}
          />
        )}

        {hasFilesPane && p.panes!.filesPane}
      </div>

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
