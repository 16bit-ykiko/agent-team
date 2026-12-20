# agent-team — Project Guide

A self-hosted panel that runs Claude (via `@anthropic-ai/claude-agent-sdk`), Codex (via `codex app-server`, the binary of the pinned `@openai/codex`), Cursor (via `@cursor/sdk`, its agent loop in the server's own process) and agy (Google's Antigravity CLI, via its ACP server `agy acp`, the user's own install and Google login) agents in per-folder workspaces. `service/` is the Node server (HTTP + WebSocket, sessions, persistence, git), `webview/` the React client (Vite), `scripts/` the tooling. Everything is TypeScript.

Detailed knowledge lives in skills — load them at the moments their descriptions state, don't work from memory:

- **deploy** — before building, restarting, or checking the production server. You are usually running _inside_ that server.
- **capture-sdk** — the snap fixtures (`service/tests/snap/`): whenever behaviour depends on what the Claude CLI, `codex app-server`, the Cursor SDK or `agy acp` actually emits. Record first, then code.
- **stream-debug** — before touching the event pipeline (`session/claude.ts` → `workspace/workspace.ts` → `state/stream.ts`/`chat/events.ts` → `chat/messages.tsx`): frame semantics and the event model.
- **add-model** — before adding or renaming a model in `config/presets.ts`.
- **review** — before committing anything non-trivial: independent reviewer subagents, findings verified before fixes.

## Hard Rules

- **Never add `"type": "module"` to the root `package.json`.** `dist/server.js` is a CommonJS bundle; that flag makes it crash on start. ESM-only directories carry their own `package.json`.
- **Never restart, kill, or redeploy the production server directly.** It is `node dist/server.js` on port 9800, run by `agent-team-server.service` (systemd --user) or `~/.local/bin/agent-team-service` where there is no user bus, and the session running your request is one of its children. The only allowed path is `scripts/deploy-deferred.sh` (deploy skill), and only when the user asked for a restart in this turn.
- **Never skip, weaken, or `.skip` a failing test.** Fix the cause. Every UI change ships with a vitest test; every event-pipeline change is checked against the snap fixtures, and a `.snap.md` is only regenerated (`-u`) for diffs you can explain line by line.
- **Never guess the shape of an SDK stream.** If a fix depends on frame order or fields, capture the scenario (capture-sdk skill) and add the recording as a fixture.
- **Never start many real Claude/Codex/Cursor/agy sessions in a short time.** Captures and smoke tests hit the user's own account; bursts of sessions look like abuse and can get the account banned. Capture only the scenarios you need, one at a time, spaced out; never loop captures or run them in parallel.
- **Never push unverified code.** `npm run check && npm test && npm run build` locally before every push. Commit only when asked; push only when asked.
- Never `pkill -f` a pattern that can match your own shell (the server command line, `codex app-server`, ...). Kill specific PIDs.

## Working Style

- Read the existing code path end to end before changing it: an event goes server session → workspace aggregation → WebSocket → client aggregation → renderer, and the server and client aggregations must agree (the replay test asserts it).
- Keep the layout the user has; restyle and add small structure, don't redesign. Cleaner and more modern, no clutter.
- Zero new comments by default. Add one only for a non-obvious why, an invariant nothing enforces, or an external quirk that cost real debugging. Never describe what changed.
- Apply cleanup instructions project-wide in one pass; grep for every occurrence.
- Small reversible changes: just do them. Protocol or persistence format changes, restarts, CI edits: confirm first.

## Layout

`service/src/` (Node server):

- `index.ts` starts the server. `server/server.ts` owns WebSockets, workspace lifecycle, accounts and persistence. `server/http.ts` routes to `server/http/*` for assets, files, media responses, uploads, snapshots and transcription. `server/voice.ts` builds context and provider requests. `voice-transport.ts` handles HTTP and proxies. See also `auth.ts`, `quota.ts`, `system.ts` and `commands.ts`.
- `session/` — `claude.ts` / `codex.ts` / `cursor.ts` / `agy.ts`, one adapter per backend, each emits `StreamEvent`s (`codex-rpc.ts`: the app-server's JSON-RPC transport and protocol types, reused for ACP; `acp.ts`: spawning `agy acp` and the ACP types; `panel-mcp.ts`: the panel's tools as an MCP server on a Unix socket, for agy, which takes only stdio MCP servers; `agy-store.ts`: finding a subagent's conversation in agy's own store; `agy-tasks.ts`: long commands the panel runs for agy, its `run` tool, each end a prompt of the panel's); `host.ts` creates them
- `workspace/workspace.ts` aggregates events and owns messages and queues. `state.ts` validates the index and per-workspace JSON, retains unreadable entries for repair and leaves failed or archived histories unloaded. Never save an empty list over an unloaded history. `history-db.ts` writes changed messages to `history.db`. `history-{index,worker,service}.ts` implement the rebuildable trigram search index and read-only SQL. `summary.ts` serves pages before details.
- `project/manager.ts` coordinates projects through `project-host.ts`, `project-sessions.ts`, `worker-scheduler.ts` and `worker-reports.ts`. `tools.ts` exports the MCP toolsets in `panel/*`. `board-registry.ts`, `objective-service.ts`, `objective-format.ts`, `issue-board.ts` and `history-tools.ts` back the tools.
- `project/store.ts` manages `.agent-team/projects/<id>/` with `project.json`, notes and TOML files per objective (`objectives.ts`) and issue module (`issues.ts`). Done objectives and fixed issues are deleted. Dropped objectives keep their title and reason. `paths.ts` resolves `notes/…` within project notes and other board paths within the repository.
- `config/` — `config.ts` (config.toml), `presets.ts` (agent and model lists, hand-maintained)
- `browser/` — `setup.ts` (bundled `chrome-devtools` CLI PATH + `skills/browser-control` symlinks + `~/.config/cd4a/config.json` + authenticated loopback proxy for SSH-forwarded Unix sockets)
- `repo/` — `git.ts`, `scanner.ts` (branch/PR polling), `dirs.ts`, `files.ts` (the file viewer's reads), `vscode.ts` (opens a file in the user's VS Code over Remote, through a live `vscode-ipc-*.sock`)

`webview/src/` (React client):

- `main.tsx` and `App.tsx` assemble `shell/` (navigation, header, transcript and overlays), `composer/` (drafts, suggestions and uploads), `sidebar/`, `workspace/` and `viewport/`.
- `state/useServer.ts` connects the WebSocket client, actions, reducers and stream scheduler. `state/types/` defines wire and client types. `state/stream.ts` aggregates events for `chat/events.ts`, `chat/messages.tsx` and `chat/renderers/`.
- `project/BoardPage` and `panels/FilesPanel` load on demand. `media/` owns previews and the lightbox. `styles/` groups CSS by feature. Vite emits Sarasa Mono SC font CSS separately. `dev/` holds replay, mocks and debug snapshots.

Tests and tooling:

- `service/tests/unit/` — unit tests for the server (frame mapping edge cases, config, git, state, projects); `fakes.ts` holds in-memory sessions
- `service/tests/snap/{claude,codex,cursor,agy}/<name>.{ts,jsonl,snap.md}` — recorded real interactions (script + recording + pinned transcript), replayed by `snap.test.ts` through the real sessions
- `scripts/` — `deploy-deferred.sh`; `browser-bridge.mjs` (zero-dep macOS→Linux SSH `-R` CDP bridge for Chrome 144+ `chrome://inspect/#remote-debugging`); `capture-sdk.ts` / `summarize-capture.ts` / `smoke-*.ts` run via `npm run capture|summarize|smoke:claude|smoke:codex|smoke:cursor|smoke:agy`; `seed-demo.ts` (`npm run demo -- <dir>`) fills an empty dev data dir with a demo project to try the UI on, starting no session; `import-issues.ts` (`npm run import-issues -- <list dir> <out dir> [<objectives dir>]`) turns a hand-kept markdown bug list (clice's `temp/issues/`) into issue files plus a report, reading the list only; `vscode-icons.ts` (`npm run vscode-icons -- <vscode-icons dir> <vscode>/resources/app ~/.vscode/extensions`) takes the vscode-icons extension's file and folder icons (SVGs into `webview/public/file-icons/`, which file gets which into `webview/src/panels/vscode-icons.json`); `sarasa-font.ts` (`npm run sarasa-font -- <dir with the SarasaMonoSC TTFs>`) cuts the bundled UI font into per-character slices under `webview/src/fonts/`

## Build, Check, Test

- Node ≥ 26 (the history is in `node:sqlite`), npm workspaces rooted at the repo top level — `npm install` at the root only. TypeScript scripts run through `tsx` (`npm run capture -- …`), never compiled.
- `npm run check` runs `scripts/check.mjs` with bounded parallelism across incremental `tsc` (root, service, webview), uncached type-aware ESLint with React Hooks rules, and content-cached Prettier. Caches live in `node_modules/.cache/{tsc,prettier}/`. No `eslint-disable` except `react-hooks/exhaustive-deps` with a stated reason. Format with `npm run fmt`.
- `npm test` runs both Vitest suites in parallel via `scripts/test.mjs`. Target one with `npm test -- --service tests/unit/state.test.ts` or `npm test -- --webview`. Service includes unit and snap replay tests. Webview uses Node or jsdom with Testing Library. `scripts/runner.mjs` handles child processes and signals for both scripts.
- `npm run build` — esbuild server bundle first, then atomic Vite publication into `dist/webview/`. The Claude and Cursor SDKs are `external` and the codex binary is found in `node_modules`: the server resolves them at runtime. `agy` is found on `PATH` or in `~/.local/bin`.
- `npm run build:ui` publishes this checkout's UI without a server restart. `npm run preview:ui [-- ../feature]` publishes a trusted worktree to the sidebar's UI Previews picker. Both use `scripts/build-web.mjs`. `npm run dev:ui` runs local Vite HMR against the live backend. See the deploy skill for rollout and isolation.
- CI (`.github/workflows/ci.yml`) runs check, test, build on every push and PR.

## Commits

Conventional style, lowercase, imperative: `fix: …`, `feat: …`, `test: …`, `chore: …`, `ui: …`, `docs: …`. One logical change per commit; mention the user-visible symptom in the subject when there is one.
