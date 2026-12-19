import type { Message, MessageOrigin, Workspace } from "../workspace/workspace";
import type { ProjectStore } from "./store";
import type { ProjectHost } from "./project-host";
import { oneLine, INTERRUPTED } from "./session-format";
import type { ProjectSessions } from "./project-sessions";

// A lead asked to start everything at once must not spawn a burst of CLI
// sessions on the user's account: worker tasks go out this far apart.
export const START_SPACING_MS = 15_000;

// A worker has had nothing to run for this long before the lead is told it
// went idle without reporting: a finished background task starts the turn
// that reads its output a second or two after the task is gone.
export const SETTLE_MS = 15_000;

export class WorkerScheduler {
  // Times handed out by takeStartSlot that are not long past.
  private slots: number[] = [];
  private timers = new Set<ReturnType<typeof setTimeout>>();
  private settling = new Map<string, ReturnType<typeof setTimeout>>();
  private carrying = new Set<string>();
  private awaiting = new Set<string>();
  private closed = false;

  constructor(
    private host: Pick<
      ProjectHost,
      "workspaces" | "workspace" | "workspaceChanged" | "persistWorkspace"
    >,
    private store: Pick<ProjectStore, "get">,
    private sessions: Pick<ProjectSessions, "leadOf" | "deliver">,
  ) {}

  close(): void {
    this.closed = true;
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    this.settling.clear();
  }

  // A worker's turn ended or its agent went idle: the check waits until it
  // has stayed so for SETTLE_MS.
  workerIdle(w: Workspace): void {
    if (w.projectLink?.role !== "worker") return;
    this.showAwaiting(w);
    this.settleAfter(w, SETTLE_MS);
  }

  // Whether the clients are to show the worker as waiting for the user,
  // noted as what they were all last sent: only for what goes to all of
  // them (see showAllAwaiting for one that connects).
  awaitsUser(w: Workspace): boolean {
    const awaits = this.waits(w);
    if (awaits) this.awaiting.add(w.id);
    else this.awaiting.delete(w.id);
    return awaits;
  }

  // Tells the clients when it changed.
  showAwaiting(w: Workspace): void {
    if (this.waits(w) !== this.awaiting.has(w.id)) this.host.workspaceChanged(w);
  }

  // Before a client that connects gets the list: the others are told first
  // what changed unseen (a stop, an archive), so all hold the same.
  showAllAwaiting(): void {
    for (const w of this.host.workspaces()) {
      if (w.projectLink?.role === "worker") this.showAwaiting(w);
    }
  }

  private waits(w: Workspace): boolean {
    const link = w.projectLink;
    return !!link && !this.store.get(link.projectId)?.archivedAt && awaitsUser(w);
  }

  // After a restart: workers that still owe their lead a word (a turn the
  // restart cut off, a notice that was still waiting) are checked again,
  // spaced out like starts so the leads do not all wake at once.
  recheckWorkers(): void {
    let delay = SETTLE_MS;
    for (const w of this.host.workspaces()) {
      const link = w.projectLink;
      if (link?.role !== "worker" || link.unreported || w.isArchived) continue;
      const lead = this.sessions.leadOf(link.projectId);
      const messages = w.getMessages();
      const owed = w
        .lastDelivered()
        .some((d) => fromLead(asked(messages, d.input), lead) && !d.answered);
      if (!owed) continue;
      this.settleAfter(w, delay);
      delay += START_SPACING_MS;
    }
  }

  // The first time `earliest` ms from now or later that is START_SPACING_MS
  // clear of every other start: worker tasks, the lead's messages that wake
  // a worker, rate-limit retries and a restart's queued messages each take
  // one, so no two sessions start together. Returns its delay.
  takeStartSlot(earliest = 0): number {
    const now = Date.now();
    this.slots = this.slots.filter((t) => t > now - START_SPACING_MS).sort((a, b) => a - b);
    let at = now + earliest;
    for (const t of this.slots) {
      if (at <= t - START_SPACING_MS) break;
      if (at < t + START_SPACING_MS) at = t + START_SPACING_MS;
    }
    this.slots.push(at);
    return at - now;
  }

