import * as fs from "fs";
import * as path from "path";
import TOML from "@iarna/toml";

export interface ServerConfig {
  remote_uploads_url?: string;
}

export interface WorkspaceConfig {
  // Workspaces idle for this long are archived automatically: their messages
  // leave memory, idle CLI processes are shut down and the sidebar folds them
  // into an "Archived" section. 0 disables the sweep.
  archive_after_days: number;
  // First periodic health check (in minutes) for non-daemon background shell
  // and monitor tasks (backs off 1x, 2x, 5x, max 3 checks per task). 0 disables.
  background_check_minutes: number;
}

export const DEFAULT_ARCHIVE_AFTER_DAYS = 14;
export const DEFAULT_TASK_CHECK_MINUTES = 3;

export function taskCheckIntervals(minutes: number): number[] {
  if (!Number.isFinite(minutes) || minutes <= 0) return [];
  const base = Math.round(minutes * 60_000);
  return base > 0 ? [base, base * 2, base * 5] : [];
}

export interface AuthConfig {
  username: string;
  password: string;
  session_secret: string;
  max_age_days: number;
}

// A named Claude account backed by a long-lived OAuth token from
// `claude setup-token`. The locally logged-in account needs no entry.
export interface AccountConfig {
  oauth_token: string;
}

export interface HostConfig {
  label: string;
  type: "local";
}

export interface ProviderConfig {
  api_key: string;
  base_url: string;
}

// The model, and its effort, a new project's lead runs on, and the workers
// it starts without naming one, plus any backends excluded from project
// defaults and start_session.
export interface ProjectsConfig {
  model?: string;
  effort?: string;
  disabled_backends?: string[];
}

// The Cursor API key the cursor/ models run on (a user or service account
// key, billed to its plan).
export interface CursorConfig {
  api_key: string;
}

export const DEFAULT_GEMINI_BASE_URL = "https://generativelanguage.googleapis.com";
export const DEFAULT_VOICE_GEMINI_MODEL = "gemini-3.8-flash";
export const DEFAULT_VOICE_OPENAI_BASE_URL = "https://api.openai.com/v1";
export const DEFAULT_VOICE_OPENAI_MODEL = "whisper-1";

// Shared Gemini API credentials (falls back to GEMINI_API_KEY env var).
export interface GeminiConfig {
  api_key?: string;
  base_url: string;
}

export type VoiceProvider = "gemini" | "openai";

// Speech-to-text configuration for mobile voice input.
export interface VoiceConfig {
  provider: VoiceProvider;
  model: string;
  api_key?: string;
  base_url: string;
  language?: string;
  enabled: boolean;
}

// Browser control via the bundled `chrome-devtools` CLI (~/.config/cd4a/config.json).
// Absent means `agent-team` leaves cd4a untouched; an empty [browser] auto-connects
// to the local Chrome (or Windows Chrome on WSL2).
export interface BrowserConfig {
  user_data_dir?: string;
  // Remote Linux <- SSH -R Unix socket; bridged locally behind a per-boot token.
  socket?: string;
  ws_endpoint?: string;
  token?: string;
  background_new_pages: boolean;
  redact_network_headers: boolean;
  idle_timeout?: string;
}

export interface AppConfig {
  server: ServerConfig;
  workspace: WorkspaceConfig;
  auth: AuthConfig | null;
  accounts: Record<string, AccountConfig>;
  hosts: Record<string, HostConfig>;
  providers: Record<string, ProviderConfig>;
  cursor: CursorConfig | null;
  gemini: GeminiConfig | null;
  voice: VoiceConfig | null;
  projects: ProjectsConfig;
  browser: BrowserConfig | null;
}

export function isVoiceEnabled(config: Pick<AppConfig, "voice">): boolean {
  return Boolean(config.voice?.enabled);
}

