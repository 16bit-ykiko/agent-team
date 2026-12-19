import { useRef, useCallback, useMemo } from "react";
import { type Message, type AgentInfo, type Workspace } from "../state/useServer";
import { FileOpenContext } from "../chat/fileRef";
import { MediaUrlContext, workspaceMediaUrl } from "../media/mediaUrl";
import { MessageItem, MessageBoundary } from "../chat/messages";
import { HistoryHint } from "../chat/HistoryHint";
import type { Server } from "../state/useServer";
import type { MessagePicks } from "../composer/useMessagePicks";
import type { useTranscriptScroll } from "./useTranscriptScroll";

export function Transcript({
  activeWs,
  server,
  picks,
  handleQuote,
  openWorkspace,
  openAgentFromChat,
  messagesContainerRef,
  scroll,
  fileOpener,
}: {
  activeWs: Workspace;
  server: Server;
  picks: MessagePicks;
  handleQuote: (msg: Message) => void;
  openWorkspace: (id: string) => void;
  openAgentFromChat: (agentId: string, anchor: HTMLElement) => void;
  messagesContainerRef: React.RefObject<HTMLDivElement | null>;
  scroll: ReturnType<typeof useTranscriptScroll>;
  fileOpener: (wsId: string) => (ref: string) => void;
}) {
  const { workspaces, loadSubagentEvents, cancelSubagent, cancelQueued, loadMessageDetails } =
    server;
  const { pickMode, handleMessagesPickClick, wholePickOrders, handleToggleWholePick } = picks;
  const { onMessagesScrollTrack, highlightMsgId, messagesEndRef } = scroll;
  const mediaUrlOf = useMemo(() => {
    const byWs = new Map<string, (src: string) => string | null>();
    return (wsId: string) => {
      let fn = byWs.get(wsId);
      if (!fn) {
        fn = (src) => workspaceMediaUrl(wsId, src);
        byWs.set(wsId, fn);
      }
      return fn;
    };
  }, []);
  const workspaceIds = useMemo(() => new Set(workspaces.map((w) => w.id)), [workspaces]);
  const activeWsRef = useRef(activeWs);
  activeWsRef.current = activeWs;

  // Message props must keep their identity across stream frames, or every
  // memoized MessageItem re-renders on each one. Handlers read the active
  // workspace at call time; settled messages get an agents list that only
  // changes when an agent's name, look or model does, not with its
  // activity, which ticks every second while a tool runs.
  const onLoadSubagentEvents = useCallback(
    (messageId: string, taskId: string) => {
      const ws = activeWsRef.current;
      if (ws) loadSubagentEvents(ws.id, messageId, taskId);
    },
    [loadSubagentEvents],
  );
  const onCancelSubagent = useCallback(
    (agentId: string, taskId: string) => {
      const ws = activeWsRef.current;
      if (ws) cancelSubagent(ws.id, agentId, taskId);
    },
    [cancelSubagent],
  );
  const onCancelQueued = useCallback(
    (messageId: string) => {
      const ws = activeWsRef.current;
      if (ws) cancelQueued(ws.id, messageId);
    },
    [cancelQueued],
  );
  const onLoadDetails = useCallback(
    (messageId: string) => {
      const ws = activeWsRef.current;
      if (ws) loadMessageDetails(ws.id, messageId);
    },
    [loadMessageDetails],
  );
  const agentsLook = (activeWs?.agents ?? [])
    .map((a) => [a.id, a.name, a.avatar, a.color, a.model].join("\u0000"))
    .join("\n");
  const settledAgents = useMemo<AgentInfo[]>(
    () => activeWs?.agents ?? [],
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on how the agents look; see above
    [agentsLook],
  );

  return (
    <div
      className={pickMode ? "messages is-pick-mode" : "messages"}
      ref={messagesContainerRef}
      onScroll={onMessagesScrollTrack}
      onClickCapture={pickMode ? handleMessagesPickClick : undefined}
    >
      <FileOpenContext.Provider value={fileOpener(activeWs.id)}>
        <MediaUrlContext.Provider value={mediaUrlOf(activeWs.id)}>
          {(() => {
            const msgs = activeWs.messages;
            const total = msgs.length;
            if (!activeWs.messagesLoaded) {
              return <HistoryHint hasMore={false} loading={false} loaded={false} count={0} />;
            }
            if (total === 0) {
              return (
                <div className="empty-state">
                  {activeWs.agents.length === 0
                    ? "Add an agent to get started."
                    : "Send a message to start working."}
                </div>
              );
            }
            return (
              <>
                <HistoryHint
                  hasMore={!!activeWs.hasMore}
                  loading={!!activeWs.loadingOlder}
                  loaded
                  count={total}
                />
                {msgs.map((msg, i) => {
                  const prev = i > 0 ? msgs[i - 1] : null;
                  const compact =
                    !!prev &&
                    msg.kind === "agent" &&
                    prev.kind === "agent" &&
                    !!msg.turnId &&
                    msg.turnId === prev.turnId;
                  const item = (
                    <MessageItem
                      msg={msg}
                      agents={msg.status === "streaming" ? activeWs.agents : settledAgents}
                      compact={compact}
                      highlight={msg.id === highlightMsgId}
                      pickMode={pickMode}
                      wholePickOrder={wholePickOrders.get(msg.id)}
                      onToggleWholePick={handleToggleWholePick}
                      onQuote={handleQuote}
                      onLoadSubagentEvents={onLoadSubagentEvents}
                      onCancelSubagent={onCancelSubagent}
                      onCancelQueued={onCancelQueued}
                      onLoadDetails={onLoadDetails}
                      onOpenWorkspace={openWorkspace}
                      onOpenAgent={openAgentFromChat}
                    />
                  );
                  const from = msg.from?.workspaceId;
                  return (
                    <MessageBoundary key={msg.id} messageId={msg.id}>
                      {from && from !== activeWs.id && workspaceIds.has(from) ? (
                        <FileOpenContext.Provider value={fileOpener(from)}>
                          <MediaUrlContext.Provider value={mediaUrlOf(from)}>
                            {item}
                          </MediaUrlContext.Provider>
                        </FileOpenContext.Provider>
                      ) : (
                        item
                      )}
                    </MessageBoundary>
                  );
                })}
              </>
            );
          })()}
        </MediaUrlContext.Provider>
      </FileOpenContext.Provider>
      <div ref={messagesEndRef} />
    </div>
  );
}
