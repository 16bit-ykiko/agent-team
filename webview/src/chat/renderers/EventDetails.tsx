import { memo, useContext, useState, type ReactNode } from "react";
import type { StreamEvent } from "../../state/useServer";
import { toolNameOf, toolSummary } from "../../state/stream";
import { formatDuration, formatRunTime } from "../../format";
import { CodeBlock, CopyButton, MdBlock, StreamingMdBlock } from "../markdown";
import { BannerItem } from "./PanelActions";
import { TurnRunningContext, chipClassFor, chipLabelFor, useElapsed } from "./shared";

function thinkingLabel(ev: StreamEvent): string {
  const head = ev.durationMs != null ? `Thought for ${formatDuration(ev.durationMs)}` : "Thinking";
  if (!ev.tokens) return head;
  const tokens = ev.tokens < 1000 ? String(ev.tokens) : `${(ev.tokens / 1000).toFixed(1)}k`;
  return `${head} · ${tokens} tokens`;
}

const KIND_LABEL: Record<string, string> = {
  thinking: "Thinking",
  tool_result: "Result",
  text: "Text",
  error: "Error",
};

// A tool body under its row: the row already shows the first line.
function afterFirstLine(content: string): string {
  const nl = content.indexOf("\n");
  return nl < 0 ? content : content.slice(nl + 1);
}

function resultLabel(len: number): string {
  return len > 1000 ? `${Math.round(len / 1000)}k chars` : `${len} chars`;
}

// Insert <wbr> after "/" so WebKit breaks long file paths at directory
// boundaries instead of bailing out early at an earlier hyphen.
function formatWrappableSummary(text: string): ReactNode {
  if (!text.includes("/")) return text;
  const parts = text.split("/");
  const out: ReactNode[] = [];
  for (let i = 0; i < parts.length; i++) {
    if (i > 0) {
      out.push("/");
      out.push(<wbr key={i} />);
    }
    if (parts[i]) out.push(parts[i]);
  }
  return out;
}

function formatSize(len: number): string {
  return len > 1000 ? `${(len / 1000).toFixed(len < 10000 ? 1 : 0)}k chars` : `${len} chars`;
}

