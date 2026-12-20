import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  DEFAULT_GEMINI_BASE_URL,
  DEFAULT_VOICE_GEMINI_MODEL,
  DEFAULT_VOICE_OPENAI_BASE_URL,
  DEFAULT_VOICE_OPENAI_MODEL,
  loadConfig,
  effectiveAccount,
  isVoiceEnabled,
  pickFailoverAccount,
  taskCheckIntervals,
} from "../../src/config/config";
import { loadSettings, saveSettings } from "../../src/workspace/state";

let dir: string;

function writeConfig(toml: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "config-test-"));
  fs.writeFileSync(path.join(d, "config.toml"), toml);
  return d;
}

beforeAll(() => {
  dir = writeConfig(`
[server]
port = 9800

[hosts.local]
label = "Local"
type = "local"

[accounts.work]
oauth_token = "sk-ant-oat01-work-token"

[accounts.side]
oauth_token = "sk-ant-oat01-side-token"

[accounts.broken]
note = "no token here"
`);
});

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("loadConfig cursor", () => {
  it("reads the Cursor key, and none from a section without one", () => {
    const withKey = writeConfig(`[cursor]\napi_key = "key_test"\n`);
    const without = writeConfig(`[cursor]\nnote = "x"\n`);
    try {
      expect(loadConfig(withKey).cursor).toEqual({ api_key: "key_test" });
      expect(loadConfig(without).cursor).toBeNull();
      expect(loadConfig(dir).cursor).toBeNull();
    } finally {
      fs.rmSync(withKey, { recursive: true, force: true });
      fs.rmSync(without, { recursive: true, force: true });
    }
  });
});

describe("loadConfig projects", () => {
  it("reads the lead's default model, effort, and disabled_backends, nothing when unset", () => {
    const d = writeConfig(
      `[projects]\nmodel = "cursor/gemini-4-argon"\neffort = "high"\ndisabled_backends = ["Claude", " claude ", ""]\n`,
    );
    try {
      expect(loadConfig(d).projects).toEqual({
        model: "cursor/gemini-4-argon",
        effort: "high",
        disabled_backends: ["claude"],
      });
      expect(loadConfig(dir).projects).toEqual({});
    } finally {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });
});

describe("loadConfig accounts", () => {
  it("parses named accounts with oauth tokens and skips entries without one", () => {
    const config = loadConfig(dir);
    expect(Object.keys(config.accounts).sort()).toEqual(["side", "work"]);
    expect(config.accounts.work.oauth_token).toBe("sk-ant-oat01-work-token");
    expect(config.accounts.side.oauth_token).toBe("sk-ant-oat01-side-token");
  });

  it("defaults to no accounts when the section is absent", () => {
    const d = writeConfig(`
[hosts.local]
label = "Local"
type = "local"
`);
    try {
      expect(loadConfig(d).accounts).toEqual({});
    } finally {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });
});

describe("effectiveAccount", () => {
  const accounts = { work: { oauth_token: "t1" }, side: { oauth_token: "t2" } };

  it("prefers the agent's explicit account", () => {
    expect(effectiveAccount("side", "work", accounts)).toBe("side");
  });

  it("falls back to local when the explicit account no longer exists", () => {
    expect(effectiveAccount("gone", "work", accounts)).toBeUndefined();
  });

  it("applies the runtime default when the agent has no explicit account", () => {
    expect(effectiveAccount(undefined, "work", accounts)).toBe("work");
    expect(effectiveAccount(undefined, null, accounts)).toBeUndefined();
  });

  it("ignores a default that was removed from config", () => {
    expect(effectiveAccount(undefined, "gone", accounts)).toBeUndefined();
  });
});

describe("runtime settings", () => {
  it("round-trips the default account", () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "settings-test-"));
    try {
      expect(loadSettings(d)).toEqual({});
      saveSettings(d, { defaultAccount: "work" });
      expect(loadSettings(d).defaultAccount).toBe("work");
      saveSettings(d, { defaultAccount: null });
      expect(loadSettings(d).defaultAccount).toBeNull();
    } finally {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });
});

describe("pickFailoverAccount", () => {
  const accounts = { work: { oauth_token: "t1" } };

  it("moves local to the first configured account", () => {
    expect(pickFailoverAccount(undefined, accounts)).toBe("work");
  });

  it("moves an exhausted account back to local", () => {
    expect(pickFailoverAccount("work", accounts)).toBeNull();
  });

  it("prefers another account over local when several exist", () => {
    expect(
      pickFailoverAccount("work", { work: { oauth_token: "t1" }, side: { oauth_token: "t2" } }),
    ).toBe("side");
  });

  it("returns undefined when only local exists and local is exhausted", () => {
    expect(pickFailoverAccount(undefined, {})).toBeUndefined();
  });
});

