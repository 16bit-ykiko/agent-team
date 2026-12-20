import { useCallback, useEffect, useRef, useState, type Ref } from "react";
import { type Workspace } from "../state/useServer";
import { agentState, isAgentActive, pillLabel } from "../workspace/agents";
import { Rail, type RailItem } from "../panels/Rail";
import { Icon } from "../panels/Icon";
import { workCount } from "../panels/SessionTasks";
import { sessionState, stateSummary } from "../panels/scope";
import { AgentAvatar } from "../workspace/avatar";
import { formatRelative } from "../format";
import { GitBar } from "../workspace/GitBar";
import { ReportSwitch } from "../workspace/ReportSwitch";
import type { Server } from "../state/useServer";
import type { Overlays } from "./AppOverlays";
import type { UiBuildsController } from "./useUiBuilds";
import {
  PreviewHeaderControl,
  previewCompactionFor,
  type HeaderPreviewCompaction,
} from "./PreviewControl";

export function WorkspaceHeader({
  activeWs,
  server,
  headerRef,
  setSidebarOpen,
  showSidebarToggle = false,
  onToggleSidebar,
  overlays,
  railItems,
  boardAction,
  openTabsCount = 0,
  onShowEditor,
  narrowChat = false,
  builds,
  previewSwitcherOpen = false,
  previewTriggerRef,
  onOpenPreviewSwitcher,
}: {
  activeWs: Workspace;
  server: Server;
  headerRef: React.Ref<HTMLDivElement>;
  setSidebarOpen: (open: boolean) => void;
  showSidebarToggle?: boolean;
  onToggleSidebar?: () => void;
  overlays: Overlays;
  railItems: RailItem[];
  boardAction?: { label: string; open: boolean; count: number; onClick: () => void };
  openTabsCount?: number;
  onShowEditor?: () => void;
  narrowChat?: boolean;
  builds?: UiBuildsController;
  previewSwitcherOpen?: boolean;
  previewTriggerRef?: Ref<HTMLButtonElement>;
  onOpenPreviewSwitcher?: () => void;
}) {
  const { connected, setReporting, archiveWorkspace, archiveAfterDays, unarchiveWorkspace } =
    server;
  const { agentsChipRef, agentPopover, toggleAgentsPopover } = overlays;
  const activeWorkCount = workCount([activeWs]);
  const isAnyRunning = activeWs.agents.some(isAgentActive);
  const localHeaderRef = useRef<HTMLDivElement | null>(null);
  const [compaction, setCompaction] = useState<HeaderPreviewCompaction>("full");
  const [headerNarrow, setHeaderNarrow] = useState(false);

  const setCombinedHeaderRef = useCallback(
    (node: HTMLDivElement | null) => {
      localHeaderRef.current = node;
      if (typeof headerRef === "function") headerRef(node);
      else if (headerRef && "current" in headerRef) headerRef.current = node;
    },
    [headerRef],
  );

  useEffect(() => {
    const el = localHeaderRef.current;
    if (!el || !builds?.isPreview) return;
    const update = () => {
      const w = el.getBoundingClientRect().width;
      if (w > 0) {
        setCompaction(previewCompactionFor(w));
        setHeaderNarrow(w < 400);
      }
    };
    update();
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(update) : null;
    ro?.observe(el);
    window.addEventListener("resize", update);
    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", update);
    };
  }, [builds?.isPreview]);

  return (
    <div
      className={`panel-header${builds?.isPreview ? " is-preview-mode" : ""}`}
      data-header-density={builds?.isPreview && headerNarrow ? "tight" : undefined}
      ref={setCombinedHeaderRef}
    >
      <div className="panel-header-top">
        <button
          type="button"
          className={`mobile-menu-btn${showSidebarToggle ? " sidebar-toggle-visible" : ""}`}
          aria-label="Open menu"
          onClick={() => (onToggleSidebar ? onToggleSidebar() : setSidebarOpen(true))}
        >
          <Icon name="menu" />
        </button>
        <span className="panel-title" title={headerTitle(activeWs)}>
          {headerTitle(activeWs)}
        </span>
        {builds?.isPreview && onOpenPreviewSwitcher && (
          <PreviewHeaderControl
            builds={builds}
            compaction={compaction}
            switcherOpen={previewSwitcherOpen}
            triggerRef={previewTriggerRef}
            onOpenSwitcher={onOpenPreviewSwitcher}
          />
        )}
        <button
          ref={agentsChipRef}
          className="agents-chip"
          aria-expanded={!!agentPopover}
          aria-pressed={!!agentPopover}
          title="Session agents & background tasks"
          onClick={toggleAgentsPopover}
        >
          <span className="agents-chip-avatars">
            {activeWs.agents.slice(0, 3).map((a) => (
              <AgentAvatar key={a.id} agent={a} size={20} />
            ))}
          </span>
          <span className={`agent-status-dot agent-status-${chipDot(activeWs, connected)}`} />
          <span className="agents-chip-label">{chipLabel(activeWs, connected)}</span>
          {(builds?.isPreview || narrowChat) && activeWs.agents.length > 0 && (
            <span className="agents-chip-compact-count" aria-hidden="true">
              {activeWs.agents.length}
            </span>
          )}
          {activeWorkCount > 0 && (
            <span className="agents-chip-count" title={`${activeWorkCount} background item(s)`}>
              {activeWorkCount}
            </span>
          )}
          <Icon name="chevronDown" className="agents-chip-chevron" />
        </button>
      </div>
      <div className="workspace-info-bar">
        <span className="ws-info-item" title={activeWs.cwd}>
          <span className="ws-info-icon">
            <Icon name="folder" />
          </span>
          <span className="ws-info-path">
            <bdi>{activeWs.cwd}</bdi>
          </span>
        </span>
        <GitBar git={activeWs.git ?? null} pr={activeWs.pr ?? null} />
        <span className="ws-info-spacer" />
        {/* Desktop: compact Board button & reopen-editor shortcut (when tabs are hidden). */}
        {openTabsCount > 0 && onShowEditor && (
          <button
            type="button"
            className="btn-ghost wb-reopen-btn"
            title="Show open editor tabs"
            onClick={onShowEditor}
          >
            <Icon name="files" />
            <span>
              {openTabsCount} {openTabsCount === 1 ? "tab" : "tabs"}
            </span>
          </button>
        )}
        {boardAction && (
          <button
            type="button"
            className={`btn-ghost ws-board-btn${boardAction.open ? " active" : ""}`}
            title={boardAction.label}
            aria-label={boardAction.label}
            aria-pressed={boardAction.open}
            onClick={boardAction.onClick}
          >
            <Icon name="board" />
            <span>Board</span>
            {boardAction.count > 0 && <span className="ws-inline-count">{boardAction.count}</span>}
          </button>
        )}
        {/* Phones: the panels' rail shares the branch's line. */}
        <Rail className="header-rail" items={railItems} />
        <ReportSwitch
          link={activeWs.projectLink}
          onSet={(reports) => setReporting(activeWs.id, reports)}
        />
        {/* A lead goes with its project. */}
        {activeWs.archivedAt == null && activeWs.projectLink?.role !== "lead" ? (
          <button
            className="btn-ghost ws-archive-btn"
            title="Archive: unload history from memory and stop idle sessions"
            disabled={isAnyRunning}
            onClick={() => archiveWorkspace(activeWs.id)}
          >
            Archive
          </button>
        ) : null}
      </div>
      {activeWs.archivedAt != null && (
        <div className="archived-banner">
          <span>
            Archived {formatRelative(activeWs.archivedAt)}
            {archiveAfterDays > 0 ? ` · idle for over ${archiveAfterDays} days` : ""}. Sending a
            message restores it.
          </span>
          <button className="btn-inline" onClick={() => unarchiveWorkspace(activeWs.id)}>
            Restore
          </button>
        </div>
      )}
    </div>
  );
}
// "name — folder", unless the name already starts with the folder's
// ("clice · lead" of the project clice).
function headerTitle(ws: Workspace): string {
  return ws.name === ws.project || ws.name.startsWith(`${ws.project} `)
    ? ws.name
    : `${ws.name} — ${ws.project}`;
}
// The header chip for the open workspace's agents: one agent's own state, or
// the counts for several.
function chipLabel(ws: Workspace, connected: boolean): string {
  if (ws.agents.length === 0) return "No agents";
  if (ws.agents.length === 1) return pillLabel(ws.agents[0], connected);
  if (!connected) return `${ws.agents.length} agents · offline`;
  const busy = stateSummary(
    ws.agents.map((a) => {
      const s = agentState(a);
      return s === "working" || s === "waiting" || s === "sleeping" ? s : "idle";
    }),
  );
  return `${ws.agents.length} agents · ${busy}`;
}

function chipDot(ws: Workspace, connected: boolean): string {
  const s = sessionState(ws);
  if (s === "working") return "busy";
  if (s === "waiting" || s === "sleeping") return s;
  return connected ? "online" : "offline";
}
