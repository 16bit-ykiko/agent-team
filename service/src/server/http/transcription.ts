import type * as http from "http";
import type { VoiceConfig } from "../../config/config";
import {
  MAX_AUDIO_BYTES,
  VoiceError,
  normalizeAudioMime,
  transcribeAudio,
  type VoiceContext,
} from "../voice";
import { json } from "./response";

export function handleTranscribe(
  config: VoiceConfig | null,
  voiceContextOf: (workspaceId: string) => VoiceContext | undefined,
  req: http.IncomingMessage,
  url: URL,
  res: http.ServerResponse,
): void {
  if (!config?.enabled) {
    req.resume();
    return json(res, 503, { error: "Voice transcription is not configured" });
  }
  const contentType = req.headers["content-type"];
  if (!normalizeAudioMime(contentType)) {
    req.resume();
    return json(res, 400, { error: "Unsupported Content-Type; expected audio/*" });
  }
  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > MAX_AUDIO_BYTES) {
    req.resume();
    return json(res, 413, { error: "Audio exceeds 20 MB limit" });
  }

  const chunks: Buffer[] = [];
  let size = 0;
  let rejected = false;
  req.on("data", (chunk: Buffer) => {
    if (rejected) return;
    size += chunk.length;
    if (size > MAX_AUDIO_BYTES) {
      rejected = true;
      json(res, 413, { error: "Audio exceeds 20 MB limit" });
      req.destroy();
      return;
    }
    chunks.push(chunk);
  });
  req.on("end", () => {
    if (rejected) return;
    const audio = Buffer.concat(chunks);
    if (audio.length === 0) {
      return json(res, 400, { error: "Empty audio body" });
    }
    const wsId = url.searchParams.get("ws")?.trim();
    const context = wsId ? voiceContextOf(wsId) : undefined;
    void transcribeAudio(audio, contentType, config, context).then(
      (result) => {
        if (!res.destroyed && !res.writableEnded) json(res, 200, result);
      },
      (e: unknown) => {
        if (res.destroyed || res.writableEnded) return;
        if (e instanceof VoiceError) return json(res, e.status, { error: e.message });
        json(res, 502, { error: "Transcription failed" });
      },
    );
  });
}
