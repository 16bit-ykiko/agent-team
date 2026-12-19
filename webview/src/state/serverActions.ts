import { useCallback } from "react";
import type { useConnection } from "./connection";

export function useServerActions(
  { send, sendWhenLive }: ReturnType<typeof useConnection>,
  handleServerMessage: (frame: Record<string, unknown>) => void,
  markLoading: (wsId: string) => void,
  setLastError: (message: string | null) => void,
  latest: React.RefObject<{ query?: string; prefix?: string }>,
) {
  return {
    clearError: useCallback(() => setLastError(null), [setLastError]),
    loadMessages: useCallback(
      (wsId: string, before?: number, pageSize?: number) => {
        // Small screens get smaller first pages; scrolling back fetches more.
        const limit = pageSize ?? (before ? 50 : window.innerWidth < 768 ? 25 : 50);

        if (send({ type: "load_messages", workspaceId: wsId, before, limit }) && before != null)
          markLoading(wsId);
      },
      [send, markLoading],
    ),
    loadMessageDetails: useCallback(
      (wsId: string, messageId: string) =>
        send({ type: "load_message_details", workspaceId: wsId, messageId }),
      [send],
    ),
    loadSubagentEvents: useCallback(
      (wsId: string, messageId: string, taskId: string) =>
        send({ type: "load_subagent_events", workspaceId: wsId, messageId, taskId }),
      [send],
    ),
    cancelSubagent: useCallback(
      (wsId: string, agentId: string, taskId: string) => {
        if (wsId === "replay-demo") {
          // Demo workspace exists only client-side; emulate the stop locally.
          void import("../dev/replayFixture").then(({ cancelDemoSubagent }) =>
            cancelDemoSubagent(handleServerMessage, taskId),
          );
          return;
        }
        send({ type: "cancel_subagent", workspaceId: wsId, agentId, taskId });
      },
      [send, handleServerMessage],
    ),
    // Plays the synthetic rendering-review fixture through the same dispatch
    // path as live server frames. Returns the demo workspace id.
    startReplayDemo: useCallback(() => {
      void import("../dev/replayFixture").then(({ startDemoReplay }) =>
        startDemoReplay(handleServerMessage).catch((e) => console.error("[replay-demo]", e)),
      );
      return "replay-demo";
    }, [handleServerMessage]),
    createWorkspace: useCallback(
      (name: string, path: string, hostId?: string, projectName?: string) =>
        send({ type: "create_workspace", name, path, hostId, projectName }),
      [send],
    ),
    renameProject: useCallback(
      (projectId: string, name: string) => send({ type: "rename_project", projectId, name }),
      [send],
    ),
    deleteProject: useCallback(
      (projectId: string) => send({ type: "delete_project", projectId }),
      [send],
    ),
    cancelQueued: useCallback(
      (wsId: string, messageId: string) =>
        send({ type: "cancel_queued", workspaceId: wsId, messageId }),
      [send],
    ),

    searchServer: useCallback(
      (query: string) => {
        latest.current.query = query;
        return send({ type: "search", query });
      },
      [latest, send],
    ),
    listDirs: useCallback(
      (prefix: string) => {
        latest.current.prefix = prefix;
        return send({ type: "list_dirs", prefix });
      },
      [latest, send],
    ),
    deleteWorkspace: useCallback(
      (id: string) => send({ type: "delete_workspace", workspaceId: id }),
      [send],
    ),
    addAgent: useCallback(
      (
        wsId: string,
        name: string,
        model: string,
        avatar: string,
        color: string,
        account?: string,
        effort?: string,
      ) =>
        send({ type: "add_agent", workspaceId: wsId, name, model, avatar, color, account, effort }),
      [send],
    ),
    setDefaultAccount: useCallback(
      (account: string | null) => send({ type: "set_default_account", account }),
      [send],
    ),
    removeAgent: useCallback(
      (wsId: string, agentId: string) => send({ type: "remove_agent", workspaceId: wsId, agentId }),
      [send],
    ),
    // Resolves to whether the message went out; the caller keeps the draft
    // otherwise. A socket under probe may be dead (the phone just woke up),
    // so a send waits for the verdict rather than writing into it.
    sendMessage: useCallback(
      async (
        wsId: string,
        content: string,
        target?: string,
        images?: Array<{ name: string; url: string }>,
        quote?: { messageId: string; agentId: string | null; content: string },
      ): Promise<boolean> => {
        const sent = await sendWhenLive({
          type: "send_message",
          workspaceId: wsId,
          content,
          target,
          images,
          quote,
        });
        if (!sent) setLastError("Not connected: the message was not sent");
        return sent;
      },

      [sendWhenLive, setLastError],
    ),
    forwardMessage: useCallback(
      (wsId: string, messageId: string, targetAgentId: string) =>
        send({ type: "forward_message", workspaceId: wsId, messageId, targetAgentId }),
      [send],
    ),
    abort: useCallback(
      (wsId: string, agentId?: string) => send({ type: "abort", workspaceId: wsId, agentId }),
      [send],
    ),
    // Stop the running turn only; background tasks and wake-ups go on.
    interrupt: useCallback(
      (wsId: string, agentId?: string) => send({ type: "interrupt", workspaceId: wsId, agentId }),
      [send],
    ),
    markSeen: useCallback((wsId: string) => send({ type: "mark_seen", workspaceId: wsId }), [send]),
    cancelWakeup: useCallback(
      (wsId: string, agentId: string) =>
        send({ type: "cancel_wakeup", workspaceId: wsId, agentId }),
      [send],
    ),
    clearContext: useCallback(
      (wsId: string, agentId: string) =>
        send({ type: "clear_context", workspaceId: wsId, agentId }),
      [send],
    ),
    restartServer: useCallback(() => send({ type: "restart_server" }), [send]),
    archiveWorkspace: useCallback(
      (wsId: string) => send({ type: "archive_workspace", workspaceId: wsId }),
      [send],
    ),
    unarchiveWorkspace: useCallback(
      (wsId: string) => send({ type: "unarchive_workspace", workspaceId: wsId }),
      [send],
    ),
    setReporting: useCallback(
      (wsId: string, reports: boolean) =>
        send({ type: "set_reporting", workspaceId: wsId, reports }),
      [send],
    ),
    // One project's archived sessions, or (null) those in no project.
    purgeArchived: useCallback(
      (projectId: string | null) => send({ type: "purge_archived", projectId }),
      [send],
    ),
    archiveProject: useCallback(
      (projectId: string, archived: boolean) =>
        send({ type: "archive_project", projectId, archived }),
      [send],
    ),
  };
}