export const EventItem = memo(function EventItem({
  ev,
  onLoadDetails,
}: {
  ev: StreamEvent;
  // Set while the message is a summary: called on first expand so the
  // bodies get fetched.
  onLoadDetails?: () => void;
}) {
  const [resultOpen, setResultOpen] = useState(false);
  const [bodyOpen, setBodyOpen] = useState(false);
  const summarized = !!onLoadDetails;
  const running =
    useContext(TurnRunningContext) &&
    ev.kind === "tool_use" &&
    ev.toolResult == null &&
    ev.resultLength == null &&
    ev.durationMs == null;
  const runningSecs = useElapsed(running ? ev.startedAt : undefined);

  if (ev.kind === "compact" || ev.kind === "notice" || ev.kind === "retry" || ev.kind === "error") {
    return <BannerItem ev={ev} onLoadDetails={onLoadDetails} />;
  }

  const isResult = ev.kind === "tool_result";
  const isToolUse = ev.kind === "tool_use";
  const toolName = isToolUse ? toolNameOf(ev) : null;
  const summary = isToolUse ? toolSummary(ev) : "";
  const label = toolName
    ? chipLabelFor(toolName)
    : ev.kind === "thinking"
      ? thinkingLabel(ev)
      : (KIND_LABEL[ev.kind] ?? ev.kind);
  const chipClass = chipClassFor(toolName, ev.kind);
  // Multi-line tool calls (Bash commands, edits) always show their body;
  // single-line ones (Read, Grep) get a summary and an optional details toggle.
  const bodyLen = ev.bodyLength ?? ev.content.length;
  const multiLine = isToolUse && (ev.content.includes("\n") || bodyLen > ev.content.length);
  const showBodyByDefault = isToolUse && (multiLine || !summary);
  const hasHiddenBody = isToolUse && !showBodyByDefault && bodyLen > summary.length + 16;
  const resultLen = isResult
    ? (ev.contentLength ?? ev.content.length)
    : (ev.resultLength ?? ev.toolResult?.length ?? 0);
  const hasResult = isToolUse && (ev.toolResult != null || ev.resultLength != null);
  // A summarised body renders as a placeholder until the details arrive.
  const bodyMissing = summarized && !isToolUse && !ev.content && (ev.contentLength ?? 0) > 0;
  const toolBodyMissing =
    summarized && isToolUse && showBodyByDefault && bodyLen > ev.content.length;
  // A summary page cuts a long first line short: nothing whole to copy yet.
  const summaryCut = summarized && ev.content.endsWith("…");
  const toggleResult = () => {
    if (summarized) onLoadDetails?.();
    setResultOpen((v) => !v);
  };
  const toggleBody = () => {
    if (summarized) onLoadDetails?.();
    setBodyOpen((v) => !v);
  };

  return (
    <div className={`event event-${ev.kind}`}>
      <div className="event-row">
        <span className={`event-chip ${chipClass}`}>{label}</span>
        {isToolUse && ev.durationMs != null && (
          <span className="event-time" title="From the call to its result">
            {formatRunTime(ev.durationMs)}
          </span>
        )}
        {running && ev.startedAt != null && (
          <span className="event-time event-time-live" title="Running for">
            {formatDuration(runningSecs * 1000)}
          </span>
        )}
        {hasHiddenBody && (
          <button className="btn-inline" onClick={toggleBody}>
            {bodyOpen ? "Hide" : "Details"}
          </button>
        )}
        {(isResult || hasResult) && (
          <button className="btn-inline btn-diff" onClick={toggleResult}>
            {resultOpen ? "Hide result" : "Result"} · {resultLabel(resultLen)}
          </button>
        )}
      </div>
      {isToolUse && summary && (
        <div className="event-summary-line">
          {!summaryCut && <CopyButton text={() => summary} />}
          <code>{formatWrappableSummary(summary)}</code>
        </div>
      )}
      {(bodyMissing || (toolBodyMissing && !bodyOpen)) && (
        <div
          className="event-content event-placeholder"
          onClick={isResult ? toggleResult : toggleBody}
        >
          {formatSize(bodyMissing ? (ev.contentLength ?? 0) : bodyLen)} · tap to load
        </div>
      )}
      {isResult ? (
        resultOpen &&
        ev.content && (
          <div className="event-content event-result">
            {ev.isMarkdown ? (
              <MdBlock>{ev.content}</MdBlock>
            ) : (
              <CodeBlock>
                <code>{ev.content}</code>
              </CodeBlock>
            )}
          </div>
        )
      ) : (
        <>
          {!bodyMissing && !toolBodyMissing && (!isToolUse || showBodyByDefault || bodyOpen) && (
            <div className="event-content">
              <MdBlock>{summary ? afterFirstLine(ev.content) : ev.content}</MdBlock>
            </div>
          )}
          {hasResult && resultOpen && ev.toolResult != null && (
            <div className="event-content event-result">
              {ev.toolResultIsMarkdown ? (
                <MdBlock>{ev.toolResult}</MdBlock>
              ) : (
                <CodeBlock>
                  <code>{ev.toolResult}</code>
                </CodeBlock>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
});

export function LiveChip({ secs }: { secs: number }) {
  return (
    <span className="event-chip chip-thinking chip-live">
      <span className="streaming-dot" />
      Thinking · {secs}s
    </span>
  );
}

// A thinking block as it streams in, so a long think does not look like a
// stuck agent: it grows like the reply's text, drawn as the finished block
// will be, which then takes its place.
export function LiveThinking({ text, secs }: { text: string; secs: number }) {
  return (
    <div className="live-thinking event event-thinking">
      <div className="event-row">
        <LiveChip secs={secs} />
      </div>
      {text && (
        <div className="event-content">
          <StreamingMdBlock>{text}</StreamingMdBlock>
        </div>
      )}
    </div>
  );
}
