import { lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useServer } from "./state/useServer";
import { SidePanel } from "./panels/SidePanel";
import { Rail } from "./panels/Rail";
import { Icon } from "./panels/Icon";
import { UiBuilds, useUiBuilds } from "./shell/UiBuilds";
import { PreviewHeaderControl, PreviewsList } from "./shell/PreviewControl";
import { StatusPopover, type StatusPopoverTab } from "./shell/StatusPopover";
import { StatusDetails } from "./sidebar/SystemStatusPanel";
import { LazyView } from "./shell/LazyView";
import type { CodeQuote } from "./panels/FilesPanel";
import { SessionLinkContext } from "./chat/messages";
import { Sidebar } from "./sidebar/Sidebar";
import { useAppViewport } from "./viewport/useAppViewport";
import { WorkspaceHeader } from "./shell/WorkspaceHeader";
import { useOverlays, Notices, AppOverlays } from "./shell/AppOverlays";
import { usePanels } from "./shell/usePanels";
import { useWorkspaceNavigation } from "./shell/useWorkspaceNavigation";
import { useHistorySearch } from "./shell/useHistorySearch";
import { useTranscriptScroll } from "./shell/useTranscriptScroll";
import { Transcript } from "./shell/Transcript";
import { useComposer } from "./composer/useComposer";
import { useMessagePicks } from "./composer/useMessagePicks";
import { Composer } from "./composer/Composer";

export { GitBar } from "./workspace/GitBar";
export { EventItem, SubAgentItem, StepGroup, MessageItem, BannerItem } from "./chat/messages";
export { AddAgentDialog, CreateWorkspaceDialog, ConfirmDialog } from "./workspace/dialogs";
export { Sidebar } from "./sidebar/Sidebar";

const FilesPanel = lazy(async () => ({
  default: (await import("./panels/FilesPanel")).FilesPanel,
}));

