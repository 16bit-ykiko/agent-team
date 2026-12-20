import { deferred } from "./deferred";
import { FakeSocket } from "./fakeSocket";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, act, fireEvent } from "@testing-library/react";
import { App } from "../src/App";
import {
  VOICE_AUDIO_BITS_PER_SECOND,
  appendTranscriptToDraft,
  pickAudioMimeType,
} from "../src/workspace/useVoiceRecorder";
import { formatElapsed } from "../src/workspace/VoiceRecorder";
import type { AgentInfo } from "../src/state/useServer";

class FakeTrack {
  stopped = false;
  stop = vi.fn(() => {
    this.stopped = true;
  });
}

class FakeStream {
  tracks: FakeTrack[];
  constructor() {
    this.tracks = [new FakeTrack()];
  }
  getTracks() {
    return this.tracks;
  }
}

class FakeMediaRecorder {
  static instances: FakeMediaRecorder[] = [];
  static supported = new Set(["audio/webm;codecs=opus", "audio/webm"]);
  static isTypeSupported = (mime: string) => FakeMediaRecorder.supported.has(mime);

  state: "inactive" | "recording" = "inactive";
  mimeType: string;
  options?: MediaRecorderOptions;
  ondataavailable: ((ev: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(
    public stream: FakeStream,
    opts?: MediaRecorderOptions,
  ) {
    this.options = opts;
    this.mimeType = opts?.mimeType ?? "audio/webm";
    FakeMediaRecorder.instances.push(this);
  }

  start = vi.fn(() => {
    this.state = "recording";
  });

  stop = vi.fn(() => {
    if (this.state === "inactive") return;
    this.state = "inactive";
    this.ondataavailable?.({
      data: new Blob(["recorded-audio"], { type: this.mimeType }),
    });
    this.onstop?.();
  });
}

const AGENT: AgentInfo = {
  id: "a1",
  name: "Alice",
  model: "claude-opus-5-5",
  avatar: "🤖",
  color: "#888",
  isDefault: true,
};

function bootApp(voiceEnabled: boolean) {
  render(<App />);
  const sock = FakeSocket.instances.at(-1)!;
  act(() => sock.open());
  sock.receive({
    type: "init",
    workspaces: [
      {
        id: "w1",
        name: "voice-test",
        project: "agent-team",
        hostId: "local",
        cwd: "/tmp",
        agents: [AGENT],
        messages: [],
        createdAt: 1,
      },
    ],
    config: { presets: [], models: [], commands: [], hosts: {}, voiceEnabled },
    hosts: [],
  });
  sock.receive({ type: "workspace_messages", workspaceId: "w1", messages: [], hasMore: false });
  return sock;
}

describe("voice helpers", () => {
  it("picks opus webm first and falls back to mp4 for iOS Safari", () => {
    expect(pickAudioMimeType((m) => m === "audio/webm;codecs=opus")).toBe("audio/webm;codecs=opus");
    expect(pickAudioMimeType((m) => m === "audio/mp4")).toBe("audio/mp4");
    expect(pickAudioMimeType(() => false)).toBeUndefined();
  });

  it("formats elapsed duration cleanly", () => {
    expect(formatElapsed(0)).toBe("0:00");
    expect(formatElapsed(8)).toBe("0:08");
    expect(formatElapsed(65)).toBe("1:05");
  });

  it("appends transcripts into existing drafts with natural spacing", () => {
    expect(appendTranscriptToDraft("", "选第二个方案")).toBe("选第二个方案");
    expect(appendTranscriptToDraft("看一下", "Mermaid 图")).toBe("看一下 Mermaid 图");
    expect(appendTranscriptToDraft("先修这个。", "然后跑测试")).toBe("先修这个。然后跑测试");
    expect(appendTranscriptToDraft("line1\n", "line2")).toBe("line1\nline2");
  });
});

describe("keyboard-less mobile voice input", () => {
  let streams: FakeStream[];
  let getUserMedia: ReturnType<typeof vi.fn<() => Promise<FakeStream>>>;
  let fetchMock: ReturnType<typeof vi.fn<(...args: unknown[]) => Promise<unknown>>>;

  beforeEach(() => {
    vi.useFakeTimers();
    FakeSocket.instances = [];
    FakeMediaRecorder.instances = [];
    streams = [];
    getUserMedia = vi.fn<() => Promise<FakeStream>>(() => {
      const s = new FakeStream();
      streams.push(s);
      return Promise.resolve(s);
    });
    fetchMock = vi.fn<(...args: unknown[]) => Promise<unknown>>();

    vi.stubGlobal("WebSocket", FakeSocket);
    vi.stubGlobal("MediaRecorder", FakeMediaRecorder);
    vi.stubGlobal("fetch", fetchMock);
    Object.defineProperty(window, "isSecureContext", { value: true, configurable: true });
    Object.defineProperty(navigator, "mediaDevices", {
      value: { getUserMedia },
      configurable: true,
    });
    Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
    Element.prototype.scrollIntoView = vi.fn();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("guards acquisition, recording, transcription and a retryable clip", async () => {
    const alert = vi.spyOn(window, "alert").mockImplementation(() => {});
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    const reload = () => fireEvent(window, new Event("ui:reload"));
    const stream = deferred<FakeStream>();
    const response = deferred<Response>();
    getUserMedia.mockReturnValueOnce(stream.promise);
    fetchMock.mockReturnValueOnce(response.promise);
    bootApp(true);
    fireEvent.click(document.querySelector(".btn-voice")!);
    reload();
    await act(async () => {
      stream.resolve(new FakeStream());
      await stream.promise;
    });
    reload();
    fireEvent.click(document.querySelector(".voice-btn-done")!);
    reload();
    expect(alert).toHaveBeenCalledTimes(3);
    await act(async () => {
      response.resolve({ ok: false, status: 503, json: () => Promise.resolve({}) } as Response);
      await response.promise;
      await Promise.resolve();
      await Promise.resolve();
      reload();
      expect(alert).toHaveBeenCalledTimes(4);
    });
    reload();
    expect(confirm).toHaveBeenCalledTimes(1);
  });

  it("hides the mic button when voiceEnabled is false and toggles live via config_update", () => {
    const sock = bootApp(false);
    expect(document.querySelector(".btn-voice")).toBeNull();

    sock.receive({ type: "config_update", accounts: [], defaultAccount: null, voiceEnabled: true });
    expect(document.querySelector(".btn-voice")).not.toBeNull();

    sock.receive({
      type: "config_update",
      accounts: [],
      defaultAccount: null,
      voiceEnabled: false,
    });
    expect(document.querySelector(".btn-voice")).toBeNull();
  });

  it("shows a helpful notice on insecure HTTP instead of crashing", () => {
    Object.defineProperty(window, "isSecureContext", { value: false, configurable: true });
    bootApp(true);
    fireEvent.click(document.querySelector(".btn-voice")!);
    expect(document.querySelector(".info-toast")?.textContent).toContain("HTTPS");
    expect(getUserMedia).not.toHaveBeenCalled();
  });

  it("blurs the textarea on start, transcribes into draft without focusing textarea, and stops mic tracks", async () => {
    let resolveFetch!: (res: unknown) => void;
    fetchMock.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveFetch = resolve;
        }),
    );

    bootApp(true);
    const textarea = document.querySelector("textarea")!;
    fireEvent.change(textarea, { target: { value: "先看下" } });
    textarea.focus();
    expect(document.activeElement).toBe(textarea);

    await act(async () => {
      fireEvent.click(document.querySelector(".btn-voice")!);
      await Promise.resolve();
    });

    // Keyboard is dismissed and composer morphed into compact recording bar.
    expect(document.activeElement).not.toBe(textarea);
    expect(document.querySelector(".voice-bar-recording")).not.toBeNull();
    expect(document.querySelector(".input-row")?.classList.contains("voice-hidden")).toBe(true);
    expect(FakeMediaRecorder.instances[0].options).toEqual({
      mimeType: "audio/webm;codecs=opus",
      audioBitsPerSecond: VOICE_AUDIO_BITS_PER_SECOND,
    });
    expect(FakeMediaRecorder.instances[0].start).toHaveBeenCalledWith();

    act(() => {
      vi.advanceTimersByTime(3100);
    });
    expect(document.querySelector(".voice-timer")?.textContent).toBe("0:03");

    // Tap Done -> mic tracks stop immediately and transcribing bar shows.
    act(() => {
      fireEvent.click(document.querySelector(".voice-btn-done")!);
    });
    expect(streams[0].tracks[0].stop).toHaveBeenCalledTimes(1);
    expect(document.querySelector(".voice-bar-transcribing")?.textContent).toContain(
      "Transcribing…",
    );
    expect(fetchMock).toHaveBeenCalledWith(
      "api/transcribe?ws=w1",
      expect.objectContaining({ method: "POST", credentials: "include" }),
    );

    await act(async () => {
      resolveFetch({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ text: "Mermaid 图的细节" }),
      });
      await Promise.resolve();
    });

    // Transcript appended cleanly WITHOUT focusing textarea (OS keyboard stays closed).
    expect(document.querySelector(".voice-bar")).toBeNull();
    expect(textarea.value).toBe("先看下 Mermaid 图的细节");
    expect(document.activeElement).not.toBe(textarea);
  });