  // Schedules surviving user-queued messages after a delayed history recovery
  // clears obsolete lead retries and queued tasks.
  scheduleQueued(w: Workspace): void {
    if (w.isArchived) return;
    for (const [agentId, entry] of w.agents) {
      if (entry.retryPending) continue;
      if (!w.messages.some((m) => m.status === "queued" && m.queuedFor === agentId)) continue;
      this.later(this.takeStartSlot(1000), () => {
        if (this.host.workspace(w.id) === w && !w.isArchived) {
          w.dequeueNext(agentId);
        }
      });
    }
  }

  private settleAfter(w: Workspace, ms: number): void {
    const pending = this.settling.get(w.id);
    if (pending) {
      clearTimeout(pending);
      this.timers.delete(pending);
    }
    const t = this.later(ms, () => {
      this.settling.delete(w.id);
      this.tellIfSilent(w.id);
      this.showAwaiting(w);
    });
    if (t) this.settling.set(w.id, t);
  }

  // A worker the lead sent something went quiet without reporting on it. A
  // turn a restart cut off, the panel tells it to carry on. The lead hears
  // it once, with how the turn ended and the last reply, when it failed or
  // when it answered a later message of the lead's. A task that ended in a
  // question waits for the user, as do the turns the user took over or
  // stopped.
  private tellIfSilent(workspaceId: string): void {
    const w = this.host.workspace(workspaceId);
    const link = w?.projectLink;
    if (!w || link?.role !== "worker" || link.unreported || w.isArchived) return;
    if (!w.messagesLoaded || !w.isQuiet) return;
    const project = this.store.get(link.projectId);
    const lead = this.sessions.leadOf(link.projectId);
    if (!project || project.archivedAt || !lead || lead.isArchived) return;
    const messages = w.getMessages();
    const task = taskOf(messages);
    for (const { input: got, replies, stopped, answered, since } of w.lastDelivered()) {
      const input = asked(messages, got);
      if (!fromLead(input, lead) || answered) continue;
      const last = replies[replies.length - 1];
      const failed = last?.status === "error";
      if (since || stopped === "user" || (input.id === task?.id && !stopped && !failed)) {
        w.markAnswered(got.id);
        this.host.persistWorkspace(w);
        continue;
      }
      // Carried on once already: someone has to look at what keeps cutting it.
      if (stopped === "restart" && got.from?.role !== "panel") {
        this.carryOn(w, got);
        continue;
      }
      const error = last?.events?.filter((e) => e.kind === "error").pop();
      const text = replies
        .map((m) =>
          (m.content.endsWith(INTERRUPTED)
            ? m.content.slice(0, -INTERRUPTED.length)
            : m.content
          ).trim(),
        )
        .filter(Boolean)
        .pop();
      const how =
        stopped === "restart"
          ? "a server restart cut it off again after it carried on"
          : failed
            ? `its turn failed: ${oneLine(error?.content ?? "", 500)}`
            : "its turn ended";
      const body = [
        `No report on your message "${oneLine(input.content, 80)}" (${how}).`,
        text ? `Its last reply:\n\n${text.length > 1500 ? `…${text.slice(-1500)}` : text}` : "",
      ]
        .filter(Boolean)
        .join("\n\n");
      this.sessions.deliver(
        lead,
        body,
        { workspaceId: w.id, name: w.name, role: "panel" },
        `[From the panel, about session "${w.name}" (${w.id}). Act on it if there is something to do; no reply to the session is needed.]\n\n${body}`,
      );
      w.markAnswered(got.id);
      this.host.persistWorkspace(w);
    }
  }

  // A turn on what the lead sent that a server restart cut off goes on
  // without the lead, in a start slot of its own; what comes of it counts as
  // the answer to that. Not if the user wrote to the worker meanwhile.
  private carryOn(w: Workspace, cut: { id: string }): void {
    if (this.carrying.has(w.id)) return;
    const delay = this.takeStartSlot();
    if (delay === 0) return this.carryOnNow(w, cut);
    this.carrying.add(w.id);
    const t = this.later(delay, () => {
      this.carrying.delete(w.id);
      this.carryOnNow(w, cut);
    });
    if (!t) this.carrying.delete(w.id);
  }

