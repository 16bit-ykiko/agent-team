import { useEffect, useMemo } from "react";
import type { PendingEvent } from "./stream";
// Hidden tabs get no animation frames; stream events still need applying.
export const HIDDEN_FLUSH_MS = 1_000;

export function useStreamScheduler(apply: (batch: PendingEvent[]) => void) {
  const scheduler = useMemo(() => {
    let events: PendingEvent[] = [];
    let scheduled: { hidden: boolean; cancel: () => void } | undefined;
    // Applies every stream event received so far. Snapshot replies (a page,
    // details, a transcript, message_done) call it first: the server's copy
    // already contains those events, applying them after it would repeat them.

    function flush() {
      scheduled?.cancel();
      scheduled = undefined;
      const batch = events;
      events = [];
      if (batch.length) apply(batch);
    }
    function schedule() {
      if (!events.length) return;
      const hidden = document.visibilityState === "hidden";
      if (scheduled?.hidden === hidden) return;
      scheduled?.cancel();
      if (hidden) {
        const timer = setTimeout(flush, HIDDEN_FLUSH_MS);
        scheduled = { hidden, cancel: () => clearTimeout(timer) };
      } else {
        const frame = requestAnimationFrame(flush);
        scheduled = { hidden, cancel: () => cancelAnimationFrame(frame) };
      }
    }
    return {
      flush,
      schedule,
      enqueue(event: PendingEvent) {
        events.push(event);
        schedule();
      },
      dispose() {
        scheduled?.cancel();
        scheduled = undefined;
        events = [];
      },
    };
  }, [apply]);
  useEffect(() => {
    document.addEventListener("visibilitychange", scheduler.schedule);
    return () => {
      document.removeEventListener("visibilitychange", scheduler.schedule);
      scheduler.dispose();
    };
  }, [scheduler]);
  return scheduler;
}
