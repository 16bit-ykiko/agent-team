import { Component, memo, useCallback, useContext, useMemo, type ReactNode } from "react";
import type { AgentInfo, Message } from "../state/useServer";
import { toolNameOf } from "../state/stream";
import { copySelectionAsMarkdown } from "./clipboard";
import { MdBlock, StreamingMdBlock } from "./markdown";
import { ImagePreview } from "../media/MediaView";
import { AgentAvatar, Avatar } from "../workspace/avatar";
import { formatDuration, shortModel } from "../format";
import { backendOfModel } from "../workspace/ModelPicker";
import { EventItem, LiveThinking } from "./renderers/EventDetails";
import {
  CALL_SHOWN_AFTER_S,
  MessageStatus,
  WaitingIndicator,
  buildMessageSegments,
  progressOf,
  renderMentionContent,
  runningCall,
  systemAvatar,
  workInFlight,
} from "./renderers/MessageMeta";
import { BannerItem, PanelActionItem } from "./renderers/PanelActions";
import { StepGroup } from "./renderers/StepGroup";
import { SubAgentItem } from "./renderers/SubagentCard";
import {
  ORIGIN_GLYPH,
  SessionLinkContext,
  TurnRunningContext,
  bannerFirstLine,
  bannerFolds,
  chipLabelFor,
  originLabel,
  useElapsed,
  type LiveBlock,
  type SessionLinks,
} from "./renderers/shared";

export {
  BannerItem,
  EventItem,
  LiveThinking,
  MessageStatus,
  PanelActionItem,
  SessionLinkContext,
  StepGroup,
  SubAgentItem,
  bannerFirstLine,
  bannerFolds,
  chipLabelFor,
  originLabel,
  type LiveBlock,
  type SessionLinks,
};

// One broken message (an old persisted event missing a field, an unexpected
// shape) must not blank the whole transcript.
export class MessageBoundary extends Component<
  { children: ReactNode; messageId: string },
  { failed: boolean }
> {
  state = { failed: false };
  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }
  componentDidCatch(err: unknown): void {
    console.error("[render] message", this.props.messageId, err);
  }
  render(): ReactNode {
    if (this.state.failed) {
      return <div className="message-render-error">This message could not be rendered.</div>;
    }
    return this.props.children;
  }
}