  private carryOnNow(w: Workspace, cut: { id: string }): void {
    if (this.host.workspace(w.id) !== w || w.isArchived || !w.isQuiet) return;
    const d = w.lastDelivered().find((x) => x.input.id === cut.id);
    if (!d || d.since || d.answered) return;
    w.markAnswered(cut.id);
    const text = "A server restart cut your turn off. Carry on where you left off.";
    this.sessions.deliver(
      w,
      text,
      { workspaceId: w.id, name: w.name, role: "panel" },
      `[From the panel] ${text}`,
    );
  }

  // A throw in a timer would take the server down.
  private later(ms: number, fn: () => void): ReturnType<typeof setTimeout> | undefined {
    if (this.closed) return undefined;
    const t = setTimeout(() => {
      this.timers.delete(t);
      try {
        fn();
      } catch (e) {
        console.error("[projects]", e);
      }
    }, ms);
    this.timers.add(t);
    return t;
  }

  // A lead's message that starts a worker's turn goes out spaced from the
  // others: it waits as a queued message (saved, shown, ahead of any
  // follow-up) behind a pause on the worker's agent; after a restart the
  // server's spaced dequeue sends it. Returns the wait.
  spaceStart(w: Workspace): number {
    const agent = w.resolveAgent();
    const now = Date.now();
    const waits =
      !agent ||
      agent.session.isRunning ||
      agent.retryPending ||
      (agent.pausedUntil !== undefined && now < agent.pausedUntil) ||
      w.messages.some((m) => m.status === "queued" && m.queuedFor === agent.info.id);
    if (waits) return 0;
    const delay = this.takeStartSlot();
    if (delay > 0) {
      const agentId = agent.info.id;
      w.pauseAgent(agentId, now + delay);
      this.later(delay, () => {
        if (this.host.workspace(w.id) === w) w.endPause(agentId);
      });
    }
    return delay;
  }
}

// A worker the lead started that stopped on the user: its last turn, on the
// task or on what the user wrote since, ended without calling finish_task.
// Not what it answered the lead later, nor a turn that failed or was cut off.
export function awaitsUser(w: Workspace): boolean {
  const link = w.projectLink;
  if (link?.role !== "worker" || link.unreported) return false;
  if (w.isArchived || !w.messagesLoaded || !w.isQuiet) return false;
  const messages = w.getMessages();
  const task = taskOf(messages);
  if (!task) return false;
  return w.lastTurns().some(({ input, replies, stopped }) => {
    const from = asked(messages, input);
    if (from.from && from.id !== task.id) return false;
    const last = replies[replies.length - 1];
    if (stopped || last?.status !== "done" || last.content.endsWith(INTERRUPTED)) return false;
    // A refused finish_task (a context too long, say) reported nothing.
    return !replies.some((m) =>
      m.events?.some((e) => e.toolName === "mcp__panel__finish_task" && !e.toolResultIsError),
    );
  });
}

// The task a worker was started with: its first message, from the lead (a
// session the user started has none).
function taskOf(messages: Message[]): Message | undefined {
  const first = messages.find((m) => m.kind !== "system");
  return first?.from?.role === "lead" ? first : undefined;
}

// What a message to a worker answers to. The panel's word to carry on stands
// for the message whose turn it carries on (the last one from another
// session: what the user typed meanwhile was a command the panel answered,
// or for another agent); the lead's word right after a turn that failed or
// was cut off (a retry), for the message that turn was on.
function asked(messages: Message[], input: Message): Message {
  let m = input;
  let i = messages.indexOf(input);
  while (i > 0) {
    let j = i - 1;
    if (m.from?.role === "panel") {
      while (j >= 0 && !(messages[j].kind === "user" && messages[j].from)) j--;
    } else if (m.from?.role === "lead") {
      while (j >= 0 && messages[j].kind !== "user") j--;
      const last = messages
        .slice(j + 1, i)
        .filter((x) => x.kind === "agent")
        .pop();
      const cut = last?.status === "error" || !!last?.content.endsWith(INTERRUPTED);
      if (!cut || !messages[j]?.from) break;
    } else {
      break;
    }
    if (j < 0) break;
    m = messages[j];
    i = j;
  }

  return m;
}

// A message the project's current lead sent (not one from before the project
// was deleted and the worker adopted again).
function fromLead(m: { from?: MessageOrigin }, lead: Workspace | undefined): boolean {
  return m.from?.role === "lead" && !!lead && m.from.workspaceId === lead.id;
}
