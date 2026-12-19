import { memo, useEffect, useState } from "react";
import type { StreamEvent } from "../../state/useServer";
import { splitEvents, timelineBlocks } from "../events";
import { formatRunTime } from "../../format";
import { MdBlock } from "../markdown";
import { EventItem } from "./EventDetails";
import { BannerItem, PanelActionItem } from "./PanelActions";

export const SubAgentItem = memo(function SubAgentItem({
  ev,
  onLoadEvents,
  onCancel,
  onLoadDetails,
}: {
  ev: StreamEvent;
  onLoadEvents?: (taskId: string) => void;
  onCancel?: (taskId: string) => void;
  onLoadDetails?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const sa = ev.subagent;
  // The server holds more of the transcript than the client (a summary
  // page, or a live tail that arrived after the summary).
  const needsLoad = !!sa && (sa.eventCount ?? 0) > (sa.events?.length ?? 0);
  useEffect(() => {
    if (open && needsLoad && onLoadEvents && sa?.taskId) onLoadEvents(sa.taskId);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- fetch once per open/needsLoad flip; sa and onLoadEvents change identity on every stream update
  }, [open, needsLoad]);
  if (!sa) return null;

  const isDone =
    ev.kind === "subagent_done" ||
    sa.status === "completed" ||
    sa.status === "failed" ||
    sa.status === "stopped";
  const isRunning = !isDone;
  const label = sa.agentType || "Agent";
  const statusIcon = isRunning
    ? "↻"
    : sa.status === "completed"
      ? "✓"
      : sa.status === "stopped"
        ? "◼"
        : "✗";
  const statusCls = isRunning ? "running" : (sa.status ?? "failed");

  const allInner = sa.events ?? [];
  // Subagents can spawn subagents of their own; fold their nested lifecycle
  // events into one entry each and render them as nested SubAgentItems.
  const { regular: innerEvents, subagents: nestedAgents } = splitEvents(allInner);
  const totalCount = allInner.length || sa.eventCount || 0;
  const thinkingEvts = innerEvents.filter((e) => e.kind === "thinking");
  const toolEvts = innerEvents.filter((e) => e.kind === "tool_use");
  const textEvts = innerEvents.filter((e) => e.kind === "text");

  const handleToggle = () => {
    const willOpen = !open;
    setOpen(willOpen);
    if (willOpen && onLoadDetails) onLoadDetails();
  };

  // Its time is in the header, measured from this run's start: the CLI's
  // counts from the first, a resumed agent's idle time between included.
  // Records from before it was measured: the CLI's time of a finished agent.
  const ran = sa.durationMs ?? (isRunning ? undefined : sa.usage?.durationMs);
  const usageStr = sa.usage
    ? `${Math.round(sa.usage.totalTokens / 1000)}k tokens · ${sa.usage.toolUses} tools`
    : null;

  const headerParts: string[] = [];
  if (sa.description) headerParts.push(sa.description);
  if (!sa.description && isRunning && sa.lastTool) headerParts.push(`using ${sa.lastTool}`);

  return (
    <div className={`subagent-item subagent-${statusCls}`}>
      <div className="subagent-header" onClick={handleToggle}>
        <span className="events-toggle">{open ? "▾" : "▸"}</span>
        <span className={`subagent-status-icon subagent-icon-${statusCls}`}>{statusIcon}</span>
        <span className="subagent-label">{label}</span>
        {headerParts.length > 0 && <span className="subagent-desc">{headerParts.join(" · ")}</span>}
        {totalCount > 0 && (
          <span className="subagent-counts">
            {allInner.length > 0
              ? [
                  thinkingEvts.length > 0 ? `${thinkingEvts.length} thinking` : null,
                  toolEvts.length > 0 ? `${toolEvts.length} tool(s)` : null,
                  textEvts.length > 0 ? `${textEvts.length} text` : null,
                  nestedAgents.length > 0 ? `${nestedAgents.length} subagent(s)` : null,
                ]
                  .filter(Boolean)
                  .join(" · ")
              : `${totalCount} event(s)`}
          </span>
        )}
        {ran != null && (
          <span className="subagent-time" title="How long it ran">
            {formatRunTime(ran)}
          </span>
        )}
        {isRunning && <span className="streaming-dot" />}
        {isRunning && onCancel && (
          <button
            className="btn-cancel-subagent"
            title="Cancel this subagent"
            onClick={(e) => {
              e.stopPropagation();
              onCancel(sa.taskId);
            }}
          >
            Cancel
          </button>
        )}
      </div>
      {open && (
        <div className="subagent-details">
          {sa.prompt && (
            <div className="subagent-prompt">
              <MdBlock>{sa.prompt}</MdBlock>
            </div>
          )}
          {(needsLoad || (!sa.prompt && sa.hasPrompt) || (!sa.summary && sa.summaryLength)) && (
            <div className="subagent-loading">Loading…</div>
          )}
          {allInner.length > 0 && (
            <div className="subagent-events">
              {timelineBlocks(allInner).map((block, bi) => {
                if (block.kind === "steps") {
                  return block.events.map((ie, i) => (
                    <EventItem key={`${bi}-${i}`} ev={ie} onLoadDetails={onLoadDetails} />
                  ));
                }
                if (block.kind === "banner")
                  return <BannerItem key={`b${bi}`} ev={block.ev} onLoadDetails={onLoadDetails} />;
                if (block.kind === "action") {
                  return (
                    <PanelActionItem
                      key={`a${bi}`}
                      ev={block.ev}
                      action={block.action}
                      onLoadDetails={onLoadDetails}
                    />
                  );
                }
                return (
                  <SubAgentItem
                    key={block.ev.subagent!.taskId}
                    ev={block.ev}
                    onLoadEvents={onLoadEvents}
                    onCancel={onCancel}
                    onLoadDetails={onLoadDetails}
                  />
                );
              })}
            </div>
          )}
          {sa.summary && (
            <div className="subagent-summary">
              <MdBlock>{sa.summary}</MdBlock>
            </div>
          )}
          {usageStr && <div className="subagent-usage">{usageStr}</div>}
        </div>
      )}
    </div>
  );
});