describe("workspace housekeeping config", () => {
  it("defaults archive_after_days to 14 and accepts an override (0 disables)", () => {
    expect(loadConfig(dir).workspace.archive_after_days).toBe(14);
    const d = writeConfig(`[workspace]\narchive_after_days = 0\n`);
    expect(loadConfig(d).workspace.archive_after_days).toBe(0);
    const d2 = writeConfig(`[workspace]\narchive_after_days = 30\n`);
    expect(loadConfig(d2).workspace.archive_after_days).toBe(30);
  });

  it("defaults background_check_minutes to 3 and derives backoff intervals (0 disables)", () => {
    expect(loadConfig(dir).workspace.background_check_minutes).toBe(3);
    expect(taskCheckIntervals(3)).toEqual([180_000, 360_000, 900_000]);
    const d0 = writeConfig(`[workspace]\nbackground_check_minutes = 0\n`);
    expect(loadConfig(d0).workspace.background_check_minutes).toBe(0);
    expect(taskCheckIntervals(0)).toEqual([]);
    const d5 = writeConfig(`[workspace]\nbackground_check_minutes = 5\n`);
    expect(loadConfig(d5).workspace.background_check_minutes).toBe(5);
    expect(taskCheckIntervals(5)).toEqual([300_000, 600_000, 1_500_000]);
  });
});

describe("auth config", () => {
  it("a complete [auth] enables login", () => {
    const d = writeConfig(`[auth]\nusername = "u"\npassword = "p"\nsession_secret = "s"\n`);
    expect(loadConfig(d).auth).toMatchObject({ username: "u", max_age_days: 30 });
  });

  it("a half-filled [auth] is an error, not a server without login", () => {
    const d = writeConfig(`[auth]\nusername = "u"\npassword = "p"\n`);
    expect(() => loadConfig(d)).toThrow(/session_secret/);
  });

  it("no [auth] section means no login", () => {
    expect(loadConfig(dir).auth).toBeNull();
  });
});

