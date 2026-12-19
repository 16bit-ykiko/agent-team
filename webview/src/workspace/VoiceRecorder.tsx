import { useState, useRef, useCallback, useEffect } from "react";
import { Icon } from "../panels/Icon";

export type VoicePhase = "idle" | "recording" | "transcribing";
export type VoiceFinishMode = "draft" | "send";

const PREFERRED_MIME_TYPES = [
  "audio/webm;codecs=opus",
  "audio/webm",
  "audio/mp4",
  "audio/ogg;codecs=opus",
];

// Speech-grade mono bitrate (~4 KB/s ≈ 240 KB/min): keeps mobile uploads small
// and fast without sacrificing speech-to-text accuracy.
export const VOICE_AUDIO_BITS_PER_SECOND = 32_000;

const VOICE_AUDIO_CONSTRAINTS: MediaTrackConstraints = {
  channelCount: { ideal: 1 },
  echoCancellation: true,
  noiseSuppression: true,
  autoGainControl: true,
};

const METER_BARS = [0.45, 0.75, 1, 0.8, 0.5];

function createMediaRecorder(stream: MediaStream, preferred?: string): MediaRecorder {
  const attempts: MediaRecorderOptions[] = preferred
    ? [
        { mimeType: preferred, audioBitsPerSecond: VOICE_AUDIO_BITS_PER_SECOND },
        { mimeType: preferred },
        { audioBitsPerSecond: VOICE_AUDIO_BITS_PER_SECOND },
      ]
    : [{ audioBitsPerSecond: VOICE_AUDIO_BITS_PER_SECOND }];
  for (const opts of attempts) {
    try {
      return new MediaRecorder(stream, opts);
    } catch {}
  }
  return new MediaRecorder(stream);
}

async function openVoiceStream(): Promise<MediaStream> {
  try {
    return await navigator.mediaDevices.getUserMedia({ audio: VOICE_AUDIO_CONSTRAINTS });
  } catch (err) {
    const name = err instanceof Error ? err.name : "";
    if (name === "OverconstrainedError" || name === "TypeError") {
      return await navigator.mediaDevices.getUserMedia({ audio: true });
    }
    throw err;
  }
}

export function pickAudioMimeType(isTypeSupported?: (mime: string) => boolean): string | undefined {
  const check =
    isTypeSupported ??
    (typeof MediaRecorder !== "undefined" && typeof MediaRecorder.isTypeSupported === "function"
      ? (m: string) => MediaRecorder.isTypeSupported(m)
      : undefined);
  if (!check) return undefined;
  for (const mime of PREFERRED_MIME_TYPES) {
    try {
      if (check(mime)) return mime;
    } catch {}
  }
  return undefined;
}

