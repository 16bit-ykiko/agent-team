import { useState, useRef, useCallback, useEffect, useLayoutEffect } from "react";
import type { Workspace } from "../state/useServer";
import type { ComposerState } from "./useComposer";
import { appendTranscriptToDraft } from "../workspace/useVoiceRecorder";
import {
  applyTextHighlight,
  buildBlockPick,
  buildTextPick,
  buildWholeMessagePick,
  movePick,
  recipientFor,
  recolorPick,
  resolveDomPath,
  resolveMediaPickTarget,
  resolvePickTarget,
  type Intent,
  type PickItem,
} from "../chat/multiSelect";
import {
  buildTextIndex,
  endpointExcerpt,
  hitTestPaintedInk,
  INK_EXCLUDED_SELECTOR,
  paintInkLayers,
  resolveOffsetAtPoint,
  restoreTextAnchor,
  snapToGrapheme,
  wordRangeAt,
  type InkOverlayItem,
  type PaintedHit,
  type TextIndex,
} from "../chat/textInk";
import { capturePageRegion, type ViewportRect } from "../chat/regionCapture";

const HOLD_ARM_MS = 180;
const SCROLL_SLOP_PX = 8;
const SLIDE_PAINT_DX_PX = 3;
const PAINT_DRAG_PX = 4;
const NATIVE_SCROLL_ABORT_PX = 12;
const AUTOSCROLL_EDGE_PX = 28;
const AUTOSCROLL_MAX_PX_S = 260;

const DRAG_EXCLUDED_SELECTOR =
  ".message-head, .compact-header, .step-header, .subagent-header, .banner-toggle, .history-hint";

function isPickableDragTarget(target: Element | null): Element | null {
  if (!target) return null;
  if (
    target.closest(INK_EXCLUDED_SELECTOR) ||
    target.closest(DRAG_EXCLUDED_SELECTOR) ||
    target.closest("summary")
  ) {
    return null;
  }
  const msgEl = target.closest(".message");
  return msgEl && msgEl.querySelector(".message-content, .msg-images") ? msgEl : null;
}

interface LiveStroke {
  messageId: string;
  msgEl: Element;
  index: TextIndex;
  anchorOffset: number;
  headOffset: number;
  start: number;
  end: number;
  intent: Intent;
  snapWords: boolean;
}

type TouchPhase = "idle" | "pending" | "armed" | "paint" | "scroll" | "cancelled";

export type MessagePicks = ReturnType<typeof useMessagePicks>;