describe("browser config", () => {
  it("defaults to null when absent and applies defaults for an empty [browser] section", () => {
    expect(loadConfig(dir).browser).toBeNull();
    const d = writeConfig(`[browser]\n`);
    try {
      expect(loadConfig(d).browser).toEqual({
        background_new_pages: true,
        redact_network_headers: true,
      });
    } finally {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it("parses socket, ws_endpoint + token, and user_data_dir modes", () => {
    const sock = writeConfig(
      `[browser]\nsocket = "~/.cache/agent-team/cdp.sock"\nbackground_new_pages = false\nidle_timeout = "30m"\n`,
    );
    const ws = writeConfig(
      `[browser]\nws_endpoint = "ws://127.0.0.1:19222/cdp"\ntoken = "secret"\nredact_network_headers = false\n`,
    );
    const local = writeConfig(
      `[browser]\nuser_data_dir = "/mnt/c/Users/test/AppData/Local/Google/Chrome/User Data"\n`,
    );
    try {
      expect(loadConfig(sock).browser).toEqual({
        socket: "~/.cache/agent-team/cdp.sock",
        background_new_pages: false,
        redact_network_headers: true,
        idle_timeout: "30m",
      });
      expect(loadConfig(ws).browser).toEqual({
        ws_endpoint: "ws://127.0.0.1:19222/cdp",
        token: "secret",
        background_new_pages: true,
        redact_network_headers: false,
      });
      expect(loadConfig(local).browser).toEqual({
        user_data_dir: "/mnt/c/Users/test/AppData/Local/Google/Chrome/User Data",
        background_new_pages: true,
        redact_network_headers: true,
      });
    } finally {
      fs.rmSync(sock, { recursive: true, force: true });
      fs.rmSync(ws, { recursive: true, force: true });
      fs.rmSync(local, { recursive: true, force: true });
    }
  });

  it("rejects conflicting or invalid [browser] combinations", () => {
    const cases = [
      `[browser]\nsocket = "/tmp/a.sock"\nws_endpoint = "ws://127.0.0.1:19222/cdp"\n`,
      `[browser]\nsocket = "/tmp/a.sock"\nuser_data_dir = "/tmp/chrome"\n`,
      `[browser]\nws_endpoint = "http://127.0.0.1:19222"\n`,
      `[browser]\ntoken = "orphan"\n`,
    ];
    for (const toml of cases) {
      const d = writeConfig(toml);
      try {
        expect(() => loadConfig(d)).toThrow(/\[browser\]/);
      } finally {
        fs.rmSync(d, { recursive: true, force: true });
      }
    }
  });
});

describe("gemini and voice config", () => {
  it("defaults to disabled when neither [gemini], [voice], nor GEMINI_API_KEY is set", () => {
    const cfg = loadConfig(dir, {});
    expect(cfg.gemini).toBeNull();
    expect(cfg.voice).toBeNull();
    expect(isVoiceEnabled(cfg)).toBe(false);
  });

  it("auto-enables Gemini Flash voice when [gemini].api_key or GEMINI_API_KEY is present", () => {
    const fromEnv = loadConfig(dir, { GEMINI_API_KEY: "AIza-env-key" });
    expect(fromEnv.gemini).toEqual({
      api_key: "AIza-env-key",
      base_url: DEFAULT_GEMINI_BASE_URL,
    });
    expect(fromEnv.voice).toEqual({
      provider: "gemini",
      model: DEFAULT_VOICE_GEMINI_MODEL,
      api_key: "AIza-env-key",
      base_url: DEFAULT_GEMINI_BASE_URL,
      enabled: true,
    });
    expect(isVoiceEnabled(fromEnv)).toBe(true);

    const d = writeConfig(
      `[gemini]\napi_key = "AIza-toml-key"\nbase_url = "https://proxy.example.com/"\n`,
    );
    try {
      const fromToml = loadConfig(d, { GEMINI_API_KEY: "AIza-env-key" });
      expect(fromToml.gemini).toEqual({
        api_key: "AIza-toml-key",
        base_url: "https://proxy.example.com",
      });
      expect(fromToml.voice).toEqual({
        provider: "gemini",
        model: DEFAULT_VOICE_GEMINI_MODEL,
        api_key: "AIza-toml-key",
        base_url: "https://proxy.example.com",
        enabled: true,
      });
    } finally {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it("supports explicit [voice] overrides and enabled = false", () => {
    const disabled = writeConfig(`[gemini]\napi_key = "AIza-key"\n[voice]\nenabled = false\n`);
    const custom = writeConfig(`
[gemini]
api_key = "AIza-shared"
[voice]
provider = "gemini"
model = "gemini-2.5-flash-lite"
api_key = "AIza-voice-only"
base_url = "https://voice-proxy.example.com/"
language = "zh"
`);
    try {
      const dCfg = loadConfig(disabled, {});
      expect(dCfg.voice?.enabled).toBe(false);
      expect(isVoiceEnabled(dCfg)).toBe(false);

      const cCfg = loadConfig(custom, {});
      expect(cCfg.voice).toEqual({
        provider: "gemini",
        model: "gemini-2.5-flash-lite",
        api_key: "AIza-voice-only",
        base_url: "https://voice-proxy.example.com",
        language: "zh",
        enabled: true,
      });
    } finally {
      fs.rmSync(disabled, { recursive: true, force: true });
      fs.rmSync(custom, { recursive: true, force: true });
    }
  });

  it("supports OpenAI-compatible local ASR without an API key, and cloud OpenAI with a key", () => {
    const localAsr = writeConfig(`
[voice]
provider = "openai"
base_url = "http://127.0.0.1:8000/v1/"
model = "Qwen/Qwen3-ASR-1.7B"
language = "zh"
`);
    const cloudNoKey = writeConfig(`[voice]\nprovider = "openai"\n`);
    const cloudKey = writeConfig(`[voice]\nprovider = "openai"\napi_key = "sk-test"\n`);
    try {
      expect(loadConfig(localAsr, {}).voice).toEqual({
        provider: "openai",
        model: "Qwen/Qwen3-ASR-1.7B",
        base_url: "http://127.0.0.1:8000/v1",
        language: "zh",
        enabled: true,
      });
      expect(loadConfig(cloudNoKey, {}).voice).toEqual({
        provider: "openai",
        model: DEFAULT_VOICE_OPENAI_MODEL,
        base_url: DEFAULT_VOICE_OPENAI_BASE_URL,
        enabled: false,
      });
      expect(loadConfig(cloudKey, {}).voice).toEqual({
        provider: "openai",
        model: DEFAULT_VOICE_OPENAI_MODEL,
        api_key: "sk-test",
        base_url: DEFAULT_VOICE_OPENAI_BASE_URL,
        enabled: true,
      });
    } finally {
      fs.rmSync(localAsr, { recursive: true, force: true });
      fs.rmSync(cloudNoKey, { recursive: true, force: true });
      fs.rmSync(cloudKey, { recursive: true, force: true });
    }
  });

  it("rejects invalid [gemini] or [voice] values", () => {
    const cases = [
      `[gemini]\nbase_url = "ftp://bad.example.com"\n`,
      `[voice]\nprovider = "whisper"\n`,
      `[voice]\nbase_url = "ws://bad.example.com"\n`,
      `[voice]\nenabled = "yes"\n`,
    ];
    for (const toml of cases) {
      const d = writeConfig(toml);
      try {
        expect(() => loadConfig(d, {})).toThrow(/\[(gemini|voice)\]/);
      } finally {
        fs.rmSync(d, { recursive: true, force: true });
      }
    }
  });
});
