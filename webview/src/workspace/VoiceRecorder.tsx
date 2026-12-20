import { Icon } from "../panels/Icon";
import type { VoiceRecorderController } from "./useVoiceRecorder";

const METER_BARS = [0.45, 0.75, 1, 0.8, 0.5];

export function formatElapsed(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${mins}:${secs.toString().padStart(2, "0")}`;
}

export function VoiceBar({
  voice,
  targetBusy,
  onEnterPickMode,
}: {
  voice: VoiceRecorderController;
  targetBusy?: boolean;
  onEnterPickMode?: () => void;
}) {
  if (voice.phase === "idle") return null;

  if (voice.phase === "transcribing") {
    return (
      <div className="voice-bar voice-bar-transcribing" role="status" aria-live="polite">
        <span className="voice-spinner" aria-hidden="true" />
        <span className="voice-status">
          {voice.finishMode === "send" ? "Transcribing & sending…" : "Transcribing…"}
        </span>
        <span className="voice-spacer" />
        <button
          type="button"
          className="voice-btn voice-btn-cancel"
          onClick={voice.cancel}
          title="Cancel transcription"
        >
          Cancel
        </button>
      </div>
    );
  }

  return (
    <div className="voice-bar voice-bar-recording" role="region" aria-label="Voice recording">
      <button
        type="button"
        className="voice-btn voice-btn-cancel"
        onClick={voice.cancel}
        title="Cancel recording"
        aria-label="Cancel recording"
      >
        <Icon name="close" />
        <span className="voice-btn-label">Cancel</span>
      </button>
      <div className="voice-live">
        <span className="voice-dot" aria-hidden="true" />
        <span className="voice-timer">{formatElapsed(voice.elapsedSec)}</span>
        <span className="voice-meter" aria-hidden="true">
          {METER_BARS.map((weight, i) => {
            const h = Math.max(0.18, Math.min(1, 0.18 + voice.level * weight));
            return (
              <span
                key={i}
                className="voice-meter-bar"
                style={{ transform: `scaleY(${h.toFixed(2)})` }}
              />
            );
          })}
        </span>
      </div>
      <div className="voice-actions">
        {onEnterPickMode && (
          <button
            type="button"
            className="voice-btn voice-btn-pen"
            onClick={onEnterPickMode}
            title="边说边涂色标注"
            aria-label="进入标注"
          >
            <Icon name="pen" />
          </button>
        )}
        <button
          type="button"
          className="voice-btn voice-btn-done"
          onClick={() => voice.finish("draft")}
          title="Transcribe into draft without opening keyboard"
          aria-label="Done"
        >
          <Icon name="check" />
          <span className="voice-btn-label">Done</span>
        </button>
        <button
          type="button"
          className="voice-btn voice-btn-send"
          onClick={() => voice.finish("send")}
          title={targetBusy ? "Transcribe and queue message" : "Transcribe and send immediately"}
          aria-label={targetBusy ? "Queue" : "Send"}
        >
          <Icon name="up" />
          <span className="voice-btn-label">{targetBusy ? "Queue" : "Send"}</span>
        </button>
      </div>
    </div>
  );
}

export function VoiceErrorBanner({ voice }: { voice: VoiceRecorderController }) {
  if (!voice.error) return null;
  return (
    <div className="voice-error-bar" role="alert">
      <span className="voice-error-text">{voice.error}</span>
      {voice.canRetry && (
        <button type="button" className="voice-error-retry" onClick={voice.retry}>
          Retry
        </button>
      )}
      <button
        type="button"
        className="voice-error-close"
        onClick={voice.dismissError}
        aria-label="Dismiss voice error"
      >
        ✕
      </button>
    </div>
  );
}