export function useMessagePicks(
  activeWs: Workspace | undefined,
  composer: ComposerState,
  messagesContainerRef: React.RefObject<HTMLDivElement | null>,
  externalPaintingRef?: React.MutableRefObject<boolean>,
) {
  const { attachedPicks, setPicks, send, getText, setText } = composer;
  const activeWsId = activeWs?.id;
  const activeWsRef = useRef(activeWs);
  activeWsRef.current = activeWs;

  const [pickMode, setPickMode] = useState(false);
  const [activeIntent, setActiveIntent] = useState<Intent>("ask");
  const [boxArmed, setBoxArmed] = useState(false);
  const [draftPicks, setDraftPicks] = useState<PickItem[]>([]);
  const [undoStack, setUndoStack] = useState<PickItem[][]>([]);
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [adjustEdge, setAdjustEdge] = useState<"start" | "end" | null>(null);
  const [liveExcerpt, setLiveExcerpt] = useState<string | null>(null);
  const [pickTrayOpen, setPickTrayOpen] = useState(false);
  const [annotationNote, setAnnotationNote] = useState("");

  const activeIntentRef = useRef(activeIntent);
  activeIntentRef.current = activeIntent;
  const boxArmedRef = useRef(boxArmed);
  boxArmedRef.current = boxArmed;
  const draftPicksRef = useRef(draftPicks);
  draftPicksRef.current = draftPicks;
  const editingKeyRef = useRef(editingKey);
  editingKeyRef.current = editingKey;
  const adjustEdgeRef = useRef(adjustEdge);
  adjustEdgeRef.current = adjustEdge;
  const annotationNoteRef = useRef(annotationNote);
  annotationNoteRef.current = annotationNote;

  const liveStrokeRef = useRef<LiveStroke | null>(null);
  const internalPaintingRef = useRef(false);
  const isPaintingRef = externalPaintingRef ?? internalPaintingRef;
  const paintedHitsRef = useRef<PaintedHit[]>([]);
  const originAttachedRef = useRef<PickItem[]>([]);
  const rafPaintRef = useRef<number | null>(null);
  const lastGestureHandledAtRef = useRef(0);

  const blurActiveInput = useCallback(() => {
    const active = document.activeElement;
    if (active instanceof HTMLTextAreaElement || active instanceof HTMLInputElement) {
      active.blur();
    }
    window.getSelection()?.removeAllRanges();
  }, []);

  const commitPicks = useCallback((updater: (prev: PickItem[]) => PickItem[]) => {
    setDraftPicks((prev) => {
      const next = updater(prev);
      if (next !== prev) {
        setUndoStack((stack) => [...stack.slice(-24), prev]);
      }
      return next;
    });
  }, []);

  const paintNow = useCallback(() => {
    const container = messagesContainerRef.current;
    if (!container) return;
    if (!pickMode) {
      paintedHitsRef.current = paintInkLayers(container, [], resolveDomPath);
      return;
    }
    const items: InkOverlayItem[] = draftPicksRef.current.map((p) => ({
      key: p.key,
      messageId: p.messageId,
      intent: p.intent,
      anchor: p.anchor,
      blockPath: p.blockPath,
      regionRect: p.region?.messageRect,
      wholeMessage: p.kind === "message",
      editing: p.key === editingKeyRef.current,
    }));
    const live = liveStrokeRef.current;
    if (live && live.end > live.start) {
      items.push({
        key: "__live__",
        messageId: live.messageId,
        intent: live.intent,
        anchor: {
          messageId: live.messageId,
          start: live.start,
          end: live.end,
          exact: live.index.text.slice(live.start, live.end),
          prefix: live.index.text.slice(Math.max(0, live.start - 24), live.start),
          suffix: live.index.text.slice(live.end, Math.min(live.index.text.length, live.end + 24)),
        },
        live: true,
      });
    }
    paintedHitsRef.current = paintInkLayers(container, items, resolveDomPath);
  }, [messagesContainerRef, pickMode]);

  const schedulePaint = useCallback(() => {
    if (rafPaintRef.current != null) return;
    rafPaintRef.current = requestAnimationFrame(() => {
      rafPaintRef.current = null;
      paintNow();
    });
  }, [paintNow]);

  const clearLiveStroke = useCallback(() => {
    liveStrokeRef.current = null;
    isPaintingRef.current = false;
    setLiveExcerpt(null);
    schedulePaint();
  }, [isPaintingRef, schedulePaint]);

  const enterPickMode = useCallback(() => {
    blurActiveInput();
    originAttachedRef.current = attachedPicks;
    setDraftPicks(attachedPicks);
    setUndoStack([]);
    setBoxArmed(false);
    setEditingKey(null);
    setAdjustEdge(null);
    setLiveExcerpt(null);
    setPickTrayOpen(false);
    setPickMode(true);
  }, [attachedPicks, blurActiveInput]);

  const exitPickMode = useCallback(() => {
    liveStrokeRef.current = null;
    isPaintingRef.current = false;
    originAttachedRef.current = [];
    setPickMode(false);
    setBoxArmed(false);
    setDraftPicks([]);
    setUndoStack([]);
    setEditingKey(null);
    setAdjustEdge(null);
    setLiveExcerpt(null);
    setPickTrayOpen(false);
    setAnnotationNote("");
  }, [isPaintingRef]);

  const attachedRef = useRef(attachedPicks);
  useLayoutEffect(() => {
    const previous = attachedRef.current;
    attachedRef.current = attachedPicks;
    if (!pickMode || !previous.length) return;
    const removed = previous.filter((p) => !attachedPicks.includes(p));
    if (removed.length) setDraftPicks((current) => current.filter((p) => !removed.includes(p)));
  }, [pickMode, attachedPicks]);

  useLayoutEffect(exitPickMode, [activeWsId, exitPickMode]);

  useLayoutEffect(() => {
    paintNow();
  }, [paintNow, pickMode, draftPicks, editingKey, activeWs?.messages]);

  useEffect(() => {
    const container = messagesContainerRef.current;
    if (!pickMode || !container) return;

    const ro =
      typeof ResizeObserver !== "undefined" ? new ResizeObserver(() => schedulePaint()) : null;
    if (ro) {
      ro.observe(container);
      for (const msg of container.querySelectorAll(".message")) ro.observe(msg);
    }

    const mo =
      typeof MutationObserver !== "undefined"
        ? new MutationObserver((records) => {
            for (const rec of records) {
              const t = rec.target;
              if (t instanceof Element && t.closest(".ink-layer")) continue;
              schedulePaint();
              break;
            }
          })
        : null;
    mo?.observe(container, { childList: true, subtree: true, characterData: true });

    const onNestedScroll = () => schedulePaint();
    container.addEventListener("scroll", onNestedScroll, true);
    window.addEventListener("resize", schedulePaint);
    window.addEventListener("orientationchange", schedulePaint);
    const fonts = document.fonts;
    fonts?.addEventListener?.("loadingdone", schedulePaint);
    void fonts?.ready?.then(() => schedulePaint());

    return () => {
      ro?.disconnect();
      mo?.disconnect();
      container.removeEventListener("scroll", onNestedScroll, true);
      window.removeEventListener("resize", schedulePaint);
      window.removeEventListener("orientationchange", schedulePaint);
      fonts?.removeEventListener?.("loadingdone", schedulePaint);
      if (rafPaintRef.current != null) {
        cancelAnimationFrame(rafPaintRef.current);
        rafPaintRef.current = null;
      }
    };
  }, [pickMode, messagesContainerRef, schedulePaint, activeWs?.messages.length]);

  const computeRange = (
    index: TextIndex,
    anchorOffset: number,
    headOffset: number,
  ): { start: number; end: number } => {
    const rawStart = snapToGrapheme(index.text, Math.min(anchorOffset, headOffset));
    const rawEnd = snapToGrapheme(index.text, Math.max(anchorOffset, headOffset));
    const aWord = wordRangeAt(index.text, anchorOffset);
    const bWord = wordRangeAt(index.text, headOffset);
    // Always expand outward to include touched word boundaries; never shrink inward mid-drag.
    const start = Math.min(
      rawStart,
      aWord ? aWord.start : rawStart,
      bWord ? bWord.start : rawStart,
    );
    const end = Math.max(rawEnd, aWord ? aWord.end : rawEnd, bWord ? bWord.end : rawEnd);
    return { start, end };
  };

  const commitLiveStroke = useCallback(() => {
    const live = liveStrokeRef.current;
    liveStrokeRef.current = null;
    isPaintingRef.current = false;
    setLiveExcerpt(null);
    if (!live || live.end <= live.start) {
      schedulePaint();
      return;
    }
    const ws = activeWsRef.current;
    const msg = ws?.messages.find((m) => m.id === live.messageId);
    if (!ws || !msg) {
      schedulePaint();
      return;
    }
    const item = buildTextPick(msg, ws.agents, live.index, live.start, live.end, live.intent);
    if (!item) {
      schedulePaint();
      return;
    }
    setEditingKey(null);
    setAdjustEdge(null);
    commitPicks((prev) => applyTextHighlight(prev, item, live.index));
  }, [commitPicks, isPaintingRef, schedulePaint]);

  const adjustEditedBoundary = useCallback(
    (msgEl: Element, x: number, y: number, target: Element | null) => {
      const key = editingKeyRef.current;
      const edge = adjustEdgeRef.current;
      if (!key || !edge) return false;
      const current = draftPicksRef.current.find((p) => p.key === key);
      if (!current?.anchor) return false;
      const msgId = msgEl.id.startsWith("msg-") ? msgEl.id.slice(4) : "";
      if (msgId !== current.messageId) return false;
      const ws = activeWsRef.current;
      const msg = ws?.messages.find((m) => m.id === msgId);
      if (!ws || !msg) return false;
      const index = buildTextIndex(msgEl);
      if (!index) return false;
      const restored = restoreTextAnchor(index, current.anchor);
      if (!restored) return false;

      let offset = resolveOffsetAtPoint(index, x, y)?.offset ?? null;
      if (offset == null && target) {
        const run = index.runs.find((r) => target.contains(r.node));
        if (run) offset = edge === "start" ? run.start : run.end;
      }
      if (offset == null) return false;

      let nextStart = restored.start;
      let nextEnd = restored.end;
      if (edge === "start") {
        nextStart = Math.min(offset, nextEnd - 1);
      } else {
        nextEnd = Math.max(offset, nextStart + 1);
      }
      if (nextEnd <= nextStart) return false;
      const updated = buildTextPick(msg, ws.agents, index, nextStart, nextEnd, current.intent);
      if (!updated) return false;
      commitPicks((prev) => {
        const rest = prev.filter((p) => p.key !== key);
        return applyTextHighlight(rest, updated, index);
      });
      setEditingKey(updated.key);
      return true;
    },
    [commitPicks],
  );

  const handleTapOnContent = useCallback(
    (target: Element, x: number, y: number) => {
      const msgEl = target.closest(".message");
      if (!msgEl) return false;
      if (target.closest(INK_EXCLUDED_SELECTOR) || target.closest("summary")) return false;
      const msgId = msgEl.id.startsWith("msg-") ? msgEl.id.slice(4) : "";
      const ws = activeWsRef.current;
      const msg = ws?.messages.find((m) => m.id === msgId);
      if (!ws || !msg) return false;

      if (editingKeyRef.current && adjustEdgeRef.current) {
        if (adjustEditedBoundary(msgEl, x, y, target)) return true;
      }

      const hit = hitTestPaintedInk(paintedHitsRef.current, x, y);
      if (hit) {
        setAdjustEdge(null);
        setEditingKey(hit.key);
        return true;
      }

      if (editingKeyRef.current) {
        setEditingKey(null);
        setAdjustEdge(null);
        return true;
      }

      const mediaTarget = resolveMediaPickTarget(target, msgEl);
      if (mediaTarget) {
        const item = buildBlockPick(msg, ws.agents, mediaTarget, activeIntentRef.current);
        const existing = draftPicksRef.current.find((p) => p.key === item.key);
        if (existing) {
          setEditingKey(existing.key);
          return true;
        }
        commitPicks((prev) => [...prev, item]);
        return true;
      }

      const index = buildTextIndex(msgEl);
      if (!index || !index.text.trim()) return false;
      const pt = resolveOffsetAtPoint(index, x, y);
      let range: { start: number; end: number } | null = null;
      if (pt) {
        range = wordRangeAt(index.text, pt.offset);
      } else {
        // Fallback when layout rects are unavailable (e.g. jsdom synthetic click).
        const resolved = resolvePickTarget(target, msgEl);
        const host = resolved?.element ?? target;
        const matchingRuns = index.runs.filter((r) => host.contains(r.node));
        if (matchingRuns.length > 0) {
          const first = matchingRuns[0];
          const last = matchingRuns[matchingRuns.length - 1];
          range = { start: first.start, end: last.end };
        }
      }
      if (!range || range.end <= range.start) return false;
      const blockPath = resolvePickTarget(target, msgEl)?.blockPath ?? null;
      const item = buildTextPick(
        msg,
        ws.agents,
        index,
        range.start,
        range.end,
        activeIntentRef.current,
        blockPath,
      );
      if (!item) return false;
      commitPicks((prev) => applyTextHighlight(prev, item, index));
      return true;
    },
    [adjustEditedBoundary, commitPicks],
  );

  // Native touch + pointer gesture arbitration & selection suppression while pickMode is active.
  useEffect(() => {
    const container = messagesContainerRef.current;
    if (!pickMode || !container) return;

    let touchPhase: TouchPhase = "idle";
    let touchId: number | null = null;
    let touchStartX = 0;
    let touchStartY = 0;
    let touchStartScrollTop = 0;
    let lastPaintScrollTop = 0;
    let isAutoScrolling = false;
    let touchTarget: Element | null = null;
    let touchMsgEl: Element | null = null;
    let holdTimer: ReturnType<typeof setTimeout> | null = null;
    let autoScrollRaf: number | null = null;
    let lastTouchX = 0;
    let lastTouchY = 0;
    let lastFrameTs = 0;

    const stopAutoScroll = () => {
      if (autoScrollRaf != null) {
        cancelAnimationFrame(autoScrollRaf);
        autoScrollRaf = null;
      }
    };
    const clearHoldTimer = () => {
      if (holdTimer != null) {
        clearTimeout(holdTimer);
        holdTimer = null;
      }
    };

    const updateStrokeAt = (x: number, y: number) => {
      const live = liveStrokeRef.current;
      if (!live) return;
      const msgRect = live.msgEl.getBoundingClientRect();
      let offset: number | null = null;
      if (msgRect.height > 0 && y < msgRect.top) {
        offset = 0;
      } else if (msgRect.height > 0 && y > msgRect.bottom) {
        offset = live.index.text.length;
      } else {
        offset = resolveOffsetAtPoint(live.index, x, y)?.offset ?? null;
      }
      if (offset == null) return;
      const { start, end } = computeRange(live.index, live.anchorOffset, offset);
      live.headOffset = offset;
      live.start = start;
      live.end = end;
      const nextExcerpt = endpointExcerpt(live.index.text, offset);
      setLiveExcerpt((prev) => (prev === nextExcerpt ? prev : nextExcerpt));
      schedulePaint();
    };

    const runAutoScroll = (ts: number) => {
      if (!isPaintingRef.current || !liveStrokeRef.current) {
        autoScrollRaf = null;
        return;
      }
      const rect = container.getBoundingClientRect();
      const dt = lastFrameTs ? Math.min(0.05, (ts - lastFrameTs) / 1000) : 0.016;
      lastFrameTs = ts;
      let delta = 0;
      if (lastTouchY < rect.top + AUTOSCROLL_EDGE_PX) {
        const ratio = Math.min(
          1,
          (rect.top + AUTOSCROLL_EDGE_PX - lastTouchY) / AUTOSCROLL_EDGE_PX,
        );
        delta = -AUTOSCROLL_MAX_PX_S * ratio * dt;
      } else if (lastTouchY > rect.bottom - AUTOSCROLL_EDGE_PX) {
        const ratio = Math.min(
          1,
          (lastTouchY - (rect.bottom - AUTOSCROLL_EDGE_PX)) / AUTOSCROLL_EDGE_PX,
        );
        delta = AUTOSCROLL_MAX_PX_S * ratio * dt;
      }
      if (delta !== 0) {
        isAutoScrolling = true;
        container.scrollTop += delta;
        lastPaintScrollTop = container.scrollTop;
        isAutoScrolling = false;
        updateStrokeAt(lastTouchX, lastTouchY);
      }
      autoScrollRaf = requestAnimationFrame(runAutoScroll);
    };

    const startAutoScroll = () => {
      if (autoScrollRaf != null) return;
      lastFrameTs = 0;
      autoScrollRaf = requestAnimationFrame(runAutoScroll);
    };

    const beginLiveStroke = (msgEl: Element, x: number, y: number): boolean => {
      const index = buildTextIndex(msgEl);
      if (!index) return false;
      const pt = resolveOffsetAtPoint(index, x, y);
      if (!pt) return false;
      const word = wordRangeAt(index.text, pt.offset);
      const start = word ? word.start : pt.offset;
      const end = word ? word.end : Math.min(index.text.length, pt.offset + 1);
      liveStrokeRef.current = {
        messageId: index.messageId,
        msgEl,
        index,
        anchorOffset: pt.offset,
        headOffset: pt.offset,
        start,
        end,
        intent: activeIntentRef.current,
        snapWords: true,
      };
      isPaintingRef.current = true;
      setLiveExcerpt(endpointExcerpt(index.text, end));
      schedulePaint();
      return true;
    };

    const cancelTouch = () => {
      clearHoldTimer();
      stopAutoScroll();
      touchPhase = "cancelled";
      touchId = null;
      touchTarget = null;
      touchMsgEl = null;
      clearLiveStroke();
    };

    const onTouchStart = (e: TouchEvent) => {
      if (e.touches.length > 1) {
        if (touchPhase !== "idle") cancelTouch();
        return;
      }
      const touch = e.changedTouches[0];
      if (!touch) return;
      const target = touch.target instanceof Element ? touch.target : null;
      const msgEl = isPickableDragTarget(target);
      if (!target || !msgEl) return;

      touchId = touch.identifier;
      touchPhase = "pending";
      touchStartX = touch.clientX;
      touchStartY = touch.clientY;
      touchStartScrollTop = container.scrollTop;
      lastPaintScrollTop = container.scrollTop;
      lastTouchX = touch.clientX;
      lastTouchY = touch.clientY;
      touchTarget = target;
      touchMsgEl = msgEl;

      clearHoldTimer();
      holdTimer = setTimeout(() => {
        holdTimer = null;
        if (touchPhase !== "pending" || !touchMsgEl) return;
        if (beginLiveStroke(touchMsgEl, touchStartX, touchStartY)) {
          touchPhase = "armed";
          lastPaintScrollTop = container.scrollTop;
        }
      }, HOLD_ARM_MS);
    };

    const findTouch = (list: TouchList, id: number): Touch | null => {
      for (let i = 0; i < list.length; i++) {
        if (list[i].identifier === id) return list[i];
      }
      return null;
    };

    const onTouchMove = (e: TouchEvent) => {
      if (touchId == null) return;
      const touch = findTouch(e.touches, touchId);
      if (!touch) return;
      lastTouchX = touch.clientX;
      lastTouchY = touch.clientY;
      const dx = touch.clientX - touchStartX;
      const dy = touch.clientY - touchStartY;
      const absDx = Math.abs(dx);
      const absDy = Math.abs(dy);
      const dist = Math.hypot(dx, dy);

      if (touchPhase === "pending") {
        // Horizontal or diagonal slide paints immediately (0ms) so marker dragging feels native,
        // while straight vertical swipes hand off cleanly to 60fps native scrolling.
        if (absDx >= SLIDE_PAINT_DX_PX && absDx >= absDy * 0.7) {
          clearHoldTimer();
          if (e.cancelable) e.preventDefault();
          if (touchMsgEl && beginLiveStroke(touchMsgEl, touchStartX, touchStartY)) {
            touchPhase = "paint";
            lastPaintScrollTop = container.scrollTop;
            startAutoScroll();
            updateStrokeAt(touch.clientX, touch.clientY);
          } else {
            touchPhase = "scroll";
          }
          return;
        }
        if (absDy >= SCROLL_SLOP_PX && absDy > absDx * 1.35) {
          clearHoldTimer();
          touchPhase = "scroll";
        }
        return;
      }

      if (touchPhase === "armed") {
        if (
          !e.cancelable &&
          Math.abs(container.scrollTop - touchStartScrollTop) > NATIVE_SCROLL_ABORT_PX
        ) {
          cancelTouch();
          touchPhase = "scroll";
          return;
        }
        if (e.cancelable) e.preventDefault();
        if (dist >= PAINT_DRAG_PX) {
          touchPhase = "paint";
          lastPaintScrollTop = container.scrollTop;
          startAutoScroll();
          updateStrokeAt(touch.clientX, touch.clientY);
        }
        return;
      }

      if (touchPhase === "paint") {
        if (
          !e.cancelable &&
          !isAutoScrolling &&
          Math.abs(container.scrollTop - lastPaintScrollTop) > NATIVE_SCROLL_ABORT_PX
        ) {
          cancelTouch();
          return;
        }
        if (e.cancelable) e.preventDefault();
        lastPaintScrollTop = container.scrollTop;
        updateStrokeAt(touch.clientX, touch.clientY);
      }
    };

    const onTouchEnd = (e: TouchEvent) => {
      if (touchId == null) return;
      const touch = findTouch(e.changedTouches, touchId);
      if (!touch) return;
      clearHoldTimer();
      stopAutoScroll();
      const phase = touchPhase;
      const target = touchTarget;
      touchPhase = "idle";
      touchId = null;
      touchTarget = null;
      touchMsgEl = null;

      if (phase === "paint" || phase === "armed") {
        lastGestureHandledAtRef.current = Date.now();
        commitLiveStroke();
        return;
      }
      if (
        phase === "pending" &&
        target &&
        (target.closest(".message-content, .msg-images") ||
          hitTestPaintedInk(paintedHitsRef.current, touch.clientX, touch.clientY))
      ) {
        lastGestureHandledAtRef.current = Date.now();
        handleTapOnContent(target, touch.clientX, touch.clientY);
      }
    };

    // Desktop Pointer Events (mouse / pen; touch is arbitrated by touch listeners above).
    let pointerId: number | null = null;
    let pointerStartX = 0;
    let pointerStartY = 0;
    let pointerTarget: Element | null = null;
    let pointerMsgEl: Element | null = null;
    let pointerDragging = false;

    const onPointerDown = (e: PointerEvent) => {
      if (e.pointerType === "touch" || e.button !== 0) return;
      const target = e.target instanceof Element ? e.target : null;
      const msgEl = isPickableDragTarget(target);
      if (!target || !msgEl) return;

      pointerId = e.pointerId;
      pointerStartX = e.clientX;
      pointerStartY = e.clientY;
      lastTouchX = e.clientX;
      lastTouchY = e.clientY;
      pointerTarget = target;
      pointerMsgEl = msgEl;
      pointerDragging = false;
    };

    const onPointerMove = (e: PointerEvent) => {
      if (pointerId == null || e.pointerId !== pointerId) return;
      lastTouchX = e.clientX;
      lastTouchY = e.clientY;
      if (!pointerDragging) {
        if (Math.hypot(e.clientX - pointerStartX, e.clientY - pointerStartY) < PAINT_DRAG_PX) {
          return;
        }
        if (!pointerMsgEl || !beginLiveStroke(pointerMsgEl, pointerStartX, pointerStartY)) {
          pointerId = null;
          return;
        }
        pointerDragging = true;
        try {
          container.setPointerCapture?.(e.pointerId);
        } catch {}
        startAutoScroll();
      }
      e.preventDefault();
      updateStrokeAt(e.clientX, e.clientY);
    };

    const endPointer = (e: PointerEvent, commit: boolean) => {
      if (pointerId == null || e.pointerId !== pointerId) return;
      stopAutoScroll();
      const wasDragging = pointerDragging;
      const target = pointerTarget;
      pointerId = null;
      pointerTarget = null;
      pointerMsgEl = null;
      pointerDragging = false;
      try {
        if (container.hasPointerCapture?.(e.pointerId)) {
          container.releasePointerCapture(e.pointerId);
        }
      } catch {}

      if (wasDragging) {
        lastGestureHandledAtRef.current = Date.now();
        if (commit) commitLiveStroke();
        else clearLiveStroke();
      } else if (
        commit &&
        target &&
        (target.closest(".message-content, .msg-images") ||
          hitTestPaintedInk(paintedHitsRef.current, e.clientX, e.clientY))
      ) {
        lastGestureHandledAtRef.current = Date.now();
        handleTapOnContent(target, e.clientX, e.clientY);
      }
    };

    const onPointerUp = (e: PointerEvent) => endPointer(e, true);
    const onPointerCancel = (e: PointerEvent) => endPointer(e, false);

    const onClickCapture = (e: MouseEvent) => {
      const target = e.target instanceof Element ? e.target : null;
      if (!target) return;
      if (target.closest(".step-header, .subagent-header, .banner-toggle, .history-hint")) return;
      const inContent = target.closest(".message-content, .msg-images");
      if (!inContent) {
        if (target.closest(".message-avatar-btn, .from-author")) {
          e.preventDefault();
          e.stopPropagation();
        }
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      // If pointerup/touchend didn't precede this click (e.g. keyboard or synthetic click), handle tap now.
      if (Date.now() - lastGestureHandledAtRef.current > 350) {
        handleTapOnContent(target, e.clientX, e.clientY);
      }
    };

    const preventNativeSelection = (e: Event) => {
      const target = e.target instanceof Element ? e.target : null;
      if (target?.closest(".message-content, .msg-images")) e.preventDefault();
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") cancelTouch();
    };

    container.addEventListener("touchstart", onTouchStart, { passive: true });
    container.addEventListener("touchmove", onTouchMove, { passive: false });
    container.addEventListener("touchend", onTouchEnd, { passive: true });
    container.addEventListener("touchcancel", cancelTouch, { passive: true });
    container.addEventListener("pointerdown", onPointerDown);
    container.addEventListener("pointermove", onPointerMove);
    container.addEventListener("pointerup", onPointerUp);
    container.addEventListener("pointercancel", onPointerCancel);
    container.addEventListener("click", onClickCapture, true);
    container.addEventListener("selectstart", preventNativeSelection);
    container.addEventListener("contextmenu", preventNativeSelection);
    container.addEventListener("dragstart", preventNativeSelection);
    document.addEventListener("visibilitychange", onVisibilityChange);

    return () => {
      clearHoldTimer();
      stopAutoScroll();
      container.removeEventListener("touchstart", onTouchStart);
      container.removeEventListener("touchmove", onTouchMove);
      container.removeEventListener("touchend", onTouchEnd);
      container.removeEventListener("touchcancel", cancelTouch);
      container.removeEventListener("pointerdown", onPointerDown);
      container.removeEventListener("pointermove", onPointerMove);
      container.removeEventListener("pointerup", onPointerUp);
      container.removeEventListener("pointercancel", onPointerCancel);
      container.removeEventListener("click", onClickCapture, true);
      container.removeEventListener("selectstart", preventNativeSelection);
      container.removeEventListener("contextmenu", preventNativeSelection);
      container.removeEventListener("dragstart", preventNativeSelection);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [
    pickMode,
    messagesContainerRef,
    isPaintingRef,
    schedulePaint,
    commitLiveStroke,
    clearLiveStroke,
    handleTapOnContent,
  ]);

  const handleUndo = useCallback(() => {
    setUndoStack((stack) => {
      if (stack.length === 0) return stack;
      const prev = stack[stack.length - 1];
      setDraftPicks(prev);
      setEditingKey(null);
      setAdjustEdge(null);
      if (prev.length === 0) setPickTrayOpen(false);
      return stack.slice(0, -1);
    });
  }, []);

  useEffect(() => {
    if (!pickMode) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      const target = e.target;
      if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) return;
      if (e.key === "Escape") {
        e.preventDefault();
        if (boxArmedRef.current) {
          setBoxArmed(false);
        } else if (liveStrokeRef.current) {
          clearLiveStroke();
        } else if (adjustEdgeRef.current) {
          setAdjustEdge(null);
        } else if (editingKeyRef.current) {
          setEditingKey(null);
        } else if (pickTrayOpen) {
          setPickTrayOpen(false);
        } else {
          exitPickMode();
        }
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "z" && !e.shiftKey) {
        e.preventDefault();
        handleUndo();
        return;
      }
      if (!e.metaKey && !e.ctrlKey && !e.altKey) {
        if (e.key === "1") setActiveIntent("ask");
        else if (e.key === "2") setActiveIntent("adopt");
        else if (e.key === "3") setActiveIntent("fix");
        else if (e.key.toLowerCase() === "b") {
          e.preventDefault();
          setEditingKey(null);
          setAdjustEdge(null);
          setPickTrayOpen(false);
          setBoxArmed((v) => !v);
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [pickMode, pickTrayOpen, clearLiveStroke, exitPickMode, handleUndo]);

  const handleRecolorPick = useCallback(
    (key: string, intent: Intent) => {
      const item = draftPicksRef.current.find((p) => p.key === key);
      if (!item) return;
      const msgEl = document.getElementById(`msg-${item.messageId}`);
      const index = msgEl ? buildTextIndex(msgEl) : null;
      commitPicks((prev) => recolorPick(prev, key, intent, index));
    },
    [commitPicks],
  );

  const handleRemoveDraftPick = useCallback(
    (key: string) => {
      commitPicks((prev) => {
        const remaining = prev.filter((p) => p.key !== key);
        if (!remaining.length) setPickTrayOpen(false);
        return remaining;
      });
      if (editingKeyRef.current === key) {
        setEditingKey(null);
        setAdjustEdge(null);
      }
    },
    [commitPicks],
  );

  const handleMoveDraftPick = useCallback(
    (index: number, delta: -1 | 1) => {
      commitPicks((prev) => movePick(prev, index, delta));
    },
    [commitPicks],
  );

  const handleClearDraftPicks = useCallback(() => {
    commitPicks(() => []);
    setEditingKey(null);
    setAdjustEdge(null);
    setPickTrayOpen(false);
  }, [commitPicks]);

  const handleExpandPickToBlock = useCallback(
    (key: string) => {
      const item = draftPicksRef.current.find((p) => p.key === key);
      const ws = activeWsRef.current;
      const msg = ws?.messages.find((m) => m.id === item?.messageId);
      if (!item || !ws || !msg || !item.blockPath) return;
      const msgEl = document.getElementById(`msg-${item.messageId}`);
      if (!msgEl) return;
      const target = resolveDomPath(msgEl, item.blockPath);
      if (!target) return;
      const resolved = resolvePickTarget(target, msgEl);
      if (!resolved) return;
      const expanded = buildBlockPick(msg, ws.agents, resolved, item.intent);
      commitPicks((prev) => {
        const filtered = prev.filter((p) => p.key !== key && p.key !== expanded.key);
        const idx = prev.findIndex((p) => p.key === key);
        const next = [...filtered];
        next.splice(Math.max(0, Math.min(idx, next.length)), 0, expanded);
        return next;
      });
      if (editingKeyRef.current === key) setEditingKey(expanded.key);
    },
    [commitPicks],
  );

  const handleExpandPickToWhole = useCallback(
    (key: string) => {
      const item = draftPicksRef.current.find((p) => p.key === key);
      const ws = activeWsRef.current;
      const msg = ws?.messages.find((m) => m.id === item?.messageId);
      if (!item || !ws || !msg) return;
      const whole = buildWholeMessagePick(msg, ws.agents, item.intent);
      commitPicks((prev) => {
        const idx = prev.findIndex((p) => p.key === key);
        const filtered = prev.filter((p) => p.key !== key && p.key !== whole.key);
        const next = [...filtered];
        next.splice(Math.max(0, Math.min(idx, next.length)), 0, whole);
        return next;
      });
      if (editingKeyRef.current === key) setEditingKey(whole.key);
    },
    [commitPicks],
  );

  const handleJumpToPick = useCallback((pick: PickItem) => {
    const msgEl = document.getElementById(`msg-${pick.messageId}`);
    msgEl?.scrollIntoView({ behavior: "smooth", block: "center" });
    setEditingKey(pick.key);
    setPickTrayOpen(false);
  }, []);

  const appendAnnotationNote = useCallback((transcript: string) => {
    setAnnotationNote((prev) => appendTranscriptToDraft(prev, transcript));
  }, []);

  const handleAttachPicks = useCallback(() => {
    const currentPicks = draftPicksRef.current;
    const note = annotationNoteRef.current.trim();
    if (!currentPicks.length && !note) return;
    if (currentPicks.length) setPicks(currentPicks);
    if (note && activeWsId) {
      setText(appendTranscriptToDraft(getText(activeWsId), note), activeWsId);
    }
    exitPickMode();
  }, [activeWsId, exitPickMode, getText, setPicks, setText]);

  const handleSendPicksNow = useCallback(
    async (extraNote?: string) => {
      const ws = activeWsRef.current;
      if (!ws) return false;
      const snapshotWsId = ws.id;
      const snapshotPicks = draftPicksRef.current;
      const combinedNote = extraNote
        ? appendTranscriptToDraft(annotationNoteRef.current, extraNote)
        : annotationNoteRef.current;
      const trimmedNote = combinedNote.trim();
      if (!snapshotPicks.length && !trimmedNote) return false;
      const { token } = recipientFor(ws.agents, trimmedNote);
      const sent = await send({
        picks: snapshotPicks,
        note: trimmedNote,
        recipientToken: token,
        replacedPicks: originAttachedRef.current,
      });
      if (!sent) return false;
      if (activeWsRef.current?.id !== snapshotWsId) return true;
      const remaining = draftPicksRef.current.filter((p) => !snapshotPicks.includes(p));
      if (remaining.length === 0) {
        exitPickMode();
      } else {
        setDraftPicks(remaining);
        if (annotationNoteRef.current === combinedNote || !extraNote) {
          setAnnotationNote("");
        }
      }
      return true;
    },
    [exitPickMode, send],
  );

  const toggleBoxArmed = useCallback(() => {
    setEditingKey(null);
    setAdjustEdge(null);
    setPickTrayOpen(false);
    setBoxArmed((v) => !v);
  }, []);

  const handleCaptureBox = useCallback(
    async (box: ViewportRect) => {
      const ws = activeWsRef.current;
      const appRoot = document.querySelector(".app") ?? document.body;
      if (!ws || !appRoot) return;
      const item = await capturePageRegion(
        box,
        appRoot,
        activeIntentRef.current,
        ws.agents,
        ws.messages,
      );
      if (!item) return;
      commitPicks((prev) => [...prev, item]);
    },
    [commitPicks],
  );

  const editingPick = editingKey ? (draftPicks.find((p) => p.key === editingKey) ?? null) : null;

  return {
    pickMode,
    activeIntent,
    setActiveIntent,
    boxArmed,
    setBoxArmed,
    toggleBoxArmed,
    handleCaptureBox,
    draftPicks,
    editingKey,
    editingPick,
    setEditingKey,
    adjustEdge,
    setAdjustEdge,
    liveExcerpt,
    canUndo: undoStack.length > 0,
    handleUndo,
    pickTrayOpen,
    setPickTrayOpen,
    annotationNote,
    setAnnotationNote,
    appendAnnotationNote,
    hasPendingAnnotation: draftPicks.length > 0 || annotationNote.trim().length > 0,
    isPaintingRef,
    enterPickMode,
    exitPickMode,
    handleRecolorPick,
    handleRemoveDraftPick,
    handleMoveDraftPick,
    handleClearDraftPicks,
    handleExpandPickToBlock,
    handleExpandPickToWhole,
    handleJumpToPick,
    handleAttachPicks,
    handleSendPicksNow,
  };
}
