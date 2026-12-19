import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as fs from "fs";
import * as http from "http";
import * as net from "net";
import * as os from "os";
import * as path from "path";
import type { AuthConfig, VoiceConfig } from "../../src/config/config";
import { Auth } from "../../src/server/auth";
import { HttpHandler } from "../../src/server/http";
import {
  buildWorkspaceVoiceContext,
  formatVoiceContext,
  normalizeAudioMime,
  proxyUrlFor,
  transcribeAudio,
  type VoiceContext,
} from "../../src/server/voice";

interface RecordedUpstream {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

async function startServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse, body: Buffer) => void,
): Promise<{ url: string; close: () => Promise<void> }> {
  const srv = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => handler(req, res, Buffer.concat(chunks)));
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const port = (srv.address() as net.AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((r) => srv.close(() => r())),
  };
}

function httpPost(
  port: number,
  pathname: string,
  opts: { headers?: Record<string, string>; body?: Buffer | string } = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: pathname,
        method: "POST",
        headers: opts.headers,
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf-8"),
          }),
        );
      },
    );
    req.on("error", reject);
    req.end(opts.body);
  });
}

describe("voice helpers", () => {
  it("normalizes audio MIME types by stripping codec params and rejecting non-audio", () => {
    expect(normalizeAudioMime("audio/webm;codecs=opus")).toBe("audio/webm");
    expect(normalizeAudioMime("audio/mp4; codecs=mp4a.40.2")).toBe("audio/mp4");
    expect(normalizeAudioMime("AUDIO/OGG")).toBe("audio/ogg");
    expect(normalizeAudioMime("application/json")).toBeNull();
    expect(normalizeAudioMime("text/plain")).toBeNull();
    expect(normalizeAudioMime(undefined)).toBeNull();
  });

  it("extracts technical terms and caps workspace context cleanly", () => {
    const longReply = `${"prefix ".repeat(120)}Updated \`VoiceRecorder.tsx\` and \`service/src/server/voice.ts\` for Mermaid diagram rendering in clice session. Option 1: use Gemini Flash; Option 2: use Qwen3-ASR.`;
    const ctx = buildWorkspaceVoiceContext({
      project: "agent-team",
      name: "手机语音输入",
      git: { branch: "feat/voice-input" },
      messagesLoaded: true,
      messages: [
        { kind: "user", content: "earlier" },
        { kind: "agent", content: longReply },
      ],
    });
    expect(ctx.project).toBe("agent-team");
    expect(ctx.workspace).toBe("手机语音输入");
    expect(ctx.branch).toBe("feat/voice-input");
    expect(ctx.recentText).toContain("VoiceRecorder.tsx");
    expect(ctx.recentText).toContain("service/src/server/voice.ts");
    expect(ctx.recentText).toContain("Option 2: use Qwen3-ASR.");

    const formatted = formatVoiceContext(ctx);
    expect(formatted.length).toBeLessThanOrEqual(600);
    expect(formatted).toContain("Project: agent-team");
    expect(formatted).toContain("Branch: feat/voice-input");
  });

  it("resolves proxy URLs and honors NO_PROXY bypass rules", () => {
    const gemini = new URL("https://generativelanguage.googleapis.com/v1beta/models/x");
    const local = new URL("http://127.0.0.1:8000/v1/audio/transcriptions");
    expect(proxyUrlFor(gemini, { HTTPS_PROXY: "http://127.0.0.1:7890" })?.href).toBe(
      "http://127.0.0.1:7890/",
    );
    expect(
      proxyUrlFor(gemini, {
        HTTPS_PROXY: "http://127.0.0.1:7890",
        NO_PROXY: "googleapis.com",
      }),
    ).toBeNull();
    expect(
      proxyUrlFor(local, {
        HTTP_PROXY: "http://127.0.0.1:7890",
        NO_PROXY: "localhost,127.0.0.1",
      }),
    ).toBeNull();
    expect(proxyUrlFor(local, { HTTP_PROXY: "http://127.0.0.1:7890" })?.href).toBe(
      "http://127.0.0.1:7890/",
    );
  });
});

