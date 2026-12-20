import { useState, useRef, useEffect, useLayoutEffect, useCallback } from "react";
import { type Workspace } from "../state/useServer";
import type { Server } from "../state/useServer";
import type { useHistorySearch } from "./useHistorySearch";

// Paging back to a search hit: the server's maximum page, and how far back
// to go before giving up.
const JUMP_PAGE = 200;
const JUMP_MAX_PAGES = 10;
export function useTranscriptScroll(
  activeWs: Workspace | undefined,
  { connected, generation, loadMessages }: Server,
  messagesContainerRef: React.RefObject<HTMLDivElement | null>,
  { pendingJump, setPendingJump }: ReturnType<typeof useHistorySearch>,
  setNotice: (msg: string) => void,
  suspendFollowRef?: React.RefObject<boolean>,
) {
  const activeWsId = activeWs?.id;
  const [highlight, setHighlight] = useState<{ wsId: string; msgId: string } | null>(null);
  const highlightMsgId = highlight?.wsId === activeWsId ? highlight?.msgId : null;
  useEffect(() => {
    if (!highlight) return;
    if (highlight.wsId !== activeWsId) {
      setHighlight(null);
      return;
    }
    const scroll = setTimeout(
      () =>
        document
          .getElementById("msg-" + highlight.msgId)
          ?.scrollIntoView({ behavior: "smooth", block: "center" }),
      100,
    );
    const clear = setTimeout(() => setHighlight(null), 2100);
    return () => {
      clearTimeout(scroll);
      clearTimeout(clear);
    };
  }, [highlight, activeWsId]);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  // Also on every reconnect: the newest page resyncs in place, without
  // touching the draft or the reader's scroll position.
  useEffect(() => {
    if (activeWsId && connected) loadMessages(activeWsId);
  }, [activeWsId, connected, generation, loadMessages]);

  // The open workspace dropped its history (archived while in view, e.g. by
  // a project's lead): fetch it again rather than spin until a switch.
  const activeLoaded = activeWs?.messagesLoaded ?? true;
  const loadedRef = useRef({ id: activeWsId, loaded: activeLoaded });
  useEffect(() => {
    const prev = loadedRef.current;
    loadedRef.current = { id: activeWsId, loaded: activeLoaded };
    if (connected && activeWsId && prev.id === activeWsId && prev.loaded && !activeLoaded) {
      loadMessages(activeWsId);
    }
  }, [activeWsId, activeLoaded, connected, loadMessages]);

  // Prepending a page changes scrollHeight; Safari has no overflow-anchor,
  // so remember where we were and restore it once the page is in the DOM.
  const anchorRef = useRef<{ wsId: string; firstId: string; height: number; top: number } | null>(
    null,
  );
  const onMessagesScroll = useCallback(() => {
    const el = messagesContainerRef.current;
    if (!el || !activeWs || activeWs.loadingOlder) return;
    if (el.scrollTop < 80 && activeWs.hasMore) {
      const oldest = activeWs.messages[0];
      if (oldest) {
        anchorRef.current = {
          wsId: activeWs.id,
          firstId: oldest.id,
          height: el.scrollHeight,
          top: el.scrollTop,
        };
        loadMessages(activeWs.id, oldest.timestamp);
      }
    }
  }, [activeWs, loadMessages, messagesContainerRef]);

  const firstMsgId = activeWs?.messages[0]?.id;
  useLayoutEffect(() => {
    const a = anchorRef.current;
    const el = messagesContainerRef.current;
    if (!a || !el || !activeWs || a.wsId !== activeWs.id) return;
    if (firstMsgId === a.firstId) return;
    anchorRef.current = null;
    el.scrollTop = a.top + (el.scrollHeight - a.height);
  }, [firstMsgId, activeWs, messagesContainerRef]);

  const prevMsgCountRef = useRef(0);
  const userScrolledUpRef = useRef(false);
  // Whether a growing reply keeps the view pinned to its end. Any upward
  // scroll lets go (a finger dragging back to reread moves a few pixels per
  // frame, far less than "scrolled up"); the very bottom takes hold again.
  const stuckToBottomRef = useRef(true);
  const lastScrollTopRef = useRef(0);
  const wasStreamingRef = useRef(false);

  const onMessagesScrollTrack = useCallback(() => {
    const el = messagesContainerRef.current;
    if (!el) return;
    const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    userScrolledUpRef.current = distFromBottom > 150;
    if (distFromBottom <= 8) stuckToBottomRef.current = true;
    else if (el.scrollTop < lastScrollTopRef.current || userScrolledUpRef.current) {
      stuckToBottomRef.current = false;
    }
    lastScrollTopRef.current = el.scrollTop;
    onMessagesScroll();
  }, [onMessagesScroll, messagesContainerRef]);

  // The composer growing (a long draft, the command list) takes the
  // transcript's room from below: a reader at the end stays there. Keyed on
  // the open workspace's id, not the one asked for: the transcript exists
  // once the workspace does.
  useEffect(() => {
    const el = messagesContainerRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    let height = el.clientHeight;
    const ro = new ResizeObserver(() => {
      // At the end in the old box (content that grew meanwhile, a box the
      // reader opened, says not); a pixel short is settleScroller's nudge.
      const wasAtEnd = el.scrollHeight - el.scrollTop - height <= 8;
      const shrank = el.clientHeight < height;
      height = el.clientHeight;
      if (shrank && wasAtEnd && el.scrollHeight - el.scrollTop - el.clientHeight > 1) {
        el.scrollTop = el.scrollHeight;
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [activeWs?.id, messagesContainerRef]);

  // Follow the conversation while the reader is at the bottom: a new
  // message scrolls into view, a streaming one keeps the end pinned. Only
  // while something streams (or just finished): a reply growing because the
  // reader opened a box must stay where they tapped.
  useLayoutEffect(() => {
    const msgs = activeWs?.messages ?? [];
    const prevCount = prevMsgCountRef.current;
    prevMsgCountRef.current = msgs.length;
    const streaming = msgs.some((m) => m.status === "streaming");
    const wasStreaming = wasStreamingRef.current;
    wasStreamingRef.current = streaming;
    if (suspendFollowRef?.current) return;
    if (prevCount === 0 && msgs.length > 0) {
      messagesEndRef.current?.scrollIntoView();
    } else if (msgs.length > prevCount) {
      if (!userScrolledUpRef.current) {
        messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
      }
    } else if (stuckToBottomRef.current && (streaming || wasStreaming)) {
      const el = messagesContainerRef.current;
      if (el) el.scrollTop = el.scrollHeight;
    }
  }, [activeWs?.messages, messagesContainerRef, suspendFollowRef]);

  useEffect(() => {
    anchorRef.current = null;
    userScrolledUpRef.current = false;
    stuckToBottomRef.current = true;
    prevMsgCountRef.current = 0;
    const frame = requestAnimationFrame(() => {
      messagesEndRef.current?.scrollIntoView();
    });
    return () => cancelAnimationFrame(frame);
  }, [activeWsId]);
  useEffect(() => {
    const jump = pendingJump;
    if (!jump) return;
    if (activeWsId !== jump.wsId) {
      // The reader went elsewhere: coming back later must not resume it.
      setPendingJump(null);
      return;
    }
    if (!connected || !activeWs || !activeWs.messagesLoaded) return;
    if (jump.waitForPage === (activeWs.latestPageTick ?? 0)) return;
    if (activeWs.messages.some((m) => m.id === jump.msgId)) {
      setPendingJump(null);
      setHighlight(jump);
      return;
    }
    if (activeWs.loadingOlder) return;
    const oldest = activeWs.messages[0];
    if (activeWs.hasMore && oldest && jump.pages < JUMP_MAX_PAGES) {
      // Prepended pages must not pull the view back to the bottom.
      userScrolledUpRef.current = true;
      stuckToBottomRef.current = false;
      loadMessages(activeWs.id, oldest.timestamp, JUMP_PAGE);
      setPendingJump({ ...jump, pages: jump.pages + 1 });
    } else {
      setPendingJump(null);
      setNotice(
        activeWs.hasMore && oldest
          ? "Reached the 10-page search limit. Older messages no longer load automatically. Scroll up to continue."
          : "That message is no longer in the history.",
      );
    }
  }, [pendingJump, activeWsId, activeWs, loadMessages, connected, setPendingJump, setNotice]);

  return { messagesEndRef, highlightMsgId, onMessagesScrollTrack };
}
