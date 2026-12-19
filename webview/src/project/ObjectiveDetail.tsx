import { useEffect, useRef } from "react";
import type { Objective } from "../state/useServer";
import { InlineMd, MdBlock, NoLinks } from "../chat/markdown";
import { formatRelative } from "../format";
import { Icon } from "../panels/Icon";
import { progress, type Relations } from "./board";
import { isOpen, issueSummary, type IssueEntry } from "./issues";
import { DetailSection } from "./parts";
import { STATUS_LABEL, TASK_MARK, type SessionInfo } from "./boardShared";

export function ObjectiveDetail({
  objective: o,
  all,
  rel,
  sessions,
  issues,
  onSelect,
  onClose,
  onOpenSession,
  onOpenIssue,
  onAskLead,
}: {
  objective: Objective;
  all: Objective[];
  rel: Relations;
  sessions: Map<string, SessionInfo>;
  // Linked to it, by the issue, its group or its module.
  issues: IssueEntry[];
  onSelect: (id: string) => void;
  onClose: () => void;
  onOpenSession: (workspaceId: string) => void;
  onOpenIssue: (id: string) => void;
  onAskLead: ((objectiveId: string) => void) | null;
}) {
  const self = useRef<HTMLElement>(null);
  // Opened from one of its own links, the details replace the button that
  // had focus: the keyboard goes on from the new details, not the page.
  useEffect(() => {
    if (document.activeElement === document.body) self.current?.focus({ preventScroll: true });
  }, []);
  const byId = new Map(all.map((x) => [x.id, x]));
  const { done, total } = progress(o);
  const open = o.decisions.filter((d) => !d.outcome);
  const settled = o.decisions.filter((d) => d.outcome);
  // Dropped and kept as its title and the reason only.
  const kept =
    o.status === "dropped" && !o.goal && o.tasks.length === 0 && o.dependsOn.length === 0;
  const ref = (id: string) => {
    const target = byId.get(id);
    if (!target) {
      return (
        <span key={id} className="bp-ref missing" title="Not an objective">
          <span className="clip">{id}</span>
        </span>
      );
    }
    const note = target.archived ? " (archived)" : "";
    return (
      <button
        key={id}
        className={`bp-ref st-${target.status}${rel.blockedBy.includes(id) ? " blocking" : ""}`}
        onClick={() => onSelect(id)}
        title={`${STATUS_LABEL[target.status]}${note}: ${target.goal || target.reason || ""}`}
      >
        {/* A button holds no links of its own. */}
        <NoLinks>
          <span className="clip">
            <InlineMd>{target.title}</InlineMd>
          </span>
        </NoLinks>
      </button>
    );
  };
  const openIssues = issues.filter(isOpen);
  const accepted = issues.length - openIssues.length;
  const session = (id: string) => {
    const s = sessions.get(id);
    if (!s) return null;
    return (
      <button
        key={id}
        className={`bp-session ss-${s.state}`}
        title={s.name}
        onClick={() => onOpenSession(id)}
      >
        <span className="bp-session-dot" />
        <span className="clip">{s.name}</span>
      </button>
    );
  };

  return (
    <aside ref={self} tabIndex={-1} className="bp-detail" aria-label={o.title}>
      <div className="bp-detail-head">
        <button className="bp-back" aria-label="Back" onClick={onClose}>
          ‹
        </button>
        <span className="bp-id">{o.id}</span>
        {onAskLead && (
          <button className="bp-ask" onClick={() => onAskLead(o.id)}>
            Ask the lead
          </button>
        )}
        <button
          className="side-panel-btn bp-close bp-detail-close"
          aria-label="Close details"
          onClick={onClose}
        >
          <Icon name="close" />
        </button>
      </div>
      <h2 className="bp-detail-title">
        <InlineMd>{o.title}</InlineMd>
      </h2>
      <div className="bp-meta">
        <span className={`bp-pill st-${o.status}`}>{STATUS_LABEL[o.status]}</span>
        {o.archived && <span className="bp-pill">Archived</span>}
        <span className={`bp-prio prio-${o.priority}`}>{o.priority} priority</span>
        <span className="bp-updated">updated {formatRelative(o.updatedAt)}</span>
      </div>
      {o.reason && (
        <p className="bp-reason">
          <InlineMd>{o.reason}</InlineMd>
        </p>
      )}

      {o.goal && (
        <DetailSection title="Goal">
          <p className="bp-goal">
            <InlineMd>{o.goal}</InlineMd>
          </p>
        </DetailSection>
      )}

      {!kept && (
        <DetailSection title="Depends on">
          {o.dependsOn.length ? (
            <div className="bp-refs">{o.dependsOn.map(ref)}</div>
          ) : (
            <p className="bp-none">Nothing: it can start any time.</p>
          )}
        </DetailSection>
      )}
      {rel.unblocks.length > 0 && (
        <DetailSection title="Needed by">
          <div className="bp-refs">{rel.unblocks.map(ref)}</div>
        </DetailSection>
      )}

      {o.context && (
        <DetailSection title="Where it stands">
          <div className="message-content bp-md">
            <MdBlock>{o.context}</MdBlock>
          </div>
          {o.contextWritten !== undefined && (
            <p className="bp-updated bp-written">
              written {formatRelative(o.contextWritten)}
              {o.contextCommit && ` at ${o.contextCommit}`}
            </p>
          )}
        </DetailSection>
      )}

      {!kept && (
        <DetailSection title={total ? `Tasks · ${done}/${total}` : "Tasks"}>
          {o.tasks.length ? (
            <ul className="bp-tasks">
              {o.tasks.map((t) => (
                <li key={t.id} className={`task-${t.state}`}>
                  <span className="bp-task-mark" title={t.state}>
                    {TASK_MARK[t.state]}
                  </span>
                  <span className="bp-task-text">
                    <InlineMd>{t.text}</InlineMd>
                  </span>
                  {t.session && session(t.session)}
                </li>
              ))}
            </ul>
          ) : (
            <p className="bp-none">No tasks yet.</p>
          )}
        </DetailSection>
      )}

      {open.length > 0 && (
        <DetailSection title={`To decide · ${open.length}`}>
          <ul className="bp-decisions open">
            {open.map((d) => (
              <li key={d.id}>
                <InlineMd>{d.question}</InlineMd>
              </li>
            ))}
          </ul>
        </DetailSection>
      )}
      {settled.length > 0 && (
        <DetailSection title="Settled">
          <ul className="bp-decisions">
            {settled.map((d) => (
              <li key={d.id}>
                <span className="bp-question">
                  <InlineMd>{d.question}</InlineMd>
                </span>
                <span className="bp-outcome">
                  <InlineMd>{d.outcome ?? ""}</InlineMd>
                </span>
              </li>
            ))}
          </ul>
        </DetailSection>
      )}

      {issues.length > 0 && (
        <DetailSection title={`Issues · ${openIssues.length} open`}>
          {openIssues.length > 0 && (
            <ul className="bi-linked">
              {openIssues.map((e) => (
                <li key={e.issue.id}>
                  <button
                    className={`bi-ref is-${e.issue.state}`}
                    onClick={() => onOpenIssue(e.issue.id)}
                  >
                    <span className="bp-id">{e.issue.id}</span>
                    <NoLinks>
                      <span className="bi-ref-text">
                        <InlineMd>{issueSummary(e.issue.text)}</InlineMd>
                      </span>
                    </NoLinks>
                  </button>
                </li>
              ))}
            </ul>
          )}
          {accepted > 0 && <p className="bp-none">{accepted} accepted, not to be fixed.</p>}
        </DetailSection>
      )}

      {o.sessions.some((s) => sessions.has(s)) && (
        <DetailSection title="Sessions">
          <div className="bp-refs">{o.sessions.map(session)}</div>
        </DetailSection>
      )}
      {o.notes && (
        <DetailSection title="Notes">
          <div className="message-content bp-md">
            <MdBlock>{o.notes}</MdBlock>
          </div>
        </DetailSection>
      )}
    </aside>
  );
}
