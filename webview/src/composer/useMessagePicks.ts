import { useState, useRef, useCallback, useEffect, useLayoutEffect, useMemo } from "react";
import type { Workspace, Message } from "../state/useServer";
import type { ComposerState } from "./useComposer";
import {
  buildBlockPick,
  buildWholeMessagePick,
  movePick,
  resolvePickTarget,
  syncPickHighlights,
  togglePick,
  type PickItem,
} from "../chat/multiSelect";

export type MessagePicks = ReturnType<typeof useMessagePicks>;
export function useMessagePicks(
  activeWs: Workspace | undefined,
  composer: ComposerState,
  messagesContainerRef: React.RefObject<HTMLDivElement | null>,
) {
  const { attachedPicks, setPicks, send } = composer;
  const activeWsId = activeWs?.id;
  const activeWsRef = useRef(activeWs);
  activeWsRef.current = activeWs;
  const [pickMode, setPickMode] = useState(false);
  const [draftPicks, setDraftPicks] = useState<PickItem[]>([]);
  const [pickTrayOpen, setPickTrayOpen] = useState(false);
  const wholePickOrders = useMemo(() => {
    const map = new Map<string, number>();
    if (!pickMode) return map;
    for (let i = 0; i < draftPicks.length; i++) {
      const p = draftPicks[i];
      if (p.kind === "message") map.set(p.messageId, i + 1);
    }
    return map;
  }, [pickMode, draftPicks]);
  const blurActiveInput = useCallback(() => {
    const active = document.activeElement;
    if (active instanceof HTMLTextAreaElement || active instanceof HTMLInputElement) {
      active.blur();
    }
    window.getSelection()?.removeAllRanges();
  }, []);

  const enterPickMode = useCallback(() => {
    blurActiveInput();
    setDraftPicks(attachedPicks);
    setPickTrayOpen(false);
    setPickMode(true);
  }, [attachedPicks, blurActiveInput]);

  const exitPickMode = useCallback(() => {
    setPickMode(false);
    setDraftPicks([]);
    setPickTrayOpen(false);
  }, []);

  const attachedRef = useRef(attachedPicks);
  useLayoutEffect(() => {
    const previous = attachedRef.current;
    attachedRef.current = attachedPicks;
    if (!pickMode || !previous.length) return;
    const removed = previous.filter((p) => !attachedPicks.includes(p));
    if (removed.length) setDraftPicks((current) => current.filter((p) => !removed.includes(p)));
  }, [pickMode, attachedPicks]);

  const selectionRef = useRef(draftPicks);
  selectionRef.current = draftPicks;
  useLayoutEffect(exitPickMode, [activeWsId, exitPickMode]);
  useEffect(() => {
    if (!pickMode) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        exitPickMode();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [pickMode, exitPickMode]);

  useLayoutEffect(() => {
    syncPickHighlights(messagesContainerRef.current, pickMode ? draftPicks : []);
  }, [pickMode, draftPicks, activeWs?.messages, messagesContainerRef]);

  const handleToggleWholePick = useCallback((msg: Message) => {
    const ws = activeWsRef.current;
    if (!ws) return;
    const item = buildWholeMessagePick(msg, ws.agents);
    setDraftPicks((prev) => togglePick(prev, item));
  }, []);

  const handleMessagesPickClick = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    const target = e.target as Element | null;
    if (!target) return;
    if (target.closest(".pick-msg-toggle, .history-hint")) return;
    const msgEl = target.closest(".message");
    if (!msgEl) return;
    const msgId = msgEl.id.startsWith("msg-") ? msgEl.id.slice(4) : "";
    const ws = activeWsRef.current;
    const msg = ws?.messages.find((m) => m.id === msgId);
    if (!ws || !msg) return;
    const resolved = resolvePickTarget(target, msgEl);
    if (resolved) {
      e.preventDefault();
      e.stopPropagation();
      const item = buildBlockPick(msg, ws.agents, resolved);
      setDraftPicks((prev) => togglePick(prev, item));
      return;
    }
    if (target.closest("a, .file-ref, .message-avatar-btn, .from-author, .media-image-trigger")) {
      e.preventDefault();
      e.stopPropagation();
    }
  }, []);

  const handleRemoveDraftPick = (key: string) => {
    const remaining = draftPicks.filter((p) => p.key !== key);
    setDraftPicks(remaining);
    if (!remaining.length) setPickTrayOpen(false);
  };
  const handleMoveDraftPick = useCallback((index: number, delta: -1 | 1) => {
    setDraftPicks((prev) => movePick(prev, index, delta));
  }, []);

  const handleClearDraftPicks = useCallback(() => {
    setDraftPicks([]);
    setPickTrayOpen(false);
  }, []);

  const handleAttachPicks = () => {
    if (!draftPicks.length) return;
    setPicks(draftPicks);
    exitPickMode();
  };
  const handleSendPicksNow = async () => {
    if (!draftPicks.length || !(await send(draftPicks))) return;
    if (activeWsRef.current?.id !== activeWsId) return;
    if (selectionRef.current.every((p) => draftPicks.includes(p))) exitPickMode();
    else setDraftPicks((prev) => prev.filter((p) => !draftPicks.includes(p)));
  };
  return {
    pickMode,
    draftPicks,
    pickTrayOpen,
    setPickTrayOpen,
    wholePickOrders,
    enterPickMode,
    exitPickMode,
    handleMessagesPickClick,
    handleToggleWholePick,
    handleRemoveDraftPick,
    handleMoveDraftPick,
    handleClearDraftPicks,
    handleAttachPicks,
    handleSendPicksNow,
  };
}
