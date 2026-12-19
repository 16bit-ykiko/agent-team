import { lazy, useState, useRef, useEffect, useCallback, useMemo } from "react";
import { type IssueModules, type Project, type Workspace } from "../state/useServer";
import { isAgentActive } from "../workspace/agents";
import { AgentPopover, type AgentPopoverActions } from "../workspace/AgentPopover";
import { primaryObjectiveId } from "../panels/scope";
import { AddAgentDialog, CreateWorkspaceDialog, ConfirmDialog } from "../workspace/dialogs";
import { LazyView } from "./LazyView";
import type { SessionInfo } from "../project/BoardPage";
import { uploadSnapshot } from "../dev/debugSnapshot";
import type { Server } from "../state/useServer";
import type { ComposerState } from "../composer/useComposer";

const BoardPage = lazy(async () => ({ default: (await import("../project/BoardPage")).BoardPage }));

const NO_ISSUES: IssueModules = [];

export type Overlays = ReturnType<typeof useOverlays>;
export function useOverlays({ projects, lastError, clearError }: Server) {
  // The archived sessions a Clear asked to delete: a project's, or (null)
  // those in no project.
  const [purgeScope, setPurgeScope] = useState<{ projectId: string | null } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(null), 8000);
    return () => clearTimeout(t);
  }, [notice]);
  const takeSnapshot = useCallback(() => {
    uploadSnapshot().then(
      (p) => setNotice(`Snapshot saved: ${p}`),
      (e) => setNotice(`Snapshot failed: ${e instanceof Error ? e.message : e}`),
    );
  }, []);

  // Server errors (busy agent, cancel failures...) were previously only
  // logged to the console; surface them as a dismissible toast.
  useEffect(() => {
    if (!lastError) return;
    const t = setTimeout(clearError, 6000);
    return () => clearTimeout(t);
  }, [lastError, clearError]);
  const [showCreate, setShowCreate] = useState(false);
  const [createInPath, setCreateInPath] = useState<string | undefined>(undefined);
  // The workspace the Add Agent dialog is open for.
  const [addAgentFor, setAddAgentFor] = useState<string | null>(null);
  const agentsChipRef = useRef<HTMLButtonElement>(null);
  const [agentPopover, setAgentPopover] = useState<{
    anchor: HTMLElement | null;
    align: "left" | "right";
    agentId: string | null;
  } | null>(null);
  const closeAgentPopover = useCallback(() => setAgentPopover(null), []);
  const toggleAgentsPopover = useCallback(() => {
    setAgentPopover((cur) =>
      cur && cur.align === "right" && cur.agentId === null
        ? null
        : { anchor: agentsChipRef.current, align: "right", agentId: null },
    );
  }, []);
  const openAgentFromChat = useCallback((agentId: string, anchor: HTMLElement) => {
    setAgentPopover((cur) =>
      cur && cur.anchor === anchor && cur.agentId === agentId
        ? null
        : { anchor, align: "left", agentId },
    );
  }, []);
  // The project whose board page is open, whichever workspace is.
  const [requestedBoard, setBoardProjectId] = useState<string | null>(null);
  const boardProjectId = projects.find((p) => p.id === requestedBoard)?.id ?? null;
  useEffect(() => {
    if (requestedBoard && !boardProjectId) setBoardProjectId(null);
  }, [requestedBoard, boardProjectId]);
  const closeBoard = useCallback(() => setBoardProjectId(null), []);
  const [deletingProjectId, setDeletingProjectId] = useState<string | null>(null);
  const closeDeleteProject = useCallback(() => setDeletingProjectId(null), []);
  const projectsRef = useRef(projects);
  projectsRef.current = projects;
  // A lead whose project has not arrived yet has nothing to delete.
  const askDeleteProject = useCallback((id: string) => {
    if (projectsRef.current.some((p) => p.id === id)) setDeletingProjectId(id);
  }, []);
  const onCreateWorkspace = useCallback(() => {
    setCreateInPath(undefined);
    setShowCreate(true);
  }, []);
  const onCreateWorkspaceIn = useCallback((cwd: string) => {
    setCreateInPath(cwd);
    setShowCreate(true);
  }, []);
  const onPurgeArchived = useCallback(
    (projectId: string | null) => setPurgeScope({ projectId }),
    [],
  );
  const closePurge = useCallback(() => setPurgeScope(null), []);

  return {
    notice,
    setNotice,
    takeSnapshot,
    agentsChipRef,
    agentPopover,
    closeAgentPopover,
    toggleAgentsPopover,
    openAgentFromChat,
    boardProjectId,
    setBoardProjectId,
    closeBoard,
    askDeleteProject,
    showCreate,
    setShowCreate,
    createInPath,
    onCreateWorkspace,
    onCreateWorkspaceIn,
    onPurgeArchived,
    closePurge,
    purgeScope,
    addAgentFor,
    setAddAgentFor,
    closeDeleteProject,
    deletingProjectId,
    setDeletingProjectId,
  };
}