  it("supports quick Send directly from the recording bar", async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ text: "选方案 2，直接开始实现" }),
    });

    const sock = bootApp(true);
    await act(async () => {
      fireEvent.click(document.querySelector(".btn-voice")!);
      await Promise.resolve();
    });

    await act(async () => {
      fireEvent.click(document.querySelector(".voice-btn-send")!);
      await Promise.resolve();
      await Promise.resolve();
    });

    const sent = sock.frames().find((f) => f.type === "send_message");
    expect(sent).toMatchObject({
      type: "send_message",
      workspaceId: "w1",
      content: "选方案 2，直接开始实现",
    });
    expect(document.querySelector("textarea")!.value).toBe("");
    expect(document.activeElement).not.toBe(document.querySelector("textarea"));
  });

  it("preserves existing draft on error and lets the user retry with the held audio clip", async () => {
    fetchMock
      .mockResolvedValueOnce({
        ok: false,
        status: 502,
        json: () => Promise.resolve({ error: "Gemini API timeout" }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ text: "重试成功" }),
      });

    bootApp(true);
    const textarea = document.querySelector("textarea")!;
    fireEvent.change(textarea, { target: { value: "保留草稿。" } });

    await act(async () => {
      fireEvent.click(document.querySelector(".btn-voice")!);
      await Promise.resolve();
    });

    await act(async () => {
      fireEvent.click(document.querySelector(".voice-btn-done")!);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(textarea.value).toBe("保留草稿。");
    expect(document.querySelector(".voice-error-bar")?.textContent).toContain("Gemini API timeout");

    await act(async () => {
      fireEvent.click(document.querySelector(".voice-error-retry")!);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(document.querySelector(".voice-error-bar")).toBeNull();
    expect(textarea.value).toBe("保留草稿。重试成功");
    expect(document.activeElement).not.toBe(textarea);
  });

  it("stops all mic tracks immediately on cancel and on visibilitychange hidden", async () => {
    bootApp(true);
    await act(async () => {
      fireEvent.click(document.querySelector(".btn-voice")!);
      await Promise.resolve();
    });
    act(() => {
      fireEvent.click(document.querySelector(".voice-btn-cancel")!);
    });
    expect(streams[0].tracks[0].stop).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();

    // Start again and lock screen / switch app -> tracks must stop immediately.
    await act(async () => {
      fireEvent.click(document.querySelector(".btn-voice")!);
      await Promise.resolve();
    });
    Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(streams[1].tracks[0].stop).toHaveBeenCalledTimes(1);
    expect(document.querySelector(".voice-bar")).toBeNull();

    // pagehide also stops tracks immediately, and AudioContext errors are non-fatal.
    Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
    vi.stubGlobal(
      "AudioContext",
      class {
        constructor() {
          throw new Error("AudioContext blocked");
        }
      },
    );
    await act(async () => {
      fireEvent.click(document.querySelector(".btn-voice")!);
      await Promise.resolve();
    });
    expect(document.querySelector(".voice-bar-recording")).not.toBeNull();
    act(() => {
      window.dispatchEvent(new Event("pagehide"));
    });
    expect(streams[2].tracks[0].stop).toHaveBeenCalledTimes(1);
    expect(document.querySelector(".voice-bar")).toBeNull();
  });

  it("shows a clear message when an upstream proxy rejects an oversized recording (413)", async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 413,
      json: () => Promise.reject(new SyntaxError("<html>413</html>")),
    });

    bootApp(true);
    await act(async () => {
      fireEvent.click(document.querySelector(".btn-voice")!);
      await Promise.resolve();
    });
    await act(async () => {
      fireEvent.click(document.querySelector(".voice-btn-done")!);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(document.querySelector(".voice-error-bar")?.textContent).toContain("too large");
  });

  function switchWorkspace(sock: FakeSocket) {
    sock.receive({
      type: "workspace_created",
      workspace: {
        id: "w2",
        name: "second",
        project: "agent-team",
        hostId: "local",
        cwd: "/tmp",
        agents: [AGENT],
        messages: [],
        createdAt: 2,
      },
    });
    fireEvent.click(
      [...document.querySelectorAll(".task-item")].find((el) =>
        el.textContent?.includes("second"),
      )!,
    );
    expect(document.querySelector(".panel-title")?.textContent).toContain("second");
  }
  it("cancels pending transcription when its own workspace is deleted", async () => {
    const sock = bootApp(true);
    let resolve!: (response: Response) => void;
    const request = new Promise<Response>((done) => {
      resolve = done;
    });
    fetchMock.mockReturnValue(request);
    await act(async () => {
      fireEvent.click(document.querySelector(".btn-voice")!);
      await Promise.resolve();
    });
    fireEvent.click(document.querySelector(".voice-btn-done")!);
    const { signal } = fetchMock.mock.calls[0][1] as RequestInit;
    switchWorkspace(sock);
    sock.receive({ type: "workspace_deleted", workspaceId: "w1" });
    expect(signal?.aborted).toBe(true);
    expect(document.querySelector(".input-row.voice-hidden")).toBeNull();
    await act(async () => {
      resolve(Response.error());
      await request;
    });
    expect(document.querySelector(".voice-error-retry")).toBeNull();
  });
  it("keeps a pending transcription when the other workspace is deleted", async () => {
    const sock = bootApp(true);
    let complete!: () => void;
    fetchMock.mockImplementation(
      () =>
        new Promise((resolve) => {
          complete = () => resolve({ ok: true, json: () => Promise.resolve({ text: "late" }) });
        }),
    );
    fireEvent.change(document.querySelector("textarea")!, { target: { value: "start" } });
    await act(async () => {
      fireEvent.click(document.querySelector(".btn-voice")!);
      await Promise.resolve();
    });
    fireEvent.click(document.querySelector(".voice-btn-done")!);
    switchWorkspace(sock);
    sock.receive({ type: "workspace_deleted", workspaceId: "w2" });
    await act(async () => {
      complete();
      await Promise.resolve();
    });
    expect(document.querySelector("textarea")!.value).toBe("start late");
  });
  it("returns a late transcript to its original workspace as a draft", async () => {
    const sock = bootApp(true);
    let complete!: () => void;
    fetchMock.mockImplementation(
      () =>
        new Promise((resolve) => {
          complete = () => resolve({ ok: true, json: () => Promise.resolve({ text: "late" }) });
        }),
    );
    fireEvent.change(document.querySelector("textarea")!, { target: { value: "start" } });
    await act(async () => {
      fireEvent.click(document.querySelector(".btn-voice")!);
      await Promise.resolve();
    });
    fireEvent.click(document.querySelector(".voice-btn-send")!);
    switchWorkspace(sock);
    await act(async () => {
      complete();
      await Promise.resolve();
    });
    expect(document.querySelector("textarea")!.value).toBe("");
    fireEvent.click(
      [...document.querySelectorAll(".task-item")].find((el) =>
        el.textContent?.includes("voice-test"),
      )!,
    );
    expect(document.querySelector("textarea")!.value).toBe("start late");
    expect(sock.frames().some((f) => f.type === "send_message")).toBe(false);
  });
  it.each(["workspace", "hidden", "pagehide"])(
    "discards a late permission grant on %s",
    async (reason) => {
      let grant!: (stream: FakeStream) => void;
      getUserMedia.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            grant = resolve;
          }),
      );
      const sock = bootApp(true);
      fireEvent.click(document.querySelector(".btn-voice")!);
      if (reason === "workspace") {
        switchWorkspace(sock);
      } else if (reason === "hidden") {
        Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
        fireEvent(document, new Event("visibilitychange"));
      } else fireEvent(window, new Event("pagehide"));
      const stream = new FakeStream();
      await act(async () => {
        await Promise.resolve();
        grant(stream);
      });
      expect(stream.tracks[0].stopped).toBe(true);
      expect(FakeMediaRecorder.instances).toHaveLength(0);
    },
  );

  it("ignores delayed data and stop from the previous recording", async () => {
    bootApp(true);
    const start = async () => {
      await act(async () => {
        await Promise.resolve();
        fireEvent.click(document.querySelector(".btn-voice")!);
      });
    };
    await start();
    const old = FakeMediaRecorder.instances[0];
    old.stop.mockImplementationOnce(() => {
      old.state = "inactive";
    });
    fireEvent.click(document.querySelector(".voice-btn-cancel")!);
    await start();
    act(() => {
      old.ondataavailable?.({ data: new Blob(["old"]) });
      old.onstop?.();
    });
    expect(streams[1].tracks[0].stopped).toBe(false);
    fetchMock.mockResolvedValue({ ok: true, json: () => Promise.resolve({ text: "new" }) });
    await act(async () => {
      await Promise.resolve();
      fireEvent.click(document.querySelector(".voice-btn-done")!);
    });
    expect((fetchMock.mock.calls[0][1] as { body: Blob }).body.size).toBe("recorded-audio".length);
    expect(document.querySelector("textarea")!.value).toBe("new");
  });

  it("supports simultaneous highlighting and voice recording inside the Pen Dock without losing unrelated draft", async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ text: "第二个先做" }),
    });

    const sock = bootApp(true);
    sock.receive({
      type: "workspace_messages",
      workspaceId: "w1",
      messages: [
        {
          id: "m1",
          kind: "agent",
          agentId: "a1",
          content: "First paragraph\n\nSecond paragraph",
          timestamp: 1000,
          status: "done",
          events: [],
        },
      ],
      hasMore: false,
    });

    const textarea = document.querySelector("textarea")!;
    fireEvent.change(textarea, { target: { value: "Keep unrelated draft" } });

    // Enter highlighter mode, highlight first paragraph, then start voice right inside the Dock!
    fireEvent.click(document.querySelector(".btn-pick-toggle")!);
    fireEvent.click(document.querySelectorAll("#msg-m1 p")[0]);
    await act(async () => {
      fireEvent.click(document.querySelector(".pick-dock-mic")!);
      await Promise.resolve();
    });
    expect(document.querySelector(".pick-dock-mic.is-recording")).not.toBeNull();
    act(() => {
      vi.advanceTimersByTime(2100);
    });
    expect(document.querySelector(".pick-mic-timer")?.textContent).toBe("0:02");

    // Continue painting while recording!
    fireEvent.click(document.querySelector('button[aria-pressed="false"].intent-adopt')!);
    fireEvent.click(document.querySelectorAll("#msg-m1 p")[1]);
    expect(document.querySelector(".pick-dock-mic.is-recording")).not.toBeNull();

    // Tap Send in Dock -> finishes recording, transcribes, and sends highlights + spoken note together!
    await act(async () => {
      fireEvent.click(document.querySelector(".pick-btn-send")!);
      await Promise.resolve();
      await Promise.resolve();
    });

    const sent = [...sock.frames()].reverse().find((f) => f.type === "send_message");
    expect(String(sent?.content)).toContain("### 采纳");
    expect(String(sent?.content)).toContain("### 提问");
    expect(String(sent?.content)).toContain("### 补充说明\n第二个先做");
    // Unrelated composer draft is untouched!
    expect(textarea.value).toBe("Keep unrelated draft");
    expect(document.querySelector(".messages.is-pick-mode")).toBeNull();
  });

  it("allows jumping from the normal voice recording bar into the highlighter pen without cancelling recording, and preserves highlights on retry", async () => {
    fetchMock
      .mockResolvedValueOnce({
        ok: false,
        status: 502,
        json: () => Promise.resolve({ error: "Transcribe timeout" }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ text: "保留标注后的语音" }),
      });

    const sock = bootApp(true);
    sock.receive({
      type: "workspace_messages",
      workspaceId: "w1",
      messages: [
        {
          id: "m1",
          kind: "agent",
          agentId: "a1",
          content: "Highlight me while talking",
          timestamp: 1000,
          status: "done",
          events: [],
        },
      ],
      hasMore: false,
    });

    // Start talking first from normal composer.
    await act(async () => {
      fireEvent.click(document.querySelector(".btn-voice")!);
      await Promise.resolve();
    });
    expect(document.querySelector(".voice-bar-recording")).not.toBeNull();

    // Jump straight into highlighter pen while still recording!
    fireEvent.click(document.querySelector(".voice-btn-pen")!);
    expect(document.querySelector(".messages.is-pick-mode")).not.toBeNull();
    expect(document.querySelector(".pick-dock-mic.is-recording")).not.toBeNull();
    expect(streams[0].tracks[0].stopped).toBe(false);

    // Highlight text and finish recording to annotation note -> first transcribe fails.
    fireEvent.click(document.querySelector("#msg-m1 p")!);
    await act(async () => {
      fireEvent.click(document.querySelector(".pick-dock-mic")!);
      await Promise.resolve();
      await Promise.resolve();
    });

    // Error banner appears inside pick mode while keeping the highlight intact!
    expect(document.querySelector(".voice-error-bar")?.textContent).toContain("Transcribe timeout");
    expect(document.querySelector(".pick-count-btn")?.getAttribute("aria-label")).toBe("已选 1 处");

    // Retry succeeds and populates the annotation note in the review drawer (and guards reload!).
    await act(async () => {
      fireEvent.click(document.querySelector(".voice-error-retry")!);
      await Promise.resolve();
      await Promise.resolve();
    });
    fireEvent.click(document.querySelector(".pick-count-btn")!);
    expect(document.querySelector(".pick-tray-voice-text")?.textContent).toContain(
      "保留标注后的语音",
    );
  });
});
