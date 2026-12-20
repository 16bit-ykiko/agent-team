import { useLayoutEffect, useRef } from "react";
import type { Server, Workspace } from "../state/useServer";
import { agentQueues } from "../workspace/agents";
import { Icon } from "../panels/Icon";
import { extractImageFiles } from "../chat/clipboard";
import { AgentAvatar } from "../workspace/avatar";
import { shortModel } from "../format";
import { originLabel } from "../chat/messages";
import { recipientFor } from "../chat/multiSelect";
import { SelectionBar, AttachedPicksBar } from "../chat/SelectionBar";
import { isTextInput } from "../viewport/viewportHeal";
import { PHONE } from "../viewport/useAppViewport";
import { useDraft, type ComposerState, type WorkspaceDraft } from "./useComposer";
import type { MessagePicks } from "./useMessagePicks";
import { useSuggestions } from "./useSuggestions";
import { VoiceBar, VoiceErrorBanner } from "../workspace/VoiceRecorder";
import {
  type VoiceRecorderController,
  appendTranscriptToDraft,
  useVoiceRecorder,
  type VoiceFinishMode,
} from "../workspace/useVoiceRecorder";
import { backendOfModel } from "../workspace/ModelPicker";

interface ComposerProps {
  activeWs: Workspace | undefined;
  server: Server;
  composer: ComposerState;
  picks: MessagePicks;
  textareaRef: React.RefObject<HTMLTextAreaElement | null>;
  setNotice: (message: string) => void;
}

export function Composer(props: ComposerProps) {
  const { activeWs, composer, textareaRef, setNotice, picks } = props;
  const draft = useDraft(composer, textareaRef);
  const { setText, getText, send } = composer;
  const picksRef = useRef(picks);
  picksRef.current = picks;
  const activeWsIdRef = useRef(activeWs?.id ?? null);
  activeWsIdRef.current = activeWs?.id ?? null;

  const dismissKeyboard = () => {
    textareaRef.current?.blur();
    if (document.activeElement instanceof HTMLElement && isTextInput(document.activeElement)) {
      document.activeElement.blur();
    }
  };

  const handleVoiceTranscript = (
    transcript: string,
    wsId: string | null,
    mode: VoiceFinishMode,
  ) => {
    if (!wsId) return;
    if (wsId === activeWsIdRef.current && picksRef.current.pickMode) {
      if (mode === "send") {
        void picksRef.current.handleSendPicksNow(transcript).then((sent) => {
          if (!sent && activeWsIdRef.current === wsId) {
            picksRef.current.appendAnnotationNote(transcript);
          }
        });
      } else {
        picksRef.current.appendAnnotationNote(transcript);
      }
      return;
    }
    setText(appendTranscriptToDraft(getText(wsId), transcript), wsId);
    if (mode === "send" && wsId === activeWsIdRef.current) void send();
  };

  const voice = useVoiceRecorder({
    workspaces: props.server.workspaces,
    workspaceId: activeWs?.id ?? null,
    disabled: !activeWs?.agents.length || draft.uploading,
    onBeforeStart: dismissKeyboard,
    onTranscript: handleVoiceTranscript,
    onNotice: setNotice,
  });

  const { pendingWork } = props.server;
  const { drafts, composingRef } = composer;
  const hasAnnotation = picks.hasPendingAnnotation;
  useLayoutEffect(() => {
    pendingWork.current = () => {
      if (voice.isBusy() || drafts.isSending() || composingRef.current) return "busy";
      if (
        voice.canRetry ||
        hasAnnotation ||
        drafts.hasPendingWork() ||
        document.querySelector(".dialog input, .dialog textarea, .bp-name-input")
      )
        return "draft";
      return null;
    };
    return () => {
      pendingWork.current = () => null;
    };
  }, [pendingWork, voice, drafts, composingRef, hasAnnotation]);

  return activeWs ? (
    <ComposerInput {...props} activeWs={activeWs} draft={draft} voice={voice} />
  ) : null;
}