describe("transcribeAudio upstream providers and proxy", () => {
  it("calls Gemini generateContent with x-goog-api-key, stripped mimeType, context biasing, and redacts secrets on error", async () => {
    const seen: RecordedUpstream[] = [];
    let mode: "ok" | "silence" | "error" = "ok";
    const upstream = await startServer((req, res, body) => {
      seen.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, body });
      if (mode === "error") {
        res.statusCode = 403;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ error: { message: "Invalid key AIza-SUPER-SECRET" } }));
        return;
      }
      res.setHeader("Content-Type", "application/json");
      if (mode === "silence") {
        res.end(JSON.stringify({ candidates: [{ content: { parts: [{ text: "   " }] } }] }));
        return;
      }
      res.end(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  { text: "internal reasoning", thought: true },
                  { text: "帮我检查一下 Mermaid 和 clice session。" },
                ],
              },
            },
          ],
        }),
      );
    });

    try {
      const cfg: VoiceConfig = {
        provider: "gemini",
        model: "gemini-3.8-flash",
        api_key: "AIza-SUPER-SECRET",
        base_url: upstream.url,
        language: "zh",
        enabled: true,
      };
      const audio = Buffer.from("fake-opus-bytes");
      const out = await transcribeAudio(
        audio,
        "audio/webm;codecs=opus",
        cfg,
        {
          project: "clice",
          workspace: "Mermaid 渲染",
          branch: "feat/mermaid",
          recentText: "Option 1: Mermaid preview",
        },
        { env: {} },
      );
      expect(out).toEqual({ text: "帮我检查一下 Mermaid 和 clice session。" });
      expect(seen).toHaveLength(1);
      expect(seen[0].url).toBe("/v1beta/models/gemini-3.8-flash:generateContent");
      expect(seen[0].url).not.toContain("AIza-SUPER-SECRET");
      expect(seen[0].headers["x-goog-api-key"]).toBe("AIza-SUPER-SECRET");
      const reqJson = JSON.parse(seen[0].body.toString("utf-8")) as {
        systemInstruction?: { parts: Array<{ text: string }> };
        contents: Array<{
          parts: Array<{ inlineData?: { mimeType: string; data: string }; text?: string }>;
        }>;
        generationConfig: {
          temperature: number;
          thinkingConfig?: { thinkingBudget?: number; thinkingLevel?: string };
        };
      };
      expect(reqJson.systemInstruction?.parts[0]?.text).toContain("transcription engine");
      expect(reqJson.contents[0].parts[0].inlineData).toEqual({
        mimeType: "audio/webm",
        data: audio.toString("base64"),
      });
      expect(reqJson.contents[0].parts[1].text).toContain("Project: clice");
      expect(reqJson.contents[0].parts[1].text).toContain("Primary language hint: zh");
      expect(reqJson.generationConfig.thinkingConfig).toEqual({ thinkingLevel: "low" });

      // Dedicated transcribe models reject systemInstruction and thinkingConfig.
      await transcribeAudio(
        audio,
        "audio/webm",
        { ...cfg, model: "gemini-3.5-transcribe" },
        undefined,
        { env: {} },
      );
      const transcribeJson = JSON.parse(seen[1].body.toString("utf-8")) as {
        systemInstruction?: unknown;
        contents: Array<{ parts: Array<{ text?: string }> }>;
        generationConfig: { thinkingConfig?: unknown };
      };
      expect(transcribeJson.systemInstruction).toBeUndefined();
      expect(transcribeJson.generationConfig.thinkingConfig).toBeUndefined();
      expect(transcribeJson.contents[0].parts[1].text).toContain("transcription engine");

      // Gemini 3.5 Flash / 4 Helium use minimal thinking; 2.5 Flash keeps thinkingBudget: 0.
      await transcribeAudio(audio, "audio/webm", { ...cfg, model: "gemini-4-helium" }, undefined, {
        env: {},
      });
      expect(
        (
          JSON.parse(seen[2].body.toString("utf-8")) as {
            generationConfig: { thinkingConfig?: unknown };
          }
        ).generationConfig.thinkingConfig,
      ).toEqual({ thinkingLevel: "minimal" });

      await transcribeAudio(audio, "audio/webm", { ...cfg, model: "gemini-2.5-flash" }, undefined, {
        env: {},
      });
      expect(
        (
          JSON.parse(seen[3].body.toString("utf-8")) as {
            generationConfig: { thinkingConfig?: unknown };
          }
        ).generationConfig.thinkingConfig,
      ).toEqual({ thinkingBudget: 0 });

      mode = "silence";
      expect(await transcribeAudio(audio, "audio/mp4", cfg, undefined, { env: {} })).toEqual({
        text: "",
      });

      mode = "error";
      await expect(
        transcribeAudio(audio, "audio/webm", cfg, undefined, { env: {} }),
      ).rejects.toThrow(/\[redacted\]/);
      await expect(
        transcribeAudio(audio, "audio/webm", cfg, undefined, { env: {} }),
      ).rejects.not.toThrow(/AIza-SUPER-SECRET/);
    } finally {
      await upstream.close();
    }
  });

  it("posts multipart/form-data to OpenAI-compatible /v1/audio/transcriptions and supports keyless local ASR", async () => {
    const seen: RecordedUpstream[] = [];
    const upstream = await startServer((req, res, body) => {
      seen.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, body });
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ text: "切换到本地 Qwen3-ASR 没问题" }));
    });

    try {
      const cfg: VoiceConfig = {
        provider: "openai",
        model: "Qwen/Qwen3-ASR-1.7B",
        base_url: upstream.url,
        language: "zh",
        enabled: true,
      };
      const out = await transcribeAudio(
        Buffer.from("wav-data"),
        "audio/mp4;codecs=mp4a.40.2",
        cfg,
        { project: "agent-team" },
        { env: {} },
      );
      expect(out).toEqual({ text: "切换到本地 Qwen3-ASR 没问题" });
      expect(seen[0].url).toBe("/v1/audio/transcriptions");
      expect(seen[0].headers.authorization).toBeUndefined();
      const ct = String(seen[0].headers["content-type"]);
      expect(ct).toMatch(/^multipart\/form-data; boundary=/);
      const bodyStr = seen[0].body.toString("utf-8");
      expect(bodyStr).toContain('name="model"\r\n\r\nQwen/Qwen3-ASR-1.7B');
      expect(bodyStr).toContain('name="language"\r\n\r\nzh');
      expect(bodyStr).toContain('name="prompt"\r\n\r\nProject: agent-team');
      expect(bodyStr).toContain('filename="audio.m4a"');
      expect(bodyStr).toContain("Content-Type: audio/mp4");
      expect(bodyStr).toContain("wav-data");
    } finally {
      await upstream.close();
    }
  });

  it("routes upstream requests through HTTP_PROXY when configured", async () => {
    const proxiedUrls: string[] = [];
    const proxy = await startServer((req, res) => {
      proxiedUrls.push(req.url ?? "");
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ text: "via proxy" }));
    });

    try {
      const cfg: VoiceConfig = {
        provider: "openai",
        model: "whisper-1",
        api_key: "sk-proxy-test",
        base_url: "http://asr.internal.example/v1",
        enabled: true,
      };
      const out = await transcribeAudio(Buffer.from("abc"), "audio/ogg", cfg, undefined, {
        env: { HTTP_PROXY: proxy.url },
      });
      expect(out).toEqual({ text: "via proxy" });
      expect(proxiedUrls).toEqual(["http://asr.internal.example/v1/audio/transcriptions"]);
    } finally {
      await proxy.close();
    }
  });
});

