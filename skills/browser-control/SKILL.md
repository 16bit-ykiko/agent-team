---
name: browser-control
description: >-
  Control, inspect, and debug the user's live Chrome browser via the bundled
  `chrome-devtools` CLI (reusing their active logins and tabs). Use when the
  user asks to open or inspect a web page, interact with a web app, check
  console errors or network requests, take browser screenshots, or debug
  frontend/UI behavior.
---

# Browser Control (`chrome-devtools` CLI)

Automate and inspect the user's running Chrome through the `chrome-devtools` CLI bundled with `agent-team`. Required arguments are **positional** (no flag name); optional arguments use `--flag`.

## Shared-Browser Etiquette

You are attached to the user's everyday Chrome profile (with their active logins and tabs):

1. Run `chrome-devtools list_pages` first to see open tabs and their `<pageId>`.
2. Always pass the explicit `<pageId>` of the tab you own. Prefer opening a new background tab (`chrome-devtools new_page "<url>" --background true`) rather than navigating away from the user's unrelated tabs.
3. Never close or overwrite tabs you did not open unless the user explicitly asks.
4. When a page requires login, 2FA, or a CAPTCHA/human check, stop and ask the user to complete it directly in Chrome, then continue.
5. If Chrome pops an "Allow remote debugging?" dialog on first connect, ask the user to click **Allow**.

## Core Workflow

1. **Discover / open a tab**:
   ```bash
   chrome-devtools list_pages
   chrome-devtools new_page "https://example.com" --background true
   ```
2. **Inspect structure (accessibility tree)** to get element `<uid>`s:
   ```bash
   chrome-devtools take_snapshot <pageId>
   # Large pages: save to a file and read/grep it
   chrome-devtools take_snapshot <pageId> --filePath /tmp/page-snapshot.txt
   ```
3. **Interact** using positional `<pageId>` and `<uid>` (never `--pageId` on positional commands):
   ```bash
   chrome-devtools click <pageId> "<uid>"
   chrome-devtools fill <pageId> "<uid>" "value"
   chrome-devtools type_text <pageId> "hello" --submitKey "Enter"
   chrome-devtools press_key <pageId> "Enter"
   chrome-devtools hover <pageId> "<uid>"
   chrome-devtools drag <pageId> "<fromUid>" "<toUid>"
   chrome-devtools handle_dialog <pageId> accept
   chrome-devtools navigate_page <pageId> --url "https://example.com"
   chrome-devtools navigate_page <pageId> --type reload --ignoreCache true
   chrome-devtools select_page <pageId> --bringToFront true
   chrome-devtools close_page <pageId>
   ```
4. **Screenshots, JS, console & network**:
   ```bash
   chrome-devtools take_screenshot <pageId> --filePath /tmp/shot.png
   chrome-devtools take_screenshot <pageId> --fullPage true --filePath /tmp/full.png
   chrome-devtools evaluate_script "() => document.title" --pageId <pageId>
   chrome-devtools list_console_messages <pageId> --types error --types warn
   chrome-devtools list_network_requests <pageId> --resourceTypes fetch --resourceTypes xhr
   chrome-devtools get_network_request <pageId> --reqid <id>
   ```
   After `take_screenshot`, inspect `/tmp/shot.png` with your file/image reading tool when visual verification is needed.

Run `chrome-devtools <command> --help` for exact positional arguments and flags. Pass `--output-format=json` when structured output is easier to parse.

## Daemon & Troubleshooting

The CLI keeps a single shared background daemon per user (`~/.config/cd4a/config.json`, written by `agent-team` from `[browser]` in `config.toml`), so all agent sessions share one Chrome debugging authorization.

```bash
chrome-devtools status
chrome-devtools stop   # Next command implicitly restarts with fresh config
```

- **`Could not find DevToolsActivePort` / connection refused (WSL2 → Windows)**: Ask the user to confirm Chrome is running and **Allow remote debugging** is enabled at `chrome://inspect/#remote-debugging`, then retry `chrome-devtools list_pages`.
- **Connection refused / `502` / `401` (Remote Linux ← SSH ← Mac)**: Ask the user to verify the Mac `browser-bridge.mjs` + SSH `-R` tunnel is running and Chrome has `chrome://inspect/#remote-debugging` enabled. If the tunnel just reconnected, re-running the command automatically reconnects; run `chrome-devtools stop` if a stale daemon persists.

## Deeper Debugging Reference

Load [references/debugging.md](./references/debugging.md) on demand for CSS inspection, JS logpoints, network mocking, cookies/storage, Lighthouse audits, performance traces, heap snapshots, and device/network emulation.