function ComposerInput({
  activeWs,
  server,
  composer,
  picks,
  textareaRef,
  draft: { text, uploading },
  voice,
}: ComposerProps & { activeWs: Workspace; draft: WorkspaceDraft; voice: VoiceRecorderController }) {
  const { models, commands, voiceEnabled, interrupt } = server;
  const {
    handleQuote,
    send,
    addImages,
    pendingImages,
    removePendingImage,
    attachedPicks,
    setPicks,
    quotedMsg,
  } = composer;
  const {
    pickMode,
    activeIntent,
    setActiveIntent,
    boxArmed,
    toggleBoxArmed,
    handleCaptureBox,
    draftPicks,
    editingPick,
    setEditingKey,
    adjustEdge,
    setAdjustEdge,
    liveExcerpt,
    canUndo,
    handleUndo,
    pickTrayOpen,
    setPickTrayOpen,
    annotationNote,
    setAnnotationNote,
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
  } = picks;
  const {
    mentionAgents,
    filteredCmds,
    selected,
    apply,
    handleKeyDown,
    handleTextareaChange,
    handleSelect,
    composingRef,
    compositionEndTsRef,
  } = useSuggestions(activeWs, commands, composer, text, pickMode);
  const hasInput = !!text.trim();
  const hasAgents = activeWs.agents.length > 0;
  const { agent: targetAgent } = recipientFor(activeWs.agents, pickMode ? annotationNote : text);
  const targetBusy = !!targetAgent && agentQueues(targetAgent);
  const othersRunning = activeWs?.agents.some((a) => a.busy && a.id !== targetAgent?.id) ?? false;
  const fileInputRef = useRef<HTMLInputElement>(null);

  const handleFileSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    addImages(Array.from(e.target.files ?? []));
    e.target.value = "";
  };
  useLayoutEffect(() => {
    if (voice.phase !== "idle") return;
    const el = textareaRef.current;
    if (!el || !el.value) return;
    el.style.height = "36px";
    el.style.height = Math.min(el.scrollHeight, 120) + "px";
  }, [voice.phase, hasInput, textareaRef]);

  return (
    <div className={pickMode && !boxArmed ? "input-area is-pick-mode" : "input-area"}>
      {!pickMode &&
        quotedMsg &&
        (() => {
          const qa = activeWs.agents.find((a) => a.id === quotedMsg.agentId);
          return (
            <div className="quote-bar">
              <div className="quote-bar-content">
                <span className="quote-bar-agent">
                  {qa ? <AgentAvatar agent={qa} size={16} /> : quotedMsg.from ? "◆" : "👤"}{" "}
                  {qa?.name ?? (quotedMsg.from ? originLabel(quotedMsg.from) : "User")}
                </span>
                <span className="quote-bar-preview">
                  {quotedMsg.content.slice(0, 100)}
                  {quotedMsg.content.length > 100 ? "..." : ""}
                </span>
              </div>
              <button
                type="button"
                className="quote-bar-close"
                aria-label="Remove quote"
                onClick={() => handleQuote(null)}
              >
                <Icon name="close" />
              </button>
            </div>
          );
        })()}
      {filteredCmds.length > 0 && (
        <div className="command-popup">
          {filteredCmds.map((cmd, i) => (
            <div
              key={cmd.name}
              className={`command-item ${i === selected ? "active" : ""}`}
              onMouseDown={(e) => {
                e.preventDefault();
                apply(cmd.name);
              }}
            >
              <span className="command-name">/{cmd.name}</span>
              {cmd.argumentHint && <span className="command-hint">{cmd.argumentHint}</span>}
              <span className="command-desc">{cmd.description}</span>
            </div>
          ))}
        </div>
      )}
      {mentionAgents.length > 0 && (
        <div className="mention-popup">
          {mentionAgents.map((a, i) => (
            <div
              key={a.id}
              className={`mention-item ${i === selected ? "active" : ""}`}
              onMouseDown={(e) => {
                e.preventDefault();
                apply(a.name);
              }}
            >
              <AgentAvatar agent={a} size={20} />
              <span className="mention-name">{a.name}</span>
              <span
                className={`mention-model mb-${backendOfModel(a.model, models)}`}
                title={a.model}
              >
                {shortModel(a.model)}
              </span>
            </div>
          ))}
        </div>
      )}
      {!pickMode && pendingImages.length > 0 && (
        <div className="image-preview-strip">
          {pendingImages.map((img) => (
            <div key={img.id} className="image-preview-item">
              <img src={img.preview} alt={img.file.name} />
              <button
                type="button"
                className="image-preview-remove"
                aria-label={`Remove ${img.file.name}`}
                onClick={() => removePendingImage(img.id)}
              >
                &times;
              </button>
            </div>
          ))}
        </div>
      )}
      {!pickMode && attachedPicks.length > 0 && (
        <AttachedPicksBar
          picks={attachedPicks}
          onRemove={(key) => setPicks(attachedPicks.filter((p) => p.key !== key))}
          onClear={() => setPicks([])}
          onPickMore={enterPickMode}
        />
      )}
      <VoiceErrorBanner voice={voice} />
      {!pickMode && (
        <VoiceBar voice={voice} targetBusy={targetBusy} onEnterPickMode={enterPickMode} />
      )}
      {pickMode && (
        <SelectionBar
          picks={draftPicks}
          activeIntent={activeIntent}
          onSelectIntent={setActiveIntent}
          boxArmed={boxArmed}
          onToggleBox={toggleBoxArmed}
          onCaptureBox={(box) => {
            void handleCaptureBox(box);
          }}
          editingPick={editingPick}
          onCancelEdit={() => {
            setEditingKey(null);
            setAdjustEdge(null);
          }}
          adjustEdge={adjustEdge}
          onSetAdjustEdge={setAdjustEdge}
          liveExcerpt={liveExcerpt}
          canUndo={canUndo}
          onUndo={handleUndo}
          trayOpen={pickTrayOpen}
          onToggleTray={() => setPickTrayOpen((v) => !v)}
          onRecolor={handleRecolorPick}
          onRemove={handleRemoveDraftPick}
          onMove={handleMoveDraftPick}
          onExpandBlock={handleExpandPickToBlock}
          onExpandWhole={handleExpandPickToWhole}
          onJump={handleJumpToPick}
          onClear={handleClearDraftPicks}
          onExit={exitPickMode}
          onAttach={handleAttachPicks}
          onSendNow={() => {
            void handleSendPicksNow();
          }}
          canSend={hasAgents && !uploading}
          targetBusy={targetBusy}
          targetName={targetAgent?.name}
          voice={voice}
          voiceEnabled={voiceEnabled}
          annotationNote={annotationNote}
          onClearNote={() => setAnnotationNote("")}
        />
      )}
      <div
        className={`input-row${pickMode && !boxArmed ? " input-row-hidden" : ""}${voice.phase !== "idle" ? " voice-hidden" : ""}`}
      >
        <input
          ref={fileInputRef}
          type="file"
          accept="image/*"
          multiple
          hidden
          onChange={handleFileSelect}
        />
        <button
          type="button"
          className="composer-icon-btn btn-attach"
          onClick={() => fileInputRef.current?.click()}
          disabled={!hasAgents}
          title="Attach image"
          aria-label="Attach image"
        >
          <Icon name="plus" />
        </button>
        <button
          type="button"
          className={`composer-icon-btn btn-attach btn-pick-toggle${attachedPicks.length > 0 ? " has-picks" : ""}`}
          onClick={enterPickMode}
          title="荧光笔标注 — 涂色提问、采纳或修改 (不弹出键盘)"
          aria-label="选择模式"
        >
          <Icon name="pen" />
          {attachedPicks.length > 0 && (
            <span className="pick-toggle-badge">{attachedPicks.length}</span>
          )}
        </button>
        <textarea
          ref={textareaRef}
          value={text}
          className="chat-input"
          name="chat-message"
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="off"
          spellCheck={false}
          onChange={handleTextareaChange}
          onSelect={handleSelect}
          onKeyDown={handleKeyDown}
          onCompositionStart={() => {
            composingRef.current = true;
          }}
          onCompositionEnd={(e) => {
            composingRef.current = false;
            compositionEndTsRef.current = e.timeStamp;
          }}
          onPaste={(e) => {
            const imgs = extractImageFiles(e.clipboardData);
            if (imgs.length === 0) return;
            e.preventDefault();
            addImages(imgs);
          }}
          disabled={!hasAgents}
          placeholder={
            window.matchMedia?.(PHONE).matches
              ? activeWs.agents.length > 1
                ? "Message, or @ an agent"
                : "Message, or / for commands"
              : activeWs.agents.length > 1
                ? "Type / for commands, @ to mention an agent..."
                : "Type / for commands, or send a message..."
          }
          rows={1}
        />
        {voiceEnabled && (
          <button
            type="button"
            className="composer-icon-btn btn-voice"
            onClick={voice.start}
            disabled={!hasAgents || uploading}
            title="Voice input (scroll chat freely while speaking)"
            aria-label="Voice input"
          >
            <Icon name="mic" />
          </button>
        )}
        {othersRunning && (
          <button
            type="button"
            className="btn-abort btn-abort-others"
            title="Stop what every agent is doing now; background tasks keep going"
            aria-label="Stop all agents"
            onClick={() => interrupt(activeWs.id)}
          >
            <span className="btn-text">Stop all</span>
            <span className="btn-icon" aria-hidden="true">
              <Icon name="stopAll" />
            </span>
          </button>
        )}
        {targetBusy && (
          <button
            type="button"
            className="btn-abort"
            title={`Stop ${targetAgent.name}'s turn; background tasks keep going`}
            aria-label={`Stop ${targetAgent.name}`}
            onClick={() => interrupt(activeWs.id, targetAgent.id)}
          >
            <Icon name="stop" />
          </button>
        )}
        <button
          type="button"
          className="btn-primary-slot"
          onClick={() => {
            void send();
          }}
          disabled={
            (!hasInput && pendingImages.length === 0 && attachedPicks.length === 0) ||
            !hasAgents ||
            uploading
          }
          title={
            targetBusy
              ? `${targetAgent.name} is busy — message will run next`
              : targetAgent && activeWs.agents.length > 1
                ? `Send to ${targetAgent.name}`
                : "Send"
          }
          aria-label={uploading ? "Uploading" : targetBusy ? "Queue" : "Send"}
        >
          <span className="btn-text">
            {uploading ? "Uploading..." : targetBusy ? "Queue" : "Send"}
          </span>
          <span className="btn-icon" aria-hidden="true">
            <Icon name={targetBusy ? "queue" : "send"} />
          </span>
        </button>
      </div>
    </div>
  );
}