export function Notices({ overlays, server }: { overlays: Overlays; server: Server }) {
  const { notice, setNotice } = overlays;
  const { lastError, clearError } = server;
  return (
    <>
      {notice && (
        <div className="info-toast" onClick={() => setNotice(null)} title="Dismiss">
          {notice}
        </div>
      )}
      {lastError && (
        <div className="error-toast" onClick={clearError} title="Dismiss">
          ⚠ {lastError}
        </div>
      )}
    </>
  );
}

export function AppOverlays({
  overlays,
  server,
  activeWs,
  openWorkspace,
  composer,
}: {
  overlays: Overlays;
  server: Server;
  activeWs: Workspace | undefined;
  openWorkspace: (id: string) => void;
  composer: ComposerState;
}) {
  const {
    agentPopover,
    closeAgentPopover,
    boardProjectId,
    setBoardProjectId,
    closeBoard,
    showCreate,
    setShowCreate,
    createInPath,
    closePurge,
    purgeScope,
    addAgentFor,
    setAddAgentFor,
    closeDeleteProject,
    deletingProjectId,
    setDeletingProjectId,
  } = overlays;
  const {
    projects,
    workspaces,
    renameProject,
    deleteProject,
    hosts,
    createWorkspace,
    listDirs,
    dirSuggestions,
    purgeArchived,
    connected,
    models,
    issues,
    presets,
    accounts,
    addAgent,
    interrupt,
    clearContext,
    removeAgent,
    sendMessage,
    cancelSubagent,
    cancelWakeup,
    abort,
    archiveProject,
  } = server;
  const projectFolders = useMemo(
    () => [
      ...projects.map((p) => p.root),
      ...workspaces.filter((w) => w.projectLink).map((w) => w.cwd),
    ],
    [projects, workspaces],
  );
  const boardProject = projects.find((p) => p.id === boardProjectId);
  const onRenameProject = useCallback(
    (name: string) => {
      if (boardProjectId) renameProject(boardProjectId, name);
    },
    [boardProjectId, renameProject],
  );
  const onDeleteBoardProject = useCallback(() => {
    if (boardProjectId) setDeletingProjectId(boardProjectId);
  }, [boardProjectId, setDeletingProjectId]);
  // Sessions as the board shows them, stable across stream frames.
  const sessionsKey = workspaces
    .map((w) => {
      const state =
        w.archivedAt != null ? "archived" : w.agents.some(isAgentActive) ? "working" : "idle";
      return `${w.id}\u0000${w.name}\u0000${state}`;
    })
    .join("\u0001");
  const boardSessions = useMemo(
    () =>
      new Map(
        sessionsKey
          .split("\u0001")
          .filter(Boolean)
          .map((e) => {
            const [id, name, state] = e.split("\u0000");
            return [id, { name, state } as SessionInfo];
          }),
      ),
    [sessionsKey],
  );
  const agentActions = useMemo<AgentPopoverActions>(
    () => ({
      onStop: (id) => void interrupt(id),
      onAddAgent: (id) => setAddAgentFor(id),
      onClearContext: (id, agentId) => clearContext(id, agentId),
      onRemoveAgent: (id, agentId) => removeAgent(id, agentId),
      // Through the chat, so the switch shows where it happened.
      onSetModel: (id, agentId, model) => void sendMessage(id, `/model ${model}`, agentId),
      onSetEffort: (id, agentId, effort) => void sendMessage(id, `/effort ${effort}`, agentId),
      onStopTask: (id, agentId, taskId) => cancelSubagent(id, agentId, taskId),
      onCancelWake: (id, agentId) => cancelWakeup(id, agentId),
      onStopAll: (id) => abort(id),
    }),
    [
      interrupt,
      clearContext,
      removeAgent,
      sendMessage,
      cancelSubagent,
      cancelWakeup,
      abort,
      setAddAgentFor,
    ],
  );
  const onArchiveBoardProject = useCallback(
    (archived: boolean) => {
      if (boardProjectId) archiveProject(boardProjectId, archived);
    },
    [boardProjectId, archiveProject],
  );

  const { getText, insertText } = composer;
  const projectsRef = useRef(projects);
  projectsRef.current = projects;
  const askLead = useCallback(
    (objectiveId: string) => {
      const leadId = projectsRef.current.find((p) => p.id === boardProjectId)?.leadWorkspaceId;
      if (!leadId) return;
      const draft = getText(leadId);
      const text = draft.trim()
        ? `${draft.trimEnd()}\nAbout ${objectiveId}: `
        : `About ${objectiveId}: `;
      setBoardProjectId(null);

      insertText(leadId, text);
      openWorkspace(leadId);
    },
    [boardProjectId, getText, insertText, openWorkspace, setBoardProjectId],
  );
  const openSessionFromBoard = useCallback(
    (id: string) => {
      setBoardProjectId(null);
      openWorkspace(id);
    },
    [openWorkspace, setBoardProjectId],
  );

  return (
    <>
      {showCreate && (
        <CreateWorkspaceDialog
          hosts={hosts}
          onClose={() => setShowCreate(false)}
          onCreate={createWorkspace}
          onListDirs={listDirs}
          dirSuggestions={dirSuggestions}
          initialPath={createInPath}
          projectFolders={projectFolders}
        />
      )}

      {purgeScope && (
        <ConfirmDialog
          title="Delete archived sessions"
          body={purgeBody(workspaces, projects, purgeScope.projectId)}
          confirmLabel="Delete all"
          danger
          onConfirm={() => purgeArchived(purgeScope.projectId)}
          onClose={closePurge}
        />
      )}

      {activeWs && agentPopover && (
        <AgentPopover
          session={activeWs}
          connected={connected}
          models={models}
          actions={agentActions}
          anchor={agentPopover.anchor}
          align={agentPopover.align}
          initialAgentId={agentPopover.agentId}
          onClose={closeAgentPopover}
        />
      )}

      {boardProject && (
        <LazyView key={boardProject.id} name="objectives" closeBoard={closeBoard}>
          <BoardPage
            project={boardProject}
            issues={issues[boardProject.id] ?? NO_ISSUES}
            sessions={boardSessions}
            initialObjectiveId={
              activeWs && activeWs.projectLink?.projectId === boardProject.id
                ? primaryObjectiveId(activeWs.id, boardProject.objectives)
                : null
            }
            onClose={closeBoard}
            onOpenSession={openSessionFromBoard}
            onAskLead={
              boardProject.leadWorkspaceId &&
              workspaces.some((w) => w.id === boardProject.leadWorkspaceId)
                ? askLead
                : null
            }
            onRename={onRenameProject}
            onArchive={onArchiveBoardProject}
            onDelete={onDeleteBoardProject}
          />
        </LazyView>
      )}

      {deletingProjectId &&
        (() => {
          const project = projects.find((p) => p.id === deletingProjectId);
          if (!project) return null;
          const sessions = workspaces.filter(
            (w) => w.projectLink?.projectId === project.id && w.projectLink.role === "worker",
          ).length;
          const kept =
            sessions === 0
              ? ""
              : sessions === 1
                ? " The session it started stays as a plain workspace."
                : ` The ${sessions} sessions it started stay as plain workspaces.`;
          return (
            <ConfirmDialog
              title={`Delete project ${project.name}`}
              body={`Deletes its lead session, objectives and notes.${kept}`}
              confirmLabel="Delete project"
              danger
              onConfirm={() => deleteProject(project.id)}
              onClose={closeDeleteProject}
            />
          );
        })()}

      {addAgentFor && (
        <AddAgentDialog
          presets={presets}
          models={models}
          accounts={accounts}
          onClose={() => setAddAgentFor(null)}
          onAdd={(name, model, avatar, color, account, effort) =>
            addAgent(addAgentFor, name, model, avatar, color, account, effort)
          }
        />
      )}
    </>
  );
}
function purgeBody(workspaces: Workspace[], projects: Project[], projectId: string | null): string {
  const known = new Set(projects.map((p) => p.id));
  const project = projects.find((p) => p.id === projectId);
  // A project's lead is never purged: the project goes with it.
  const doomed = workspaces.filter((w) => {
    const link = w.projectLink && known.has(w.projectLink.projectId) ? w.projectLink : null;
    if (w.archivedAt == null || link?.role === "lead") return false;
    return projectId === null ? !link : link?.projectId === projectId;
  });
  const whose = project ? ` of ${project.name}` : " that belong to no project";
  return `Permanently delete the ${doomed.length} archived session(s)${whose}, with their message history and logs.`;
}