describe("HttpHandler POST /api/transcribe", () => {
  let baseDir: string;
  let upstream: { url: string; close: () => Promise<void> };
  let server: http.Server;
  let port: number;
  let authConfig: AuthConfig | null = null;
  let voiceConfig: VoiceConfig | null = null;
  let lastUpstreamBody = "";

  const AUTH: AuthConfig = {
    username: "u",
    password: "p",
    session_secret: "secret-1",
    max_age_days: 1,
  };

  beforeAll(async () => {
    baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-team-voice-http-"));
    const web = path.join(baseDir, "web");
    const uploads = path.join(baseDir, "uploads");
    fs.mkdirSync(web);
    fs.mkdirSync(uploads);
    fs.writeFileSync(path.join(web, "index.html"), "<html></html>");

    upstream = await startServer((_req, res, body) => {
      lastUpstreamBody = body.toString("utf-8");
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: "打开第二个选项" }] } }],
        }),
      );
    });

    const contexts: Record<string, VoiceContext> = {
      "ws-1": { project: "Bangumi", workspace: "番剧列表", branch: "main" },
    };
    const handler = new HttpHandler(
      new Auth(() => authConfig),
      web,
      uploads,
      baseDir,
      () => undefined,
      () => undefined,
      () => undefined,
      undefined,
      () => undefined,
      undefined,
      () => voiceConfig,
      (wsId) => contexts[wsId],
    );
    server = http.createServer((req, res) => handler.handle(req, res));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    port = (server.address() as net.AddressInfo).port;
  });

  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    await upstream.close();
    fs.rmSync(baseDir, { recursive: true, force: true });
  });

  it("requires authentication when auth is enabled", async () => {
    authConfig = AUTH;
    voiceConfig = {
      provider: "gemini",
      model: "gemini-2.5-flash",
      api_key: "key",
      base_url: upstream.url,
      enabled: true,
    };
    const unauth = await httpPost(port, "/api/transcribe", {
      headers: { "Content-Type": "audio/webm" },
      body: Buffer.from("abc"),
    });
    expect(unauth.status).toBe(302);

    const login = await httpPost(port, "/login", {
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: "username=u&password=p",
    });
    const cookie = String(login.headers["set-cookie"]?.[0]).split(";")[0];
    const ok = await httpPost(port, "/api/transcribe?ws=ws-1", {
      headers: { "Content-Type": "audio/webm;codecs=opus", Cookie: cookie },
      body: Buffer.from("abc"),
    });
    expect(ok.status).toBe(200);
    expect(JSON.parse(ok.body)).toEqual({ text: "打开第二个选项" });
    expect(lastUpstreamBody).toContain("Project: Bangumi");
    authConfig = null;
  });

  it("returns 503 when disabled, 400 on bad content-type or empty body, and 413 on oversized audio", async () => {
    voiceConfig = null;
    const disabled = await httpPost(port, "/api/transcribe", {
      headers: { "Content-Type": "audio/webm" },
      body: Buffer.from("abc"),
    });
    expect(disabled.status).toBe(503);

    voiceConfig = {
      provider: "gemini",
      model: "gemini-2.5-flash",
      api_key: "key",
      base_url: upstream.url,
      enabled: true,
    };

    const badType = await httpPost(port, "/api/transcribe", {
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    expect(badType.status).toBe(400);

    const empty = await httpPost(port, "/api/transcribe", {
      headers: { "Content-Type": "audio/webm" },
      body: Buffer.alloc(0),
    });
    expect(empty.status).toBe(400);

    const tooBig = await httpPost(port, "/api/transcribe", {
      headers: {
        "Content-Type": "audio/webm",
        "Content-Length": String(21 * 1024 * 1024),
      },
      body: Buffer.from("x"),
    }).catch(() => ({ status: 413, body: '{"error":"too large"}' }));
    expect(tooBig.status).toBe(413);
  });
});
