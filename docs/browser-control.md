# Browser Control

`agent-team` bundles `chrome-devtools-mcp` (and its `chrome-devtools` CLI) together with the [`browser-control`](../skills/browser-control/SKILL.md) skill. Agents call the CLI only when a task actually involves the browser — no permanent MCP tool schemas in every turn, and all backends (Claude, Codex, Cursor, agy) share the same path and single Chrome remote-debugging approval via the CLI's background daemon.

When `agent-team` starts:

1. Prepends `<repo>/node_modules/.bin` to `PATH` so `chrome-devtools` is available in every workspace shell.
2. Symlinks `skills/browser-control` into `~/.claude/skills/`, `~/.codex/skills/`, and `~/.gemini/config/skills/` (covering Claude, Codex, Cursor, and agy without overwriting user-managed directories).
3. If `[browser]` is present in `config.toml`, writes `~/.config/cd4a/config.json` with mode `0600` (and restarts any stale `chrome-devtools` daemon if the file changed). Hot-reloads when `config.toml` changes.

## Prerequisites (Chrome 144+)

Chrome blocks `--remote-debugging-port` on your default daily profile. To let agents attach to your everyday Chrome (keeping active logins and tabs):

1. Open `chrome://inspect/#remote-debugging` in Chrome.
2. Check **Allow remote debugging**.
3. On the first connection, Chrome shows an **Allow remote debugging?** dialog — click **Allow**. Because `chrome-devtools` keeps one shared background daemon on Linux/WSL, subsequent commands and agent sessions reuse that connection without prompting again (until Chrome restarts or the SSH tunnel drops).

## Topology 1: Local WSL2 → Windows Chrome

Requires WSL2 mirrored networking (`networkingMode=mirrored` in Windows `%USERPROFILE%\.wslconfig`) so WSL2 and Windows share `127.0.0.1`.

Add an empty `[browser]` section to `config.toml`:

```toml
[browser]
```

On WSL2, `agent-team` automatically locates `/mnt/c/Users/<user>/AppData/Local/Google/Chrome/User Data` and writes `autoConnect: true` + `userDataDir` to `~/.config/cd4a/config.json`. Set `user_data_dir` explicitly if you have multiple Windows users or a non-default profile location.

## Topology 2: Remote Linux `agent-team` ← SSH `-R` ← macOS Chrome

Chrome's `chrome://inspect/#remote-debugging` is WebSocket-only (`GET /json/version` returns `404`) and rotates a random `/devtools/browser/<uuid>` path in `DevToolsActivePort` on every Chrome restart. Plain `ssh -R 9222:127.0.0.1:9222` therefore cannot connect directly.

Copy the standalone zero-dependency script [`scripts/browser-bridge.mjs`](../scripts/browser-bridge.mjs) to your Mac (requires Node.js ≥ 18, no `npm install`). On every incoming upgrade it re-reads macOS Chrome's `DevToolsActivePort`, rewrites the `Host` header to `127.0.0.1:<chromePort>`, strips `Origin`/`Authorization`, and keeps the SSH reverse tunnel alive across Mac sleep/wake.

### Option A: Unix Socket Reverse Forwarding (Recommended on Multi-User Linux)

A Unix socket inside a `0700` directory gives kernel-level isolation from other Linux users on the same server. `agent-team` bridges that socket locally behind a per-boot 256-bit Bearer token stored only in `0600` `~/.config/cd4a/config.json` (never on CLI command lines / `ps aux`).

1. On **macOS**:
   ```bash
   node browser-bridge.mjs --ssh <linux-host> --remote-socket ~/.cache/agent-team/cdp.sock
   ```
   Before each connect/reconnect, the script cleans up any stale remote socket so default `StreamLocalBindUnlink no` on corporate `sshd` does not block reconnection after Mac sleep.
2. On **Linux** (`config.toml`):
   ```toml
   [browser]
   socket = "~/.cache/agent-team/cdp.sock"
   ```

### Option B: Loopback TCP + Bearer Token (Fallback)

Use this if corporate `sshd` sets `AllowStreamLocalForwarding no`. The Mac bridge enforces `Authorization: Bearer <token>` (constant-time comparison) before dialing Chrome, and the token lives only in `0600` `~/.config/cd4a/config.json`.

1. Generate a shared secret once (`openssl rand -hex 24`).
2. On **macOS**:
   ```bash
   export AGENT_TEAM_BROWSER_TOKEN="<secret>"
   node browser-bridge.mjs --ssh <linux-host> --remote-port 19222
   ```
   _(Or run `node browser-bridge.mjs --port 19222` standalone with your own `~/.ssh/config` `RemoteForward` / `autossh`.)_
3. On **Linux** (`config.toml`):
   ```toml
   [browser]
   ws_endpoint = "ws://127.0.0.1:19222/cdp"
   token = "<secret>"
   ```

## Troubleshooting

- Verify daemon and connection:
  ```bash
  chrome-devtools status
  chrome-devtools list_pages
  ```
- Reset a wedged daemon after changing Chrome or SSH state:
  ```bash
  chrome-devtools stop
  ```
- Optional `[browser]` keys in `config.toml`:
  - `background_new_pages = true` (default) — keep agent-opened tabs in the background.
  - `redact_network_headers = true` (default) — redact `Authorization` / `Cookie` headers before returning network output to agents.
  - `idle_timeout = "30m"` — disconnect from Chrome after inactivity while leaving Chrome open.