export function App() {
  const server = useServer();
  const statusButtonRef = useRef<HTMLButtonElement>(null);
  const footerPreviewButtonRef = useRef<HTMLButtonElement>(null);
  const headerPreviewButtonRef = useRef<HTMLButtonElement>(null);
  const [statusSurface, setStatusSurface] = useState<{
    tab: StatusPopoverTab;
    anchor: HTMLElement | null;
    placement: "sidebar" | "header";
  } | null>(null);
  const closeStatusSurface = useCallback(() => setStatusSurface(null), []);
  const {
    workspaces,
    projects,
    connected,
    accounts,
    defaultAccount,
    systemStatus,
    renameProject,
    setDefaultAccount,
    archiveProject,
  } = server;
  const { appRef, headerRef, messagesContainerRef, textareaRef } = useAppViewport();
  const overlays = useOverlays(server);
  const {
    boardProjectId,
    setBoardProjectId,
    closeAgentPopover,
    setNotice,
    openAgentFromChat,
    takeSnapshot,
    askDeleteProject,
    onCreateWorkspace,
    onCreateWorkspaceIn,
    onPurgeArchived,
  } = overlays;
  const toggleStatusSurface = useCallback(() => {
    closeAgentPopover();
    setStatusSurface((cur) =>
      cur && cur.placement === "sidebar" && cur.tab === "status"
        ? null
        : { tab: "status", anchor: statusButtonRef.current, placement: "sidebar" },
    );
  }, [closeAgentPopover]);
  const toggleFooterPreviews = useCallback(() => {
    closeAgentPopover();
    setStatusSurface((cur) =>
      cur && cur.placement === "sidebar" && cur.tab === "previews"
        ? null
        : { tab: "previews", anchor: footerPreviewButtonRef.current, placement: "sidebar" },
    );
  }, [closeAgentPopover]);
  const toggleHeaderPreviews = useCallback(() => {
    closeAgentPopover();
    setStatusSurface((cur) =>
      cur && cur.placement === "header" && cur.tab === "previews"
        ? null
        : { tab: "previews", anchor: headerPreviewButtonRef.current, placement: "header" },
    );
  }, [closeAgentPopover]);
  useEffect(() => {
    if (overlays.agentPopover) setStatusSurface(null);
  }, [overlays.agentPopover]);
  const {
    activeWsId,
    activeWs,
    activeProject,
    sidebarOpen,
    setSidebarOpen,
    sidebarShield,
    groupOverrides,
    toggleGroup,
    finishedStatus,
    onSelectWorkspace,
    openWorkspace,
    onDeleteWorkspace,
    onReplayDemo,
  } = useWorkspaceNavigation(server, boardProjectId, closeAgentPopover, setNotice);
  const search = useHistorySearch(server, activeWsId, onSelectWorkspace);
  const { searchQuery, setSearchQuery, searchHits, jumpToMessage } = search;
  const isPaintingRef = useRef(false);
  const scroll = useTranscriptScroll(
    activeWs,
    server,
    messagesContainerRef,
    search,
    setNotice,
    isPaintingRef,
  );
  const {
    openPanel,
    panelPinned,
    panelMax,
    filesWidth,
    setFilesWidth,
    togglePin,
    toggleMax,
    closePanel,
    files,
    keepFile,
    showFile,
    fileScope,
    roots,
    railItems,
    fileOpener,
    sidebarWidth,
    onResizeStart,
    revealComposer,
  } = usePanels(
    activeWs,
    activeProject,
    workspaces,
    boardProjectId,
    setBoardProjectId,
    closeAgentPopover,
  );
  const composer = useComposer(activeWsId, server, textareaRef);
  const { insertText, getText, handleQuote } = composer;
  const picks = useMessagePicks(activeWs, composer, messagesContainerRef, isPaintingRef);
  const hasOpenOverlay = Boolean(
    statusSurface ||
    overlays.agentPopover ||
    boardProjectId ||
    overlays.showCreate ||
    overlays.purgeScope ||
    overlays.deletingProjectId ||
    overlays.addAgentFor,
  );
  const builds = useUiBuilds({
    build: server.build,
    pendingWork: server.pendingWork,
    activeWsId,
    popoverOpen: statusSurface?.tab === "previews",
    guards: {
      connected,
      pickMode: picks.pickMode,
      boxArmed: picks.boxArmed,
      isPaintingRef,
      hasOpenOverlay,
      hasActiveSearch: Boolean(searchQuery.trim()),
      hasActiveJump: Boolean(search.pendingJump || scroll.highlightMsgId),
      messagesContainerRef,
    },
  });
  const workspacePreviews = useMemo(() => {
    const map = new Map<string, { id: string; label: string; branch: string; active: boolean }>();
    const targets = [...builds.distinctPreviews];
    if (
      builds.currentPreview &&
      !targets.some((p) => p.id === builds.currentPreview!.id) &&
      builds.failure !== "Preview removed"
    ) {
      targets.push(builds.currentPreview);
    }
    for (const preview of targets) {
      if (!preview.workspaceIds?.length) continue;
      const active = builds.isPreview && preview.id === builds.currentTargetId;
      for (const wsId of preview.workspaceIds) {
        if (!map.has(wsId) || active) {
          map.set(wsId, {
            id: preview.id,
            label: preview.label,
            branch: preview.branch,
            active,
          });
        }
      }
    }
    return map;
  }, [
    builds.distinctPreviews,
    builds.currentPreview,
    builds.failure,
    builds.isPreview,
    builds.currentTargetId,
  ]);
  const onOpenWorkspacePreview = useCallback(
    (previewId: string, wsId: string) => {
      builds.navigate(previewId, wsId);
    },
    [builds],
  );
  // Sessions and projects named in the chat, by their names as they are now;
  // recomputed only when one of those names changes.
  const namesKey = [...workspaces, ...projects].map((x) => `${x.id}\t${x.name}`).join("\n");
  const sessionLinks = useMemo(() => {
    const names = new Map(namesKey.split("\n").map((l) => l.split("\t") as [string, string]));
    return { nameOf: (id: string) => names.get(id) };
  }, [namesKey]);
  const onArchiveProject = useCallback(
    (projectId: string) => archiveProject(projectId, true),
    [archiveProject],
  );
  const onRestoreProject = useCallback(
    (projectId: string) => archiveProject(projectId, false),
    [archiveProject],
  );
  // Lines picked in the Files panel, quoted into the composer under their
  // path (relative to the session's folder when inside it; in backticks, so
  // an absolute one does not open the message as a slash command), ready for
  // the question. A panel covering the composer (a phone's, a maximised
  // one) steps aside.
  const askAbout = useCallback(
    (q: CodeQuote) => {
      if (!activeWsId) return;
      const cwd = activeWs?.cwd;
      const path = cwd && q.path.startsWith(`${cwd}/`) ? q.path.slice(cwd.length + 1) : q.path;
      const where = `\`${path}:${q.to > q.from ? `${q.from}-${q.to}` : q.from}\``;
      const longest = Math.max(0, ...(q.text.match(/`{3,}/g) ?? []).map((m) => m.length));
      const fence = "`".repeat(Math.max(3, longest + 1));
      const quote = `${where}\n${fence}${q.lang ?? ""}\n${q.text}\n${fence}\n`;

      const draft = getText(activeWsId);
      insertText(activeWsId, draft.trim() ? `${draft.trimEnd()}\n\n${quote}` : quote);

      revealComposer();
    },
    [activeWsId, activeWs?.cwd, insertText, getText, revealComposer],
  );
  return (
    <SessionLinkContext.Provider value={sessionLinks}>
      <div className="app" ref={appRef}>
        <UiBuilds builds={builds} />
        <Notices overlays={overlays} server={server} />
        {(sidebarOpen || sidebarShield) && (
          <div
            className={`sidebar-overlay${sidebarOpen ? "" : " closing"}`}
            onClick={() => setSidebarOpen(false)}
          />
        )}
        <div
          className={`sidebar${sidebarOpen ? " sidebar-open" : ""}`}
          style={{ width: sidebarWidth }}
        >
          <Sidebar
            workspaces={workspaces}
            projects={projects}
            activeWsId={activeWsId}
            connected={connected}
            groupOverrides={groupOverrides}
            finishedStatus={finishedStatus}
            searchQuery={searchQuery}
            searchHits={searchHits}
            systemStatus={systemStatus}
            accounts={accounts}
            defaultAccount={defaultAccount}
            sidebarWidth={sidebarWidth}
            statusOpen={statusSurface?.tab === "status"}
            statusButtonRef={statusButtonRef}
            onOpenStatus={toggleStatusSurface}
            previewCount={import.meta.env.DEV ? 0 : builds.distinctPreviews.length}
            previewActive={builds.isPreview}
            previewPending={builds.pendingPreviewIndicator}
            previewsOpen={
              statusSurface?.placement === "sidebar" && statusSurface.tab === "previews"
            }
            previewButtonRef={footerPreviewButtonRef}
            onOpenPreviews={import.meta.env.DEV ? undefined : toggleFooterPreviews}
            workspacePreviews={import.meta.env.DEV ? undefined : workspacePreviews}
            onOpenWorkspacePreview={import.meta.env.DEV ? undefined : onOpenWorkspacePreview}
            onSelect={onSelectWorkspace}
            onDelete={onDeleteWorkspace}
            onDeleteProject={askDeleteProject}
            onToggleGroup={toggleGroup}
            onSearchChange={setSearchQuery}
            onJump={jumpToMessage}
            onCreate={onCreateWorkspace}
            onCreateIn={onCreateWorkspaceIn}
            onReplayDemo={onReplayDemo}
            onPurgeArchived={onPurgeArchived}
            onArchiveProject={onArchiveProject}
            onRenameProject={renameProject}
            onRestoreProject={onRestoreProject}
            onDebugSnapshot={takeSnapshot}
            onSetDefaultAccount={setDefaultAccount}
          />
        </div>

        <div className="resize-handle" onMouseDown={onResizeStart} />

        <div className="main-panel">
          {activeWs ? (
            <>
              <WorkspaceHeader
                activeWs={activeWs}
                server={server}
                headerRef={headerRef}
                setSidebarOpen={setSidebarOpen}
                overlays={overlays}
                railItems={railItems}
                builds={builds}
                previewSwitcherOpen={
                  statusSurface?.placement === "header" && statusSurface.tab === "previews"
                }
                previewTriggerRef={headerPreviewButtonRef}
                onOpenPreviewSwitcher={toggleHeaderPreviews}
              />
              <Transcript
                activeWs={activeWs}
                server={server}
                picks={picks}
                handleQuote={handleQuote}
                openWorkspace={openWorkspace}
                openAgentFromChat={openAgentFromChat}
                messagesContainerRef={messagesContainerRef}
                scroll={scroll}
                fileOpener={fileOpener}
              />
            </>
          ) : (
            <>
              <div
                className={`empty-header${builds.isPreview ? " is-preview-mode" : " mobile-only"}`}
              >
                <button
                  type="button"
                  className="mobile-menu-btn"
                  aria-label="Open menu"
                  onClick={() => setSidebarOpen(true)}
                >
                  <Icon name="menu" />
                </button>
                <span className="empty-header-title">Agent Team</span>
                {builds.isPreview && (
                  <PreviewHeaderControl
                    builds={builds}
                    switcherOpen={
                      statusSurface?.placement === "header" && statusSurface.tab === "previews"
                    }
                    triggerRef={headerPreviewButtonRef}
                    onOpenSwitcher={toggleHeaderPreviews}
                  />
                )}
              </div>
              <div className="empty-state">
                {workspaces.length === 0
                  ? "No workspaces yet. Click + to create one."
                  : "Select a workspace."}
              </div>
            </>
          )}
          <Composer
            activeWs={activeWs}
            server={server}
            composer={composer}
            picks={picks}
            textareaRef={textareaRef}
            setNotice={setNotice}
          />
        </div>

        {files && openPanel === "files" && (
          <SidePanel
            title="Files"
            subtitle={activeProject?.name ?? activeWs?.name}
            kind="wide"
            pinned={panelPinned}
            maximized={panelMax}
            inset={sidebarWidth}
            width={filesWidth}
            onPin={togglePin}
            onMaximize={toggleMax}
            onClose={closePanel}
            onWidth={setFilesWidth}
            flush
          >
            <LazyView name="Files">
              <FilesPanel
                key={`${files.wsId}:${files.seq}`}
                wsId={files.wsId}
                target={files.ref}
                roots={roots}
                onAsk={askAbout}
                onOpen={keepFile}
              />
            </LazyView>
          </SidePanel>
        )}
        {activeWs && openPanel === "changes" && (
          <SidePanel
            title="Changes"
            subtitle={activeWs.name}
            kind="wide"
            pinned={panelPinned}
            maximized={panelMax}
            inset={sidebarWidth}
            width={filesWidth}
            onPin={togglePin}
            onMaximize={toggleMax}
            onClose={closePanel}
            onWidth={setFilesWidth}
            flush
          >
            <LazyView name="Changes">
              <FilesPanel
                key={activeWs.id}
                wsId={activeWs.id}
                target={{ path: activeWs.cwd }}
                roots={roots}
                onAsk={askAbout}
                changesOnly
                openFile={(path) => showFile(activeWs.id, { path }, fileScope)}
              />
            </LazyView>
          </SidePanel>
        )}
        {activeWs && <Rail className="side-rail" items={railItems} />}

        <StatusPopover
          open={statusSurface !== null}
          tab={statusSurface?.tab ?? "status"}
          onTabChange={(tab) => setStatusSurface((cur) => (cur ? { ...cur, tab } : null))}
          hasPreviewsTab={!import.meta.env.DEV && builds.hasPreviewsSurface}
          previewCount={builds.distinctPreviews.length}
          anchor={statusSurface?.anchor ?? null}
          placement={statusSurface?.placement ?? "sidebar"}
          onClose={closeStatusSurface}
          onRefreshPreviews={() => void builds.refresh()}
          statusContent={
            <StatusDetails
              status={systemStatus}
              connected={connected}
              accounts={accounts}
              defaultAccount={defaultAccount}
              onSetDefault={setDefaultAccount}
            />
          }
          previewsContent={
            <PreviewsList
              builds={builds}
              workspaces={workspaces}
              projects={projects}
              onClose={closeStatusSurface}
            />
          }
        />

        <AppOverlays
          overlays={overlays}
          server={server}
          activeWs={activeWs}
          openWorkspace={openWorkspace}
          composer={composer}
        />
      </div>
    </SessionLinkContext.Provider>
  );
}