export const MessageItem = memo(function MessageItem({
  msg,
  agents,
  compact,
  highlight,
  pickMode,
  wholePickOrder,
  onToggleWholePick,
  onQuote,
  onLoadSubagentEvents,
  onCancelSubagent,
  onCancelQueued,
  onLoadDetails,
  onOpenWorkspace,
  onOpenAgent,
}: {
  msg: Message;
  agents: AgentInfo[];
  compact?: boolean;
  highlight?: boolean;
  pickMode?: boolean;
  wholePickOrder?: number;
  onToggleWholePick?: (msg: Message) => void;
  onOpenWorkspace?: (workspaceId: string) => void;
  onOpenAgent?: (agentId: string, anchor: HTMLElement) => void;
  onQuote?: (msg: Message) => void;
  onLoadSubagentEvents?: (messageId: string, taskId: string) => void;
  onCancelSubagent?: (agentId: string, taskId: string) => void;
  onCancelQueued?: (messageId: string) => void;
  onLoadDetails?: (messageId: string) => void;
}) {
  const handleLoadEvents = useCallback(
    (taskId: string) => onLoadSubagentEvents?.(msg.id, taskId),
    [msg.id, onLoadSubagentEvents],
  );
  // Only wired while the message is a summary; once details arrive the
  // prop becomes undefined and the items render their bodies directly.
  const summarized = msg.detail === "summary";
  const handleLoadDetails = useMemo(
    () => (summarized && onLoadDetails ? () => onLoadDetails(msg.id) : undefined),
    [summarized, onLoadDetails, msg.id],
  );
  const outerLinks = useContext(SessionLinkContext);
  const sessionLinks = useMemo(
    () => ({ ...outerLinks, ...(onOpenWorkspace && { open: onOpenWorkspace }) }),
    [outerLinks, onOpenWorkspace],
  );
  const agentId = msg.agentId;
  const handleCancelSubagent = useMemo(
    () =>
      onCancelSubagent && agentId
        ? (taskId: string) => onCancelSubagent(agentId, taskId)
        : undefined,
    [agentId, onCancelSubagent],
  );

  // What the turn is doing, as its backend says ("Bash · 42s"); otherwise
  // the call it has been waiting on for a while, by the call's own start.
  const waitingOn =
    msg.status === "streaming" && !agents.find((a) => a.id === msg.agentId)?.activity
      ? runningCall(msg.events ?? [])
      : null;
  const waited = useElapsed(waitingOn?.startedAt);

  if (msg.kind === "system") {
    const [avatar, text] = systemAvatar(msg.content);
    return (
      <div className="system-message">
        {avatar && <img className="system-avatar" src={avatar} alt="" />}
        <MdBlock>{text}</MdBlock>
      </div>
    );
  }

  const isUser = msg.kind === "user";
  const from = isUser ? msg.from : undefined;
  const agent = !isUser ? agents.find((a) => a.id === msg.agentId) : null;
  const streaming = msg.status === "streaming";
  const thinkingLive = streaming && msg.liveThinking != null;

  const events = msg.events ?? [];
  const activity = !streaming
    ? null
    : (agent?.activity ??
      (waitingOn && waited >= CALL_SHOWN_AFTER_S
        ? `${chipLabelFor(toolNameOf(waitingOn) ?? "tool")} · ${formatDuration(waited * 1000)}`
        : null));
  const detailEvents = events.filter(
    (e) => e.kind !== "text" && e.kind !== "text_delta" && e.kind !== "thinking_delta",
  );

  const body = msg.content ?? "";
  const { segments, joinsLastEvents } = isUser
    ? { segments: [], joinsLastEvents: false }
    : buildMessageSegments(body, detailEvents, streaming);

  let liveAt = -1;
  if (thinkingLive) {
    if (segments.length === 0) segments.push({ text: "", events: [] });
    liveAt = joinsLastEvents ? segments.length - 2 : segments.length - 1;
  }
  const liveBlock = thinkingLive
    ? { text: msg.liveThinking!, since: msg.liveThinkingSince! }
    : undefined;

  const time = new Date(msg.timestamp).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
  });

  const quoteButton =
    !pickMode && !isUser && onQuote && segments.length > 0 ? (
      <button className="btn-quote" title="Quote this message" onClick={() => onQuote(msg)}>
        ↩
      </button>
    ) : null;

  const hasStatus = !isUser && Boolean(msg.effort || msg.fast || msg.context);

  const avatarEl = from ? (
    <div className="avatar-user avatar-from">{ORIGIN_GLYPH[from.role]}</div>
  ) : isUser ? (
    <div className="avatar-user avatar-user-img">
      <img src="avatars/ykiko.jpg" alt="You" />
    </div>
  ) : agent ? (
    onOpenAgent ? (
      <button
        type="button"
        className="message-avatar-btn"
        title={`Inspect ${agent.name}`}
        aria-label={`Inspect ${agent.name}`}
        onClick={(e) => onOpenAgent(agent.id, e.currentTarget)}
      >
        <AgentAvatar agent={agent} size={32} />
      </button>
    ) : (
      <AgentAvatar agent={agent} size={32} />
    )
  ) : (
    <div className="avatar-user">?</div>
  );

  const canPickWhole = !!body.trim() || (msg.images?.length ?? 0) > 0;
  const wholePickButton =
    pickMode && onToggleWholePick && canPickWhole ? (
      <button
        type="button"
        className={`pick-msg-toggle${wholePickOrder != null ? " is-picked" : ""}`}
        aria-pressed={wholePickOrder != null}
        title={wholePickOrder != null ? "取消选择整条消息" : "选择整条消息"}
        onClick={() => onToggleWholePick(msg)}
      >
        {wholePickOrder != null ? (
          <span className="pick-order-badge">{wholePickOrder}</span>
        ) : (
          <span className="pick-msg-dot" aria-hidden="true" />
        )}
        <span>整条</span>
      </button>
    ) : null;

  return (
    <SessionLinkContext.Provider value={sessionLinks}>
      <TurnRunningContext.Provider value={streaming}>
        <div
          id={`msg-${msg.id}`}
          data-pick-whole-order={wholePickOrder != null ? String(wholePickOrder) : undefined}
          className={`message${isUser ? " message-user" : " message-agent"}${compact ? " message-compact" : ""}${highlight ? " message-highlight" : ""}${msg.status === "queued" ? " message-queued" : ""}${msg.status === "error" ? " message-error" : ""}${wholePickOrder != null ? " message-picked" : ""}`}
        >
          {!compact && (
            <div className="message-head">
              <div className="message-avatar">{avatarEl}</div>
              <div className="message-meta">
                <div className="message-header">
                  {isUser ? (
                    <>
                      {from ? (
                        <button
                          className="message-author from-author"
                          title="Open that session"
                          onClick={() => onOpenWorkspace?.(from.workspaceId)}
                        >
                          {originLabel(from)}
                        </button>
                      ) : (
                        <span className="message-author user-author">You</span>
                      )}
                      {msg.status === "queued" && (
                        <span
                          className="queued-badge"
                          title={msg.steering ? "Sent into the running turn" : undefined}
                        >
                          queued
                          {onCancelQueued && !msg.steering && (
                            <button
                              className="queued-cancel"
                              title="Remove from queue"
                              onClick={() => onCancelQueued(msg.id)}
                            >
                              ✕
                            </button>
                          )}
                        </span>
                      )}
                    </>
                  ) : agent ? (
                    <>
                      <span className="message-author" style={{ color: agent.color }}>
                        {agent.name}
                      </span>
                      {(() => {
                        const modelId = msg.model ?? agent.model;
                        return (
                          <span
                            className={`message-model mb-${backendOfModel(modelId)}`}
                            title={modelId}
                          >
                            {shortModel(modelId)}
                          </span>
                        );
                      })()}
                    </>
                  ) : null}
                  <span className="message-time">{time}</span>
                  {streaming && <span className="streaming-dot" />}
                  {activity && <span className="activity-label">{activity}</span>}
                  {wholePickButton}
                  {!streaming && quoteButton}
                </div>
                {hasStatus && <MessageStatus msg={msg} />}
              </div>
            </div>
          )}
          <div className="message-body">
            {compact && (
              <>
                <div className="compact-header">
                  <span className="message-time">{time}</span>
                  {streaming && <span className="streaming-dot" />}
                  {activity && <span className="activity-label">{activity}</span>}
                  {wholePickButton}
                  {!streaming && quoteButton}
                </div>
                {hasStatus && <MessageStatus msg={msg} />}
              </>
            )}

            {msg.forwardRef && (
              <div className="forward-ref">
                <span className="forward-ref-icon">↩</span>
                <span className="forward-ref-agent">
                  <Avatar
                    avatar={msg.forwardRef.fromAvatar}
                    color={
                      agents.find((a) => a.name === msg.forwardRef!.fromAgent)?.color ??
                      "transparent"
                    }
                    name={msg.forwardRef.fromAgent}
                    size={16}
                  />
                  {msg.forwardRef.fromAgent}
                </span>
                <span className="forward-ref-preview">{msg.forwardRef.preview}</span>
              </div>
            )}

            {streaming &&
              !thinkingLive &&
              !msg.content &&
              detailEvents.length === 0 &&
              (activity ? (
                <div className="working-indicator">{activity}</div>
              ) : (
                <WaitingIndicator progress="start" immediate />
              ))}

            {msg.images && msg.images.length > 0 && (
              <div className="msg-images">
                {msg.images.map((img, i) => (
                  <ImagePreview
                    key={i}
                    rawUrl={img.url}
                    alt={img.name}
                    path={img.name || img.url}
                    previewWidth={480}
                    className="msg-image-item"
                  />
                ))}
              </div>
            )}

            {isUser
              ? msg.content && (
                  <div className="message-content" onCopy={copySelectionAsMarkdown}>
                    {renderMentionContent(msg.content, agents)}
                  </div>
                )
              : segments.length > 0 && (
                  <div className="message-content" onCopy={copySelectionAsMarkdown}>
                    {segments.map((seg, si) => (
                      <div key={si}>
                        {seg.text &&
                          (streaming ? (
                            <StreamingMdBlock>{seg.text}</StreamingMdBlock>
                          ) : (
                            <MdBlock>{seg.text}</MdBlock>
                          ))}
                        {(seg.events.length > 0 || si === liveAt) && (
                          <StepGroup
                            group={{ step: si, events: seg.events }}
                            onLoadEvents={handleLoadEvents}
                            onCancelSubagent={handleCancelSubagent}
                            onLoadDetails={handleLoadDetails}
                            live={si === liveAt ? liveBlock : undefined}
                          />
                        )}
                      </div>
                    ))}
                  </div>
                )}
            {streaming &&
              !thinkingLive &&
              !activity &&
              (msg.content || detailEvents.length > 0) &&
              !workInFlight(detailEvents) && <WaitingIndicator progress={progressOf(msg)} />}
          </div>
        </div>
      </TurnRunningContext.Provider>
    </SessionLinkContext.Provider>
  );
});
