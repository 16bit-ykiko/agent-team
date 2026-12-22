import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Icon } from "../panels/Icon";
import { INTENT_META, PICK_KIND_LABEL, type Intent, type PickItem } from "./multiSelect";
import type { ViewportRect } from "./regionCapture";
import { formatElapsed } from "../workspace/VoiceRecorder";
import type { VoiceRecorderController } from "../workspace/useVoiceRecorder";

const PEN_INTENTS: readonly Intent[] = ["ask", "adopt", "fix"];
const MIN_BOX_PX = 10;

function BoxCaptureOverlay({
  intent,
  onCapture,
}: {
  intent: Intent;
  onCapture: (box: ViewportRect) => void | Promise<void>;
}) {
  const overlayRef = useRef<HTMLDivElement>(null);
  const startRef = useRef<{ id: number; x: number; y: number } | null>(null);
  const [box, setBox] = useState<ViewportRect | null>(null);

  const computeBox = (x1: number, y1: number, x2: number, y2: number): ViewportRect => ({
    left: Math.min(x1, x2),
    top: Math.min(y1, y2),
    width: Math.abs(x2 - x1),
    height: Math.abs(y2 - y1),
  });

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 && e.pointerType === "mouse") return;
    e.preventDefault();
    startRef.current = { id: e.pointerId, x: e.clientX, y: e.clientY };
    setBox({ left: e.clientX, top: e.clientY, width: 0, height: 0 });
    try {
      e.currentTarget.setPointerCapture?.(e.pointerId);
    } catch {}
  };

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const start = startRef.current;
    if (!start || start.id !== e.pointerId) return;
    e.preventDefault();
    setBox(computeBox(start.x, start.y, e.clientX, e.clientY));
  };

  const finish = (e: React.PointerEvent<HTMLDivElement>, commit: boolean) => {
    const start = startRef.current;
    if (!start || start.id !== e.pointerId) return;
    startRef.current = null;
    try {
      if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {}
    const rect = computeBox(start.x, start.y, e.clientX, e.clientY);
    setBox(null);
    if (!commit || rect.width < MIN_BOX_PX || rect.height < MIN_BOX_PX) {
      return;
    }
    const overlay = overlayRef.current;
    if (overlay) overlay.style.pointerEvents = "none";
    void Promise.resolve(onCapture(rect)).finally(() => {
      if (overlay) overlay.style.pointerEvents = "";
    });
  };

  return createPortal(
    <div
      ref={overlayRef}
      className="box-capture-overlay"
      role="application"
      aria-label="框选页面任意区域"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={(e) => finish(e, true)}
      onPointerCancel={(e) => finish(e, false)}
    >
      {box && box.width >= 2 && box.height >= 2 && (
        <div
          className={`box-live-rect intent-${intent}`}
          style={{
            left: `${box.left}px`,
            top: `${box.top}px`,
            width: `${box.width}px`,
            height: `${box.height}px`,
          }}
        >
          <span className="box-tick box-tick-tl" aria-hidden="true" />
          <span className="box-tick box-tick-tr" aria-hidden="true" />
          <span className="box-tick box-tick-bl" aria-hidden="true" />
          <span className="box-tick box-tick-br" aria-hidden="true" />
        </div>
      )}
    </div>,
    document.body,
  );
}

