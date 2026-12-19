import { useState } from "react";
import type { StreamEvent } from "../../state/useServer";
import { toolNameOf } from "../../state/stream";
import { timelineBlocks } from "../events";
import { EventItem, LiveChip, LiveThinking } from "./EventDetails";
import { BannerItem, PanelActionItem } from "./PanelActions";
import { SubAgentItem } from "./SubagentCard";
import { chipClassFor, chipLabelFor, useElapsed, type LiveBlock } from "./shared";

function stepSummary(regular: StreamEvent[]): string {
  const count = (kind: string) => regular.filter((e) => e.kind === kind).length;
  const thinkingCount = count("thinking");
  const toolCount = count("tool_use");
  const errorCount = count("error");
  const resultCount = count("tool_result");
  const parts: string[] = [];
  if (thinkingCount > 0) parts.push(`${thinkingCount} thinking`);
  if (toolCount > 0) parts.push(`${toolCount} tool call${toolCount === 1 ? "" : "s"}`);
  if (resultCount > 0) parts.push(`${resultCount} result${resultCount === 1 ? "" : "s"}`);
  if (errorCount > 0) parts.push(`${errorCount} error${errorCount === 1 ? "" : "s"}`);
  const other = regular.length - thinkingCount - toolCount - resultCount - errorCount;
  if (other > 0) parts.push(`${other} other`);
  if (parts.length === 0) parts.push(`${regular.length} event${regular.length === 1 ? "" : "s"}`);
  return parts.join(" · ");
}

// Tool names in order of first use, for the collapsed step header.
function stepTools(regular: StreamEvent[]): string[] {
  const seen: string[] = [];
  for (const e of regular) {
    if (e.kind !== "tool_use") continue;
    const n = toolNameOf(e);
    if (n && !seen.includes(n)) seen.push(n);
  }
  return seen;
}

// One collapsible box for a run of ordinary events (thinking, tool calls).
// A thinking block streaming in is its last item: the box opens for it and
// folds again once it is done, unless the reader toggled it.
function StepBox({
  events,
  live,
  onLoadDetails,
  defaultOpen = false,
}: {
  events: StreamEvent[];
  live?: LiveBlock;
  onLoadDetails?: () => void;
  defaultOpen?: boolean;
}) {
  const [toggled, setToggled] = useState<boolean | null>(null);
  const open = toggled ?? (defaultOpen || !!live);
  const secs = useElapsed(live?.since);
  const toggle = () => {
    if (!open) onLoadDetails?.();
    setToggled(!open);
  };
  const tools = stepTools(events);
  // The block streaming in counts as the thinking it will be: the header
  // reads the same before and after, and is never empty.
  const counted: StreamEvent[] = live ? [...events, { kind: "thinking", content: "" }] : events;
  return (
    <div className={`step-group${open ? " open" : ""}`}>
      <div className="step-header" onClick={toggle}>
        <span className="events-toggle">{open ? "▾" : "▸"}</span>
        {/* Open, the block's own row shows its time. */}
        {live && !open && <LiveChip secs={secs} />}
        {counted.length > 0 && <span className="step-summary">{stepSummary(counted)}</span>}
        {!open && tools.length > 0 && (
          <span className="step-tools">
            {tools.slice(0, 6).map((t) => (
              <span key={t} className={`event-chip chip-mini ${chipClassFor(t, "tool_use")}`}>
                {chipLabelFor(t)}
              </span>
            ))}
            {tools.length > 6 && <span className="step-tools-more">+{tools.length - 6}</span>}
          </span>
        )}
      </div>
      {open && (
        <div className="events-list">
          {events.map((ev, i) => (
            <EventItem key={i} ev={ev} onLoadDetails={onLoadDetails} />
          ))}
          {live && <LiveThinking text={live.text} secs={secs} />}
        </div>
      )}
    </div>
  );
}

// A segment's events in timeline order: each subagent card and banner is a
// boundary, so the step boxes between them count only what happened there.
export function StepGroup({
  group,
  onLoadEvents,
  onCancelSubagent,
  onLoadDetails,
  defaultOpen = false,
  live,
}: {
  group: { step: number; events: StreamEvent[] };
  onLoadEvents?: (taskId: string) => void;
  onCancelSubagent?: (taskId: string) => void;
  onLoadDetails?: () => void;
  defaultOpen?: boolean;
  // A thinking block streaming in after these events.
  live?: LiveBlock;
}) {
  const blocks = timelineBlocks(group.events);
  // Where the finished block will land: the trailing step box, or a new one
  // after a card or banner (same key, so the box keeps its state).
  const liveOwnBox = live && blocks[blocks.length - 1]?.kind !== "steps";
  return (
    <>
      {blocks.map((block, i) => {
        if (block.kind === "steps") {
          return (
            <StepBox
              key={`s${i}`}
              events={block.events}
              live={i === blocks.length - 1 ? live : undefined}
              onLoadDetails={onLoadDetails}
              defaultOpen={defaultOpen}
            />
          );
        }
        if (block.kind === "banner")
          return <BannerItem key={`b${i}`} ev={block.ev} onLoadDetails={onLoadDetails} />;
        if (block.kind === "action") {
          return (
            <PanelActionItem
              key={`a${i}`}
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
            onCancel={onCancelSubagent}
            onLoadDetails={onLoadDetails}
          />
        );
      })}
      {liveOwnBox && <StepBox key={`s${blocks.length}`} events={[]} live={live} />}
    </>
  );
}
