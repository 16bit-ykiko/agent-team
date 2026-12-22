import { Icon } from "../panels/Icon";
import {
  fileBasename,
  type FileRootDescriptor,
  type WorkbenchLayoutMode,
} from "../workbench/model";

export interface TitleBarProps {
  projectName?: string;
  workspaceName?: string;
  activeRoot: FileRootDescriptor | null;
  hasActiveWorkspace: boolean;
  sidebarVisible: boolean;
  onToggleSidebar: () => void;
  onOpenQuickOpen: () => void;
  tabsCount: number;
  canSplit: boolean;
  effectiveMode: WorkbenchLayoutMode;
  chatUnread: number;
  onSetLayoutMode: (mode: WorkbenchLayoutMode) => void;
  boardAction?: { label: string; open: boolean; onClick: () => void };
}

export function TitleBar({
  projectName,
  workspaceName,
  activeRoot,
  hasActiveWorkspace,
  sidebarVisible,
  onToggleSidebar,
  onOpenQuickOpen,
  tabsCount,
  canSplit,
  effectiveMode,
  chatUnread,
  onSetLayoutMode,
  boardAction,
}: TitleBarProps) {
  const brandLabel = projectName || workspaceName || "Agent Team";
  const commandCenterLabel = activeRoot
    ? fileBasename(activeRoot.path)
    : hasActiveWorkspace
      ? projectName || workspaceName || "Search files…"
      : "Search files…";

  return (
    <header className="titlebar" aria-label="Workspace title bar">
      <div className="titlebar-left">
        <button
          type="button"
          className={`titlebar-icon-btn${sidebarVisible ? " is-active" : ""}`}
          aria-label="Toggle sidebar"
          aria-pressed={sidebarVisible}
          title={sidebarVisible ? "Hide sidebar (⌘B)" : "Show sidebar (⌘B)"}
          onClick={onToggleSidebar}
        >
          <Icon name="sidebarLeft" />
        </button>
        <span className="titlebar-context clip" title={brandLabel}>
          {brandLabel}
        </span>
      </div>

      <div className="titlebar-center">
        <button
          type="button"
          className="titlebar-command-center"
          disabled={!hasActiveWorkspace}
          aria-label={hasActiveWorkspace ? "Quick Open files" : "No active workspace"}
          title={
            hasActiveWorkspace
              ? `Quick Open files in ${commandCenterLabel} (⌘P)`
              : "Select or create a workspace to search files"
          }
          onClick={onOpenQuickOpen}
        >
          <Icon name="search" className="titlebar-cc-icon" />
          <span className="titlebar-cc-label clip">{commandCenterLabel}</span>
          <kbd className="titlebar-cc-kbd">⌘P</kbd>
        </button>
      </div>

      <div className="titlebar-right">
        {boardAction && effectiveMode === "editor" && (
          <button
            type="button"
            className={`titlebar-icon-btn${boardAction.open ? " is-active" : ""}`}
            aria-label={boardAction.label}
            aria-pressed={boardAction.open}
            title={boardAction.label}
            onClick={boardAction.onClick}
          >
            <Icon name="board" />
          </button>
        )}

        {tabsCount > 0 && (
          <div className="titlebar-layout-group" role="group" aria-label="Workbench layout">
            <button
              type="button"
              className={`titlebar-icon-btn${effectiveMode === "editor" ? " is-active" : ""}`}
              aria-label="Editor only"
              aria-pressed={effectiveMode === "editor"}
              title={
                effectiveMode === "chat"
                  ? `Editor only (${tabsCount} open ${tabsCount === 1 ? "tab" : "tabs"})`
                  : "Editor only"
              }
              onClick={() => onSetLayoutMode("editor")}
            >
              <Icon name="layoutEditor" />
            </button>
            {canSplit && (
              <button
                type="button"
                className={`titlebar-icon-btn${effectiveMode === "split" ? " is-active" : ""}`}
                aria-label="Split view"
                aria-pressed={effectiveMode === "split"}
                title={
                  effectiveMode === "chat"
                    ? `Split view (${tabsCount} open ${tabsCount === 1 ? "tab" : "tabs"})`
                    : "Split view"
                }
                onClick={() => onSetLayoutMode("split")}
              >
                <Icon name="split" />
              </button>
            )}
            <button
              type="button"
              className={`titlebar-icon-btn${effectiveMode === "chat" ? " is-active" : ""}`}
              aria-label="Chat only"
              aria-pressed={effectiveMode === "chat"}
              title={
                effectiveMode === "editor" && chatUnread > 0
                  ? `Chat only (${chatUnread} unread)`
                  : "Chat only"
              }
              onClick={() => onSetLayoutMode("chat")}
            >
              <Icon name="sessions" />
              {effectiveMode === "editor" && chatUnread > 0 && (
                <span className="titlebar-unread-dot" aria-hidden="true" />
              )}
            </button>
          </div>
        )}
      </div>
    </header>
  );
}