export function formatElapsed(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${mins}:${secs.toString().padStart(2, "0")}`;
}

export function appendTranscriptToDraft(existing: string, transcript: string): string {
  const clean = transcript.trim();
  if (!clean) return existing;
  if (!existing.trim()) return clean;
  if (/[\s\n]$/.test(existing) || /[。！？；：、，]$/.test(existing)) {
    return `${existing}${clean}`;
  }
  return `${existing} ${clean}`;
}

export function voiceSupportError(): string | null {
  if (typeof window === "undefined") return "Voice input is unavailable.";
  if (window.isSecureContext === false) {
    return "Voice input requires an HTTPS connection.";
  }
  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
    return "Voice recording is not supported in this browser.";
  }
  return null;
}

function describeMicError(err: unknown): string {
  const name = err instanceof Error ? err.name : "";
  if (name === "NotAllowedError" || name === "PermissionDeniedError") {
    return "Microphone permission was denied.";
  }
  if (name === "NotFoundError" || name === "DevicesNotFoundError") {
    return "No microphone was found.";
  }
  if (name === "NotReadableError") {
    return "Microphone is busy in another app.";
  }
  return err instanceof Error && err.message
    ? `Could not access microphone: ${err.message}`
    : "Could not access microphone.";
}

interface FailedClip {
  blob: Blob;
  workspaceId: string | null;
  mode: VoiceFinishMode;
}

interface UseVoiceRecorderOptions {
  workspaceId: string | null;
  disabled?: boolean;
  onBeforeStart?: () => void;
  onTranscript: (text: string, workspaceId: string | null, mode: VoiceFinishMode) => void;
  onNotice?: (message: string) => void;
}

export interface VoiceRecorderController {
  phase: VoicePhase;
  finishMode: VoiceFinishMode;
  elapsedSec: number;
  level: number;
  error: string | null;
  canRetry: boolean;
  start: () => void;
  cancel: () => void;
  finish: (mode: VoiceFinishMode) => void;
  retry: () => void;
  dismissError: () => void;
}

interface AudioContextConstructor {
  new (): AudioContext;
}

function getAudioContextCtor(): AudioContextConstructor | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as {
    AudioContext?: AudioContextConstructor;
    webkitAudioContext?: AudioContextConstructor;
  };
  return w.AudioContext ?? w.webkitAudioContext ?? null;
}

export function useVoiceRecorder({
  workspaceId,
  disabled = false,
  onBeforeStart,
  onTranscript,
  onNotice,
}: UseVoiceRecorderOptions): VoiceRecorderController {
  const [phase, setPhase] = useState<VoicePhase>("idle");
  const [finishMode, setFinishMode] = useState<VoiceFinishMode>("draft");
  const [elapsedSec, setElapsedSec] = useState(0);
  const [level, setLevel] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [failedClip, setFailedClip] = useState<FailedClip | null>(null);

  const runIdRef = useRef(0);
  const streamRef = useRef<MediaStream | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const mimeRef = useRef<string>("audio/webm");
  const recordWsIdRef = useRef<string | null>(null);
  const pendingModeRef = useRef<VoiceFinishMode>("draft");
  const canceledRef = useRef(false);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const meterTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const onTranscriptRef = useRef(onTranscript);
  onTranscriptRef.current = onTranscript;
  const onNoticeRef = useRef(onNotice);
  onNoticeRef.current = onNotice;
  const onBeforeStartRef = useRef(onBeforeStart);
  onBeforeStartRef.current = onBeforeStart;

  const stopMeter = useCallback(() => {
    if (meterTimerRef.current) {
      clearInterval(meterTimerRef.current);
      meterTimerRef.current = null;
    }
    const ctx = audioCtxRef.current;
    audioCtxRef.current = null;
    if (ctx) {
      void ctx.close().catch(() => {});
    }
    setLevel(0);
  }, []);

  const stopTracks = useCallback(() => {
    const stream = streamRef.current;
    streamRef.current = null;
    if (stream) {
      for (const track of stream.getTracks()) {
        try {
          track.stop();
        } catch {}
      }
    }
  }, []);

  const stopTimer = useCallback(() => {
    if (timerRef.current) {
      clearInterval(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const stopCaptureResources = useCallback(() => {
    stopTimer();
    stopMeter();
    stopTracks();
  }, [stopTimer, stopMeter, stopTracks]);

  const transcribeClip = useCallback(async (clip: FailedClip, runId: number) => {
    setPhase("transcribing");
    setFinishMode(clip.mode);
    setError(null);
    setFailedClip(null);

    const controller = new AbortController();
    abortRef.current = controller;
    try {
      const qs = clip.workspaceId ? `?ws=${encodeURIComponent(clip.workspaceId)}` : "";
      const res = await fetch(`api/transcribe${qs}`, {
        method: "POST",
        headers: { "Content-Type": clip.blob.type || "audio/webm" },
        credentials: "include",
        body: clip.blob,
        signal: controller.signal,
      });
      let body: { text?: unknown; error?: unknown } | null = null;
      try {
        body = (await res.json()) as { text?: unknown; error?: unknown };
      } catch {
        body = null;
      }
      if (runIdRef.current !== runId) return;
      if (!res.ok) {
        const msg =
          typeof body?.error === "string" && body.error
            ? body.error
            : res.status === 413
              ? "Recording is too large to upload."
              : `Transcription failed (${res.status})`;
        setFailedClip(clip);
        setError(msg);
        setPhase("idle");
        return;
      }
      const text = typeof body?.text === "string" ? body.text.trim() : "";
      setPhase("idle");
      if (!text) {
        onNoticeRef.current?.("No speech detected.");
        return;
      }
      onTranscriptRef.current(text, clip.workspaceId, clip.mode);
    } catch (e) {
      if (runIdRef.current !== runId) return;
      if (e instanceof Error && e.name === "AbortError") {
        setPhase("idle");
        return;
      }
      setFailedClip(clip);
      setError(
        e instanceof Error && e.message
          ? `Transcription failed: ${e.message}`
          : "Transcription failed.",
      );
      setPhase("idle");
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
    }
  }, []);

  const cancel = useCallback(() => {
    runIdRef.current += 1;
    canceledRef.current = true;
    abortRef.current?.abort();
    abortRef.current = null;

    const recorder = recorderRef.current;
    recorderRef.current = null;
    if (recorder && recorder.state !== "inactive") {
      try {
        recorder.stop();
      } catch {}
    }
    chunksRef.current = [];
    stopCaptureResources();
    setElapsedSec(0);
    setPhase("idle");
  }, [stopCaptureResources]);

  const finish = useCallback(
    (mode: VoiceFinishMode) => {
      const recorder = recorderRef.current;
      if (!recorder) return;
      pendingModeRef.current = mode;
      setFinishMode(mode);
      stopTimer();
      stopMeter();
      if (recorder.state !== "inactive") {
        try {
          recorder.stop();
          return;
        } catch {}
      }
      const myRun = runIdRef.current;
      const blob = new Blob(chunksRef.current, { type: mimeRef.current });
      chunksRef.current = [];
      recorderRef.current = null;
      stopTracks();
      if (blob.size === 0) {
        setPhase("idle");
        onNoticeRef.current?.("No audio recorded.");
        return;
      }
      void transcribeClip({ blob, workspaceId: recordWsIdRef.current, mode }, myRun);
    },
    [stopTimer, stopMeter, stopTracks, transcribeClip],
  );

  const start = useCallback(() => {
    if (disabled || phase !== "idle") return;
    onBeforeStartRef.current?.();
    const unsupported = voiceSupportError();
    if (unsupported) {
      onNoticeRef.current?.(unsupported);
      return;
    }

    const myRun = ++runIdRef.current;
    canceledRef.current = false;
    setError(null);
    setFailedClip(null);
    setElapsedSec(0);
    setFinishMode("draft");
    recordWsIdRef.current = workspaceId;

    void openVoiceStream()
      .then((stream) => {
        if (runIdRef.current !== myRun) {
          for (const track of stream.getTracks()) {
            try {
              track.stop();
            } catch {}
          }
          return;
        }
        streamRef.current = stream;
        const preferred = pickAudioMimeType();
        const recorder = createMediaRecorder(stream, preferred);
        recorderRef.current = recorder;
        chunksRef.current = [];
        mimeRef.current = recorder.mimeType || preferred || "audio/webm";

        recorder.ondataavailable = (ev: BlobEvent) => {
          if (ev.data && ev.data.size > 0) chunksRef.current.push(ev.data);
        };
        recorder.onerror = () => {
          if (runIdRef.current !== myRun || canceledRef.current) return;
          recorderRef.current = null;
          chunksRef.current = [];
          stopCaptureResources();
          setPhase("idle");
          setError("Recording stopped unexpectedly.");
        };
        recorder.onstop = () => {
          stopCaptureResources();
          const chunks = chunksRef.current;
          chunksRef.current = [];
          recorderRef.current = null;
          if (runIdRef.current !== myRun || canceledRef.current) return;
          const blob = new Blob(chunks, { type: recorder.mimeType || mimeRef.current });
          if (blob.size === 0) {
            setPhase("idle");
            onNoticeRef.current?.("No audio recorded.");
            return;
          }
          void transcribeClip(
            { blob, workspaceId: recordWsIdRef.current, mode: pendingModeRef.current },
            myRun,
          );
        };

        try {
          const AudioCtx = getAudioContextCtor();
          if (AudioCtx) {
            const ctx = new AudioCtx();
            audioCtxRef.current = ctx;
            const source = ctx.createMediaStreamSource(stream);
            const analyser = ctx.createAnalyser();
            analyser.fftSize = 256;
            source.connect(analyser);
            const samples = new Uint8Array(analyser.fftSize);
            meterTimerRef.current = setInterval(() => {
              if (runIdRef.current !== myRun) return;
              analyser.getByteTimeDomainData(samples);
              let sum = 0;
              for (let i = 0; i < samples.length; i++) {
                const v = (samples[i] - 128) / 128;
                sum += v * v;
              }
              const rms = Math.sqrt(sum / samples.length);
              setLevel(Math.min(1, rms * 4.5));
            }, 80);
          }
        } catch {
          stopMeter();
        }

        const startedAt = Date.now();
        timerRef.current = setInterval(() => {
          setElapsedSec(Math.floor((Date.now() - startedAt) / 1000));
        }, 250);

        // Start without a timeslice so mobile browsers (especially iOS Safari audio/mp4)
        // emit one compact container on stop instead of bloated 250ms fragments.
        recorder.start();
        setPhase("recording");
      })
      .catch((err: unknown) => {
        if (runIdRef.current !== myRun) return;
        stopCaptureResources();
        setPhase("idle");
        setError(describeMicError(err));
      });
  }, [disabled, phase, workspaceId, stopCaptureResources, stopMeter, transcribeClip]);

  const retry = useCallback(() => {
    if (!failedClip || phase !== "idle") return;
    const myRun = ++runIdRef.current;
    void transcribeClip(failedClip, myRun);
  }, [failedClip, phase, transcribeClip]);

  const dismissError = useCallback(() => {
    setError(null);
    setFailedClip(null);
  }, []);

  // Release the microphone immediately when the user switches workspace,
  // locks the phone, switches apps, or unmounts the composer.
  const prevWsRef = useRef(workspaceId);
  useEffect(() => {
    if (prevWsRef.current !== workspaceId) {
      prevWsRef.current = workspaceId;
      if (recorderRef.current || streamRef.current) cancel();
      setError(null);
      setFailedClip(null);
    }
  }, [workspaceId, cancel]);

  useEffect(() => {
    const onHidden = () => {
      if (document.visibilityState === "hidden" && (recorderRef.current || streamRef.current)) {
        cancel();
      }
    };
    const onPageHide = () => {
      if (recorderRef.current || streamRef.current) cancel();
    };
    document.addEventListener("visibilitychange", onHidden);
    window.addEventListener("pagehide", onPageHide);
    return () => {
      document.removeEventListener("visibilitychange", onHidden);
      window.removeEventListener("pagehide", onPageHide);
      cancel();
    };
  }, [cancel]);

  return {
    phase,
    finishMode,
    elapsedSec,
    level,
    error,
    canRetry: Boolean(failedClip),
    start,
    cancel,
    finish,
    retry,
    dismissError,
  };
}

export function VoiceBar({
  voice,
  targetBusy,
}: {
  voice: VoiceRecorderController;
  targetBusy?: boolean;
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
