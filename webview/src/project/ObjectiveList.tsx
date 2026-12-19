import { useEffect, useRef } from "react";
import type { Objective } from "../state/useServer";
import { InlineMd } from "../chat/markdown";
import { formatRelative } from "../format";
import { openDecisions, progress, stage, type Relations } from "./board";
import { isOpen, type IssueEntry } from "./issues";
import { STATUS_LABEL, reveal, type SessionInfo } from "./boardShared";

export function ObjectiveList({
  objectives,
  rel,
  grouped,
  selected,
  sessions,
  issues,
  onSelect,
}: {
  objectives: Objective[];
  rel: Map<string, Relations>;
  grouped: boolean;
  selected: string | null;
  sessions: Map<string, SessionInfo>;
  issues: Map<string, IssueEntry[]>;
  onSelect: (id: string) => void;
}) {
  const boxRef = useRef<HTMLDivElement>(null);
  useEffect(() => reveal(boxRef.current, selected), [selected]);
  const groups = grouped
    ? [...new Set(objectives.map((o) => o.area))]
        .sort()
        .map((area) => ({ area, items: objectives.filter((o) => o.area === area) }))
    : [{ area: null, items: objectives }];
  return (
    <div ref={boxRef}>
      {groups.map((g) => (
        <section key={g.area ?? ""} className="bp-group">
          {g.area && <h3 className="bp-group-title">{g.area}</h3>}
          <div className="bp-cards">
            {g.items.map((o) => (
              <ObjectiveCard
                key={o.id}
                objective={o}
                rel={rel.get(o.id)!}
                selected={o.id === selected}
                sessions={sessions}
                openIssues={issues.get(o.id)?.filter(isOpen).length ?? 0}
                onSelect={onSelect}
              />
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}

function ObjectiveCard({
  objective: o,
  rel,
  selected,
  sessions,
  openIssues,
  onSelect,
}: {
  objective: Objective;
  rel: Relations;
  selected: boolean;
  sessions: Map<string, SessionInfo>;
  openIssues: number;
  onSelect: (id: string) => void;
}) {
  const { done, total } = progress(o);
  const toDecide = openDecisions(o);
  const st = o.archived ? null : stage(o, rel);
  const live = o.sessions.filter((s) => sessions.get(s)?.state === "working");
  return (
    <button
      data-objective={o.id}
      className={`bp-card prio-${o.priority} st-${o.status}${selected ? " selected" : ""}`}
      aria-pressed={selected}
      onClick={() => onSelect(o.id)}
    >
      <span className="bp-card-top">
        <span className="bp-id">{o.id}</span>
        {o.priority !== "normal" && (
          <span className={`bp-prio prio-${o.priority}`}>{o.priority}</span>
        )}
        {o.status !== "active" && (
          <span className={`bp-pill st-${o.status}`}>{STATUS_LABEL[o.status]}</span>
        )}
      </span>
      <span className="bp-card-title">
        <InlineMd>{o.title}</InlineMd>
      </span>
      {o.goal && (
        <span className="bp-card-goal">
          <InlineMd>{o.goal}</InlineMd>
        </span>
      )}
      {o.reason && o.status !== "active" && <span className="bp-card-reason">{o.reason}</span>}
      <span className="bp-card-foot">
        {total > 0 && (
          <span className="bp-progress" title={`${done} of ${total} tasks done`}>
            <span className="bp-bar">
              <span style={{ width: `${(done / total) * 100}%` }} />
            </span>
            {done}/{total}
          </span>
        )}
        {toDecide > 0 && !o.archived && <span className="bp-decide">{toDecide} to decide</span>}
        {openIssues > 0 && !o.archived && (
          <span className="bi-count">
            {openIssues} issue{openIssues === 1 ? "" : "s"}
          </span>
        )}
        {st && (
          <span className={`bp-stage stage-${st.replace(" ", "-")}`}>
            {st === "blocked" ? `blocked by ${rel.blockedBy.length}` : st}
          </span>
        )}
        {o.archived && <span className="bp-updated">archived {formatRelative(o.updatedAt)}</span>}
        {live.length > 0 && (
          <span className="bp-live" title={live.map((s) => sessions.get(s)!.name).join(", ")}>
            <span className="streaming-dot" /> {live.length}
          </span>
        )}
      </span>
    </button>
  );
}
