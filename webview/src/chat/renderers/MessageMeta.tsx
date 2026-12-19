import { useEffect, useState } from "react";
import type { AgentInfo, Message, StreamEvent } from "../../state/useServer";
import { formatTokens } from "../../format";
import { MdBlock } from "../markdown";

export const CALL_SHOWN_AFTER_S = 3;
const WAIT_SHOWN_AFTER_MS = 5000;

export function renderMentionContent(content: string, agents: AgentInfo[]) {
  const match = content.match(/^@(\S+)(\s+|$)/);
  if (!match) {
    return <MdBlock>{content}</MdBlock>;
  }
  const mentionName = match[1];
  const rest = content.slice(match[0].length);
  const mentioned = agents.find((a) => a.name === mentionName);
  return (
    <>
      <span
        className="mention-pill"
        style={mentioned ? { background: mentioned.color } : undefined}
      >
        @{mentionName}
      </span>
      {rest && <MdBlock>{rest}</MdBlock>}
    </>
  );
}

// Effort, fast mode and context occupancy line under an agent message
// header. Thinking time and tokens show on the blocks in the steps.
export function MessageStatus({ msg }: { msg: Message }) {
  if (!msg.effort && !msg.fast && !msg.context) return null;
  const ctx = msg.context;
  const pct =
    ctx && ctx.window > 0 ? Math.min(100, Math.round((ctx.tokens / ctx.window) * 100)) : null;
  const tone = pct == null ? "" : pct >= 90 ? " ctx-high" : pct >= 70 ? " ctx-warn" : "";
  return (
    <div className="message-status">
      {msg.effort && (
        <span className="status-chip" title="Reasoning effort">
          effort {msg.effort}
        </span>
      )}
      {msg.fast && (
        <span className="status-chip fast-chip" title="Fast mode">
          ⚡ fast
        </span>
      )}
      {ctx && pct != null && (
        <span
          className={`status-chip ctx-chip${tone}`}
          title={`Context: ${ctx.tokens.toLocaleString()} / ${ctx.window.toLocaleString()} tokens`}
        >
          <span className="ctx-bar">
            <span className="ctx-bar-fill" style={{ width: `${pct}%` }} />
          </span>
          ctx {formatTokens(ctx.tokens)} / {formatTokens(ctx.window)} · {pct}%
        </span>
      )}
    </div>
  );
}

// The latest call still running that knows when it started.
export function runningCall(events: StreamEvent[]): StreamEvent | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (
      e.kind === "tool_use" &&
      e.startedAt != null &&
      e.toolResult == null &&
      e.resultLength == null &&
      e.durationMs == null
    ) {
      return e;
    }
  }
  return null;
}

// A tool call still running or a subagent still working: the turn is not
// waiting on the model.
export function workInFlight(events: StreamEvent[]): boolean {
  return events.some(
    (e) =>
      (e.kind === "tool_use" && e.toolResult == null && e.resultLength == null) ||
      (e.kind === "subagent_start" && e.subagent?.status === "running"),
  );
}

export function progressOf(msg: Message): string {
  const events = msg.events ?? [];
  const results = events.filter((e) => e.toolResult != null).length;
  return `${msg.content.length}:${events.length}:${results}`;
}

// Nothing has arrived for a while and nothing else explains it: the turn
// is waiting on the model. Shown with how long, so a request that stalls
// is told apart from one that is thinking or running a tool.
export function WaitingIndicator({
  progress,
  immediate = false,
}: {
  progress: string;
  immediate?: boolean;
}) {
  const [since, setSince] = useState(() => Date.now());
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setSince(Date.now());
    setNow(Date.now());
  }, [progress]);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const waited = Math.max(0, now - since);
  if (!immediate && waited < WAIT_SHOWN_AFTER_MS) return null;
  return (
    <div className="working-indicator">Waiting for the model · {Math.floor(waited / 1000)}s</div>
  );
}

// The server leads an agent's notices with its avatar ("avatars/Alice.jpg
// **Alice** joined the team"): an image, not text to show.
export function systemAvatar(content: string): [string | null, string] {
  const m = /^(avatars\/[^\s]+\.(?:jpe?g|png|webp|gif)) (.*)$/is.exec(content);
  return m ? [m[1], m[2]] : [null, content];
}

export interface MessageSegment {
  text: string;
  events: StreamEvent[];
}

// Interleaved segments, using contentOffset to split msg.content. One
// layout whatever has arrived so far: switching shapes when the first text
// lands would remount the step boxes and fold whatever the reader opened.
export function buildMessageSegments(
  body: string,
  detailEvents: StreamEvent[],
  streaming: boolean,
): { segments: MessageSegment[]; joinsLastEvents: boolean } {
  const segments: MessageSegment[] = [];
  let joinsLastEvents = false;
  if (detailEvents.length === 0 && body) {
    segments.push({ text: body, events: [] });
    return { segments, joinsLastEvents };
  }
  if (detailEvents.length === 0) return { segments, joinsLastEvents };

  // Events without an offset (older logs, error events) belong after all
  // the text rather than nowhere; subagent lifecycle events always sit
  // with their subagent_start so a task never splits across segments.
  const startOffsets = new Map<string, number>();
  for (const e of detailEvents) {
    if (e.kind === "subagent_start" && e.subagent?.taskId && e.contentOffset != null) {
      startOffsets.set(e.subagent.taskId, e.contentOffset);
    }
  }
  // Older logs carry no offsets at all: those events all happened before
  // the answer, so they go first, not after it. Within newer logs an event
  // without one (errors, some notices) sits with the event before it.
  const anyOffset = detailEvents.some((e) => e.contentOffset != null);
  const resolved = new Map<StreamEvent, number>();
  let last = 0;
  for (const e of detailEvents) {
    const taskId = e.subagent?.taskId;
    const own = taskId && startOffsets.has(taskId) ? startOffsets.get(taskId)! : e.contentOffset;
    const off = !anyOffset ? 0 : (own ?? last);
    resolved.set(e, off);
    last = off;
  }
  const offsetOf = (e: StreamEvent): number => resolved.get(e) ?? 0;
  const uniqueOffsets = [...new Set(detailEvents.map(offsetOf))].sort((a, b) => a - b);

  if (uniqueOffsets.length > 0) {
    let prevOff = 0;
    for (const off of uniqueOffsets) {
      const text = body.substring(prevOff, off).trim();
      const evtsAtOff = detailEvents.filter((e) => offsetOf(e) === off);
      segments.push({ text, events: evtsAtOff });
      prevOff = off;
    }
    const trailing = body.substring(prevOff).trim();
    if (trailing || streaming) {
      segments.push({ text: trailing, events: [] });
    }
    joinsLastEvents = body.length === prevOff;
  }
  return { segments, joinsLastEvents };
}