export function SelectionBar({
  picks,
  activeIntent,
  onSelectIntent,
  boxArmed = false,
  onToggleBox,
  onCaptureBox,
  editingPick,
  onCancelEdit,
  adjustEdge,
  onSetAdjustEdge,
  liveExcerpt,
  canUndo,
  onUndo,
  trayOpen,
  onToggleTray,
  onRecolor,
  onRemove,
  onMove,
  onExpandBlock,
  onExpandWhole,
  onJump,
  onClear,
  onExit,
  onAttach,
  onSendNow,
  canSend,
  targetBusy,
  targetName,
  voice,
  voiceEnabled,
  annotationNote,
  onClearNote,
}: {
  picks: PickItem[];
  activeIntent: Intent;
  onSelectIntent: (intent: Intent) => void;
  boxArmed?: boolean;
  onToggleBox?: () => void;
  onCaptureBox?: (box: ViewportRect) => void | Promise<void>;
  editingPick: PickItem | null;
  onCancelEdit: () => void;
  adjustEdge: "start" | "end" | null;
  onSetAdjustEdge: (edge: "start" | "end" | null) => void;
  liveExcerpt: string | null;
  canUndo: boolean;
  onUndo: () => void;
  trayOpen: boolean;
  onToggleTray: () => void;
  onRecolor: (key: string, intent: Intent) => void;
  onRemove: (key: string) => void;
  onMove: (index: number, delta: -1 | 1) => void;
  onExpandBlock: (key: string) => void;
  onExpandWhole: (key: string) => void;
  onJump: (pick: PickItem) => void;
  onClear: () => void;
  onExit: () => void;
  onAttach: () => void;
  onSendNow: () => void;
  canSend: boolean;
  targetBusy?: boolean;
  targetName?: string;
  voice?: VoiceRecorderController;
  voiceEnabled?: boolean;
  annotationNote?: string;
  onClearNote?: () => void;
}) {
  const shellRef = useRef<HTMLDivElement>(null);
  const [dragOffset, setDragOffset] = useState({ x: 0, y: 0 });
  const [dockBottom, setDockBottom] = useState<number | null>(null);

  const clampOffset = useCallback((x: number, y: number, currentBottom: number | null) => {
    const vv = window.visualViewport;
    const vw = vv?.width || window.innerWidth || 390;
    const vh = vv?.height || window.innerHeight || 844;
    const vvTop = vv?.offsetTop || 0;
    const maxDx = Math.max(0, vw / 2 - 40);
    const nextX = Math.max(-maxDx, Math.min(maxDx, x));
    const headerRect = document
      .querySelector(".panel-header, .empty-header")
      ?.getBoundingClientRect();
    const titlebarRect = document.querySelector(".titlebar")?.getBoundingClientRect();
    const composerRect = document.querySelector(".input-area")?.getBoundingClientRect();
    const dockHeight = shellRef.current?.getBoundingClientRect().height || 52;
    const baseBottom = currentBottom ?? 72;
    const baseTop = vh + vvTop - baseBottom - dockHeight;
    const headerBottom = headerRect && headerRect.height > 0 ? headerRect.bottom : vvTop;
    const titlebarBottom = titlebarRect && titlebarRect.height > 0 ? titlebarRect.bottom : vvTop;
    const minTop = Math.max(headerBottom, titlebarBottom, vvTop) + 8;
    const maxBottom = (composerRect && composerRect.height > 0 ? composerRect.top : vh + vvTop) - 8;
    const maxTop = Math.max(minTop, maxBottom - dockHeight);
    const minDy = Math.min(0, minTop - baseTop);
    const maxDy = Math.max(0, maxTop - baseTop);
    const nextY = Math.max(minDy, Math.min(maxDy, y));
    return { x: Math.round(nextX), y: Math.round(nextY) };
  }, []);

  useEffect(() => {
    const measure = () => {
      const area = document.querySelector(".input-area");
      let nextBottom: number | null = null;
      if (area) {
        const rect = area.getBoundingClientRect();
        if (rect.height > 0) {
          const vh = window.visualViewport?.height || window.innerHeight;
          const vvTop = window.visualViewport?.offsetTop || 0;
          nextBottom = Math.max(68, Math.round(vh + vvTop - rect.top + 8));
          setDockBottom(nextBottom);
        }
      }
      setDragOffset((prev) => {
        if (prev.x === 0 && prev.y === 0) return prev;
        const clamped = clampOffset(prev.x, prev.y, nextBottom ?? dockBottom);
        return clamped.x === prev.x && clamped.y === prev.y ? prev : clamped;
      });
    };
    measure();
    const area = document.querySelector(".input-area");
    const header = document.querySelector(".panel-header, .empty-header");
    const shell = shellRef.current;
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    if (ro) {
      if (area) ro.observe(area);
      if (header) ro.observe(header);
      if (shell) ro.observe(shell);
    }
    window.addEventListener("resize", measure);
    window.visualViewport?.addEventListener("resize", measure);
    window.visualViewport?.addEventListener("scroll", measure);
    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", measure);
      window.visualViewport?.removeEventListener("resize", measure);
      window.visualViewport?.removeEventListener("scroll", measure);
    };
  }, [clampOffset, dockBottom, trayOpen]);
  const dragRef = useRef<{
    id: number;
    startX: number;
    startY: number;
    origX: number;
    origY: number;
  } | null>(null);

  const onGripDown = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (e.button !== 0 && e.pointerType === "mouse") return;
    e.preventDefault();
    e.stopPropagation();
    dragRef.current = {
      id: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      origX: dragOffset.x,
      origY: dragOffset.y,
    };
    try {
      e.currentTarget.setPointerCapture?.(e.pointerId);
    } catch {}
  };

  const onGripMove = (e: React.PointerEvent<HTMLButtonElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.id !== e.pointerId) return;
    e.preventDefault();
    setDragOffset(
      clampOffset(
        drag.origX + (e.clientX - drag.startX),
        drag.origY + (e.clientY - drag.startY),
        dockBottom,
      ),
    );
  };

  const onGripUp = (e: React.PointerEvent<HTMLButtonElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.id !== e.pointerId) return;
    dragRef.current = null;
    try {
      if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {}
  };

  const count = picks.length;
  const note = annotationNote?.trim() ?? "";
  const isRecording = voice?.phase === "recording";
  const isTranscribing = voice?.phase === "transcribing";
  const sendEnabled = canSend && !isTranscribing && (count > 0 || note.length > 0 || isRecording);

  const handleSendClick = () => {
    if (isRecording && voice) {
      voice.finish("send");
      return;
    }
    onSendNow();
  };

  const pageRegions = picks.filter((p) => p.region?.viewportRect);

  return createPortal(
    <>
      {pageRegions.length > 0 && (
        <div className="page-box-layer" aria-hidden="true">
          {pageRegions.map((p) => {
            const vr = p.region!.viewportRect!;
            return (
              <div
                key={p.key}
                className={`page-box-strip intent-${p.intent}${editingPick?.key === p.key ? " is-editing" : ""}`}
                style={{
                  left: `${vr.left}px`,
                  top: `${vr.top}px`,
                  width: `${vr.width}px`,
                  height: `${vr.height}px`,
                }}
              />
            );
          })}
        </div>
      )}

      {boxArmed && onCaptureBox && (
        <BoxCaptureOverlay intent={activeIntent} onCapture={onCaptureBox} />
      )}

      <div
        ref={shellRef}
        className={`pick-shell is-floating${boxArmed ? " is-box-armed" : ""}`}
        role="region"
        aria-label="选择模式操作栏"
        style={{
          ...(dockBottom != null ? { bottom: `${dockBottom}px` } : {}),
          ...(dragOffset.x !== 0 || dragOffset.y !== 0
            ? { transform: `translate3d(${dragOffset.x}px, ${dragOffset.y}px, 0)` }
            : {}),
        }}
      >
        {boxArmed && (
          <div className="pick-box-hint" role="status">
            连续框选模式 · 拖框可选页面任意处，点框选图标返回涂字
          </div>
        )}

        {trayOpen && (count > 0 || note.length > 0 || isRecording || isTranscribing) && (
          <div className="pick-tray" role="region" aria-label="已选内容列表">
            <div className="pick-tray-head">
              <span className="pick-tray-title">已选 {count} 处</span>
              <div className="pick-tray-head-actions">
                {onToggleBox && (
                  <button
                    type="button"
                    className="pick-tray-link"
                    onClick={onToggleBox}
                    title="切换全页框选模式"
                  >
                    {boxArmed ? "切回涂字" : "框选"}
                  </button>
                )}
                {canUndo && (
                  <button
                    type="button"
                    className="pick-tray-link"
                    onClick={onUndo}
                    title="撤销上一步"
                  >
                    撤销
                  </button>
                )}
                {count > 0 && (
                  <button
                    type="button"
                    className="pick-tray-link pick-tray-link-danger"
                    onClick={onClear}
                  >
                    清空
                  </button>
                )}
                <button
                  type="button"
                  className="pick-tray-link"
                  onClick={onToggleTray}
                  aria-label="收起列表"
                >
                  收起
                </button>
              </div>
            </div>
            {count > 0 && (
              <div className="pick-tray-list">
                {picks.map((pick, i) => {
                  const intentMeta = INTENT_META[pick.intent ?? "ask"];
                  return (
                    <div key={pick.key} className="pick-tray-item">
                      <button
                        type="button"
                        className={`pick-intent-pill intent-${pick.intent ?? "ask"}`}
                        title="切换标注意图"
                        onClick={() => {
                          const order: Intent[] = ["ask", "adopt", "fix"];
                          const next =
                            order[(order.indexOf(pick.intent ?? "ask") + 1) % order.length];
                          onRecolor(pick.key, next);
                        }}
                      >
                        <span className="pick-intent-num">{i + 1}</span>
                        <span>{intentMeta.label}</span>
                      </button>
                      {pick.region?.previewUrl && (
                        <img
                          className="pick-tray-thumb"
                          src={pick.region.previewUrl}
                          alt={pick.preview}
                        />
                      )}
                      <button
                        type="button"
                        className="pick-tray-body"
                        onClick={() => onJump(pick)}
                        title="定位到来源"
                      >
                        <span className="pick-tray-preview">{pick.preview}</span>
                        <span className="pick-tray-meta">
                          {pick.author} ·{" "}
                          {pick.region ? pick.region.surface : PICK_KIND_LABEL[pick.kind]}
                          {pick.region && (
                            <span className="pick-tray-capture-tag">
                              {" · "}
                              {pick.region.hasVisual
                                ? pick.region.dump
                                  ? "已附截图 · DOM快照"
                                  : "已附截图"
                                : pick.region.dump
                                  ? "已附DOM快照"
                                  : "已附内容引用"}
                            </span>
                          )}
                        </span>
                      </button>
                      <div className="pick-tray-actions">
                        {pick.kind === "text" && pick.blockPath && (
                          <button
                            type="button"
                            className="pick-tray-text-btn"
                            title="扩展到所在块"
                            onClick={() => onExpandBlock(pick.key)}
                          >
                            整块
                          </button>
                        )}
                        {pick.kind !== "message" && pick.messageId !== "__page__" && (
                          <button
                            type="button"
                            className="pick-tray-text-btn"
                            title="扩展到整条消息"
                            onClick={() => onExpandWhole(pick.key)}
                          >
                            整条
                          </button>
                        )}
                        <button
                          type="button"
                          className="pick-tray-btn"
                          title="上移"
                          aria-label={`上移第 ${i + 1} 项`}
                          disabled={i === 0}
                          onClick={() => onMove(i, -1)}
                        >
                          <Icon name="chevronUp" />
                        </button>
                        <button
                          type="button"
                          className="pick-tray-btn"
                          title="下移"
                          aria-label={`下移第 ${i + 1} 项`}
                          disabled={i === count - 1}
                          onClick={() => onMove(i, 1)}
                        >
                          <Icon name="chevronDown" />
                        </button>
                        <button
                          type="button"
                          className="pick-tray-btn pick-tray-btn-remove"
                          title="移除"
                          aria-label={`移除第 ${i + 1} 项`}
                          onClick={() => onRemove(pick.key)}
                        >
                          <Icon name="close" />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
            {(note || isRecording || isTranscribing) && (
              <div className="pick-tray-voice">
                <span className="pick-tray-voice-tag">语音</span>
                <span className="pick-tray-voice-text">
                  {isRecording
                    ? `录音中 ${formatElapsed(voice?.elapsedSec ?? 0)}…`
                    : isTranscribing
                      ? "转写中…"
                      : note}
                </span>
                {isRecording || isTranscribing ? (
                  <button
                    type="button"
                    className="pick-tray-link pick-tray-link-danger"
                    onClick={() => voice?.cancel()}
                  >
                    取消录音
                  </button>
                ) : (
                  onClearNote && (
                    <button
                      type="button"
                      className="pick-tray-btn pick-tray-btn-remove"
                      aria-label="清除语音说明"
                      onClick={onClearNote}
                    >
                      <Icon name="close" />
                    </button>
                  )
                )}
              </div>
            )}
            <div className="pick-tray-foot">
              <span className="pick-tray-recipient">
                {targetName ? `发给 ${targetName}` : "标注草稿"}
              </span>
              <button
                type="button"
                className="pick-btn-attach"
                disabled={count === 0 && !note}
                onClick={onAttach}
              >
                加到草稿
              </button>
            </div>
          </div>
        )}

        <div
          className={`pick-bar${editingPick ? " is-editing" : ""}${liveExcerpt ? " is-painting" : ""}${boxArmed ? " is-box-armed" : ""}`}
        >
          <button
            type="button"
            className="pick-dock-grip"
            aria-label="拖动移动浮窗"
            title="拖动移动位置"
            onPointerDown={onGripDown}
            onPointerMove={onGripMove}
            onPointerUp={onGripUp}
            onPointerCancel={onGripUp}
          >
            <span className="pick-grip-dots" aria-hidden="true" />
          </button>

          {liveExcerpt ? (
            <>
              <button
                type="button"
                className="pick-dock-icon"
                aria-label="退出"
                title="退出标注"
                onClick={onExit}
              >
                <Icon name="close" />
              </button>
              <div className="pick-live-preview" aria-live="polite">
                <span className="pick-live-text">{liveExcerpt}</span>
                <span className={`pick-live-caret intent-${activeIntent}`} aria-hidden="true" />
              </div>
              <span className={`pick-live-badge intent-${activeIntent}`}>
                {INTENT_META[activeIntent].label}
              </span>
              <button
                type="button"
                className="pick-btn-send"
                disabled={!sendEnabled}
                aria-label={targetBusy ? "排队发送" : "直接发送"}
                onClick={handleSendClick}
              >
                <Icon name={targetBusy ? "queue" : "send"} />
              </button>
            </>
          ) : editingPick ? (
            adjustEdge ? (
              <>
                <button
                  type="button"
                  className="pick-dock-icon"
                  aria-label="返回"
                  onClick={() => onSetAdjustEdge(null)}
                >
                  <Icon name="chevronLeft" />
                </button>
                <div className="pick-pens">
                  <button
                    type="button"
                    className={`pick-adjust-btn${adjustEdge === "start" ? " is-active" : ""}`}
                    aria-pressed={adjustEdge === "start"}
                    onClick={() => onSetAdjustEdge("start")}
                  >
                    设为起点
                  </button>
                  <button
                    type="button"
                    className={`pick-adjust-btn${adjustEdge === "end" ? " is-active" : ""}`}
                    aria-pressed={adjustEdge === "end"}
                    onClick={() => onSetAdjustEdge("end")}
                  >
                    设为终点
                  </button>
                </div>
                <button
                  type="button"
                  className="pick-dock-done"
                  aria-label="完成调整"
                  onClick={() => onSetAdjustEdge(null)}
                >
                  <Icon name="check" />
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  className="pick-dock-icon"
                  aria-label="返回涂色"
                  title="返回涂色"
                  onClick={onCancelEdit}
                >
                  <Icon name="chevronLeft" />
                </button>
                <div className="pick-pens">
                  {PEN_INTENTS.map((intent) => (
                    <button
                      key={intent}
                      type="button"
                      className={`pick-pen-btn intent-${intent}${editingPick.intent === intent ? " is-active" : ""}`}
                      aria-pressed={editingPick.intent === intent}
                      onClick={() => onRecolor(editingPick.key, intent)}
                    >
                      <span>{INTENT_META[intent].label}</span>
                      <span className="pick-pen-nib" aria-hidden="true" />
                    </button>
                  ))}
                </div>
                {editingPick.anchor && (
                  <button
                    type="button"
                    className="pick-dock-text"
                    onClick={() => onSetAdjustEdge("end")}
                  >
                    调整
                  </button>
                )}
                <button
                  type="button"
                  className="pick-dock-icon pick-dock-danger"
                  aria-label="删除标注"
                  title="删除标注"
                  onClick={() => onRemove(editingPick.key)}
                >
                  <Icon name="trash" />
                </button>
                <button
                  type="button"
                  className="pick-dock-done"
                  aria-label="完成编辑"
                  title="完成编辑"
                  onClick={onCancelEdit}
                >
                  <Icon name="check" />
                </button>
              </>
            )
          ) : (
            <>
              <button
                type="button"
                className="pick-dock-icon"
                aria-label={boxArmed ? "退出框选" : "退出"}
                title={boxArmed ? "退出框选 (Esc)" : "退出标注 (Esc)"}
                onClick={boxArmed && onToggleBox ? onToggleBox : onExit}
              >
                <Icon name="close" />
              </button>
              <div className="pick-pens" role="group" aria-label="选择荧光笔">
                {PEN_INTENTS.map((intent) => (
                  <button
                    key={intent}
                    type="button"
                    className={`pick-pen-btn intent-${intent}${activeIntent === intent ? " is-active" : ""}`}
                    aria-pressed={activeIntent === intent}
                    onClick={() => onSelectIntent(intent)}
                  >
                    <span>{INTENT_META[intent].label}</span>
                    <span className="pick-pen-nib" aria-hidden="true" />
                  </button>
                ))}
              </div>
              {onToggleBox && (
                <button
                  type="button"
                  className={`pick-dock-icon pick-dock-box${boxArmed ? " is-active" : ""}`}
                  aria-pressed={boxArmed}
                  aria-label="框选页面区域"
                  title="连续框选页面任意区域 (B)"
                  onClick={onToggleBox}
                >
                  <Icon name="box" />
                </button>
              )}
              <button
                type="button"
                className={`pick-count-btn${count > 0 || note.length > 0 ? " has-picks" : ""}`}
                aria-expanded={count > 0 || note.length > 0 ? trayOpen : false}
                aria-label={`已选 ${count} 处`}
                disabled={count === 0 && !note && !isRecording && !isTranscribing}
                onClick={onToggleTray}
              >
                <span className="pick-count-num">{count}</span>
                <Icon name={trayOpen ? "chevronDown" : "chevronUp"} className="pick-count-caret" />
              </button>
              {(voiceEnabled || isRecording || isTranscribing) && voice && (
                <button
                  type="button"
                  className={`pick-dock-mic${isRecording ? " is-recording" : ""}${isTranscribing ? " is-transcribing" : ""}${note ? " has-note" : ""}`}
                  onClick={() => {
                    if (isRecording) voice.finish("draft");
                    else if (isTranscribing) voice.cancel();
                    else voice.start();
                  }}
                  disabled={!canSend && !isRecording && !isTranscribing}
                  aria-label={
                    isRecording ? "停止录音并保留转写" : isTranscribing ? "取消转写" : "边涂边说"
                  }
                  title={
                    isRecording
                      ? "点击结束录音并查看转写，或直接点发送"
                      : isTranscribing
                        ? "正在转写语音，点击取消"
                        : "边涂边说"
                  }
                >
                  {isRecording ? (
                    <>
                      <span className="voice-dot" aria-hidden="true" />
                      <span className="pick-mic-timer">{formatElapsed(voice.elapsedSec)}</span>
                    </>
                  ) : isTranscribing ? (
                    <span className="voice-spinner" aria-hidden="true" />
                  ) : (
                    <Icon name="mic" />
                  )}
                </button>
              )}
              <button
                type="button"
                className="pick-btn-send"
                disabled={!sendEnabled}
                aria-label={targetBusy ? "排队发送" : "直接发送"}
                title={targetBusy ? "排队发送" : "直接发送"}
                onClick={handleSendClick}
              >
                <Icon name={targetBusy ? "queue" : "send"} />
              </button>
            </>
          )}
        </div>
      </div>
    </>,
    document.body,
  );
}

export function AttachedPicksBar({
  picks,
  onRemove,
  onClear,
  onPickMore,
}: {
  picks: PickItem[];
  onRemove: (key: string) => void;
  onClear: () => void;
  onPickMore: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  if (picks.length === 0) return null;

  return (
    <div className="attached-picks-bar" role="region" aria-label="已挂到草稿的选择项">
      <div className="attached-picks-row">
        <button
          type="button"
          className="attached-picks-summary"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
        >
          <span className="attached-picks-nibs" aria-hidden="true">
            {picks.slice(0, 6).map((p) => (
              <span key={p.key} className={`attached-nib intent-${p.intent ?? "ask"}`} />
            ))}
          </span>
          <span className="attached-picks-title">{picks.length} 处标注</span>
          <Icon name={expanded ? "chevronDown" : "chevron"} className="attached-picks-chevron" />
        </button>
        <div className="attached-picks-head-actions">
          <button type="button" className="attached-picks-action" onClick={onPickMore}>
            继续标注
          </button>
          <button type="button" className="attached-picks-action" onClick={onClear}>
            清空
          </button>
        </div>
      </div>
      {expanded && (
        <div className="attached-picks-list">
          {picks.map((pick, i) => (
            <div key={pick.key} className="attached-pick-chip">
              <span className={`attached-chip-dot intent-${pick.intent ?? "ask"}`} />
              <span className="attached-pick-text" title={`${pick.author}: ${pick.preview}`}>
                {pick.preview}
              </span>
              <button
                type="button"
                className="attached-pick-remove"
                title="移除"
                aria-label={`移除第 ${i + 1} 项`}
                onClick={() => onRemove(pick.key)}
              >
                <Icon name="close" />
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