function readTrimmedString(
  obj: Record<string, unknown> | undefined,
  key: string,
): string | undefined {
  const value = obj?.[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function normalizeHttpBaseUrl(url: string, label: string): string {
  if (!/^https?:\/\//.test(url)) {
    throw new Error(`${label} base_url must start with http:// or https://`);
  }
  return url.replace(/\/+$/, "");
}

export function loadConfig(baseDir: string, env: NodeJS.ProcessEnv = process.env): AppConfig {
  const configPath = path.join(baseDir, "config.toml");
  if (!fs.existsSync(configPath)) {
    throw new Error(
      `Config file not found: ${configPath}\nCopy config.example.toml to config.toml to get started.`,
    );
  }
  const raw = fs.readFileSync(configPath, "utf-8");
  const parsed = TOML.parse(raw) as Record<string, unknown>;

  const serverSection = parsed.server as Record<string, unknown> | undefined;
  const server: ServerConfig = {
    remote_uploads_url: (serverSection?.remote_uploads_url as string) || undefined,
  };

  const wsSection = parsed.workspace as Record<string, unknown> | undefined;
  const archiveDays = wsSection?.archive_after_days;
  const checkMins = wsSection?.background_check_minutes;
  const workspace: WorkspaceConfig = {
    archive_after_days:
      typeof archiveDays === "number" && archiveDays >= 0
        ? archiveDays
        : DEFAULT_ARCHIVE_AFTER_DAYS,
    background_check_minutes:
      typeof checkMins === "number" && Number.isFinite(checkMins) && checkMins >= 0
        ? checkMins
        : DEFAULT_TASK_CHECK_MINUTES,
  };

  const hosts: Record<string, HostConfig> = {};
  const rawHosts = parsed.hosts;
  if (rawHosts && typeof rawHosts === "object") {
    for (const [id, cfg] of Object.entries(rawHosts as Record<string, unknown>)) {
      if (cfg && typeof cfg === "object") {
        const c = cfg as Record<string, string>;
        hosts[id] = {
          label: c.label ?? id,
          type: "local",
        };
      }
    }
  }
  if (Object.keys(hosts).length === 0) {
    hosts["local"] = { label: "Local", type: "local" };
  }

  const providers: Record<string, ProviderConfig> = {};
  const rawProviders = parsed.providers;
  if (rawProviders && typeof rawProviders === "object") {
    for (const [name, cfg] of Object.entries(rawProviders as Record<string, unknown>)) {
      if (cfg && typeof cfg === "object") {
        const c = cfg as Record<string, string>;
        if (c.api_key && c.base_url) {
          providers[name] = { api_key: c.api_key, base_url: c.base_url };
        }
      }
    }
  }

  let auth: AuthConfig | null = null;
  const rawAuth = parsed.auth as Record<string, unknown> | undefined;
  if (rawAuth) {
    // A half-filled [auth] must not silently turn login off.
    for (const key of ["username", "password", "session_secret"]) {
      if (!rawAuth[key]) throw new Error(`[auth] is missing ${key}`);
    }
    auth = {
      username: rawAuth.username as string,
      password: rawAuth.password as string,
      session_secret: rawAuth.session_secret as string,
      max_age_days: (rawAuth.max_age_days as number) ?? 30,
    };
  }

  const accounts: Record<string, AccountConfig> = {};
  const rawAccounts = parsed.accounts;
  if (rawAccounts && typeof rawAccounts === "object") {
    for (const [name, val] of Object.entries(rawAccounts as Record<string, unknown>)) {
      const c = val as Record<string, string>;
      if (c?.oauth_token) accounts[name] = { oauth_token: c.oauth_token };
    }
  }

  const rawCursor = parsed.cursor as Record<string, unknown> | undefined;
  const cursor =
    typeof rawCursor?.api_key === "string" && rawCursor.api_key
      ? { api_key: rawCursor.api_key }
      : null;

  const rawGemini = parsed.gemini as Record<string, unknown> | undefined;
  const envGeminiKey = env.GEMINI_API_KEY?.trim() || undefined;
  const geminiKey = readTrimmedString(rawGemini, "api_key") ?? envGeminiKey;
  const rawGeminiBase = readTrimmedString(rawGemini, "base_url");
  const geminiBase = rawGeminiBase
    ? normalizeHttpBaseUrl(rawGeminiBase, "[gemini]")
    : DEFAULT_GEMINI_BASE_URL;
  const gemini: GeminiConfig | null =
    geminiKey || rawGemini
      ? {
          ...(geminiKey && { api_key: geminiKey }),
          base_url: geminiBase,
        }
      : null;

  const rawVoice = parsed.voice as Record<string, unknown> | undefined;
  let voice: VoiceConfig | null = null;
  if (rawVoice !== undefined && (typeof rawVoice !== "object" || rawVoice === null)) {
    throw new Error("[voice] must be a table");
  }
  if (rawVoice || gemini?.api_key) {
    const rawProvider = rawVoice?.provider;
    if (rawProvider !== undefined && rawProvider !== "gemini" && rawProvider !== "openai") {
      throw new Error('[voice] provider must be "gemini" or "openai"');
    }
    if (rawVoice?.enabled !== undefined && typeof rawVoice.enabled !== "boolean") {
      throw new Error("[voice] enabled must be a boolean");
    }
    const provider: VoiceProvider = rawProvider === "openai" ? "openai" : "gemini";
    const explicitEnabled = typeof rawVoice?.enabled === "boolean" ? rawVoice.enabled : undefined;
    const rawVoiceBase = readTrimmedString(rawVoice, "base_url");
    const voiceBase = rawVoiceBase ? normalizeHttpBaseUrl(rawVoiceBase, "[voice]") : undefined;
    const voiceKey = readTrimmedString(rawVoice, "api_key");
    const language = readTrimmedString(rawVoice, "language");

    if (provider === "gemini") {
      const apiKey = voiceKey ?? gemini?.api_key;
      const baseUrl = voiceBase ?? gemini?.base_url ?? DEFAULT_GEMINI_BASE_URL;
      const model = readTrimmedString(rawVoice, "model") ?? DEFAULT_VOICE_GEMINI_MODEL;
      const usable = Boolean(apiKey);
      voice = {
        provider: "gemini",
        model,
        ...(apiKey && { api_key: apiKey }),
        base_url: baseUrl,
        ...(language && { language }),
        enabled: explicitEnabled === false ? false : usable,
      };
    } else {
      const apiKey = voiceKey ?? (env.OPENAI_API_KEY?.trim() || undefined);
      const baseUrl = voiceBase ?? DEFAULT_VOICE_OPENAI_BASE_URL;
      const model = readTrimmedString(rawVoice, "model") ?? DEFAULT_VOICE_OPENAI_MODEL;
      // OpenAI-compatible local ASR (Qwen3-ASR / faster-whisper) often needs no API key.
      const usable = Boolean(apiKey || voiceBase);
      voice = {
        provider: "openai",
        model,
        ...(apiKey && { api_key: apiKey }),
        base_url: baseUrl,
        ...(language && { language }),
        enabled: explicitEnabled === false ? false : usable,
      };
    }
  }

  const rawProjects = parsed.projects as Record<string, unknown> | undefined;
  const rawDisabled = rawProjects?.disabled_backends;
  const disabled_backends = Array.isArray(rawDisabled)
    ? [
        ...new Set(
          rawDisabled
            .filter((v): v is string => typeof v === "string")
            .map((v) => v.trim().toLowerCase())
            .filter(Boolean),
        ),
      ]
    : [];
  const projects: ProjectsConfig = {
    ...(typeof rawProjects?.model === "string" &&
      rawProjects.model && { model: rawProjects.model }),
    ...(typeof rawProjects?.effort === "string" &&
      rawProjects.effort && { effort: rawProjects.effort }),
    ...(disabled_backends.length > 0 && { disabled_backends }),
  };

  let browser: BrowserConfig | null = null;
  const rawBrowser = parsed.browser as Record<string, unknown> | undefined;
  if (rawBrowser && typeof rawBrowser === "object") {
    const str = (k: string) =>
      typeof rawBrowser[k] === "string" && rawBrowser[k].trim() ? rawBrowser[k].trim() : undefined;
    const socket = str("socket");
    const ws_endpoint = str("ws_endpoint");
    const user_data_dir = str("user_data_dir");
    const token = str("token");
    const idle_timeout = str("idle_timeout");
    const modes = [
      socket && "socket",
      ws_endpoint && "ws_endpoint",
      user_data_dir && "user_data_dir",
    ].filter(Boolean);
    if (modes.length > 1) {
      throw new Error(`[browser] ${modes.join(" and ")} are mutually exclusive`);
    }
    if (ws_endpoint && !/^wss?:\/\//.test(ws_endpoint)) {
      throw new Error(`[browser] ws_endpoint must start with ws:// or wss://`);
    }
    if (token && !ws_endpoint) {
      throw new Error(`[browser] token requires ws_endpoint`);
    }
    browser = {
      ...(user_data_dir && { user_data_dir }),
      ...(socket && { socket }),
      ...(ws_endpoint && { ws_endpoint }),
      ...(token && { token }),
      background_new_pages:
        typeof rawBrowser.background_new_pages === "boolean"
          ? rawBrowser.background_new_pages
          : true,
      redact_network_headers:
        typeof rawBrowser.redact_network_headers === "boolean"
          ? rawBrowser.redact_network_headers
          : true,
      ...(idle_timeout && { idle_timeout }),
    };
  }

  return {
    server,
    workspace,
    auth,
    hosts,
    providers,
    accounts,
    cursor,
    gemini,
    voice,
    projects,
    browser,
  };
}

// Which account a session should run on: an explicit per-agent account wins,
// otherwise the runtime default (when it still exists in config), otherwise
// the local login.
export function effectiveAccount(
  explicit: string | undefined,
  defaultAccount: string | null,
  accounts: Record<string, AccountConfig>,
): string | undefined {
  if (explicit && accounts[explicit]) return explicit;
  if (explicit) return undefined; // stale explicit account: fall back to local
  if (defaultAccount && accounts[defaultAccount]) return defaultAccount;
  return undefined;
}

// Where to fail over when `current` (undefined = local) hits a weekly-type
// limit: the first other configured account, else back to local, else
// nowhere (returns undefined). null = local login.
export function pickFailoverAccount(
  current: string | undefined,
  accounts: Record<string, AccountConfig>,
): string | null | undefined {
  const others = Object.keys(accounts).filter((a) => a !== current);
  if (others.length > 0) return others[0];
  if (current !== undefined) return null;
  return undefined;
}
