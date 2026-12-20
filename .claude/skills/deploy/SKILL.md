---
name: deploy
description: Build and restart the production agent-team server safely from inside a session, watch the deploy log, and verify the server came back. Read BEFORE any build/restart/redeploy or when asked whether the server restarted.
---

# Deploy

Production is `node dist/server.js` on port 9800, run by `agent-team-server.service` (systemd --user) or, on a machine without a systemd user bus, by `~/.local/bin/agent-team-service supervise` (pid file `.agent-team/service-supervisor.pid`, log `.agent-team/service.log`), which loops `pixi run serve` and so rebuilds `dist/` from the working tree on every start. Every agent session — including the one running this request — is a child process of that server. A restart kills the requesting session mid-turn, so restarts are always deferred and detached.

## Confirm who you are

```bash
pid=$(systemctl --user show -p MainPID --value agent-team-server 2>/dev/null)
[[ $pid =~ ^[1-9] ]] || pid=$(pgrep -f '^\S*node dist/server.js' -o); echo server=$pid
pgrep -P "$pid" | wc -l                       # live agent sessions (you are one)
grep -qa "AGENT_TEAM" /proc/$$/environ && echo "running inside the server"
```

A "busy agent" seen in the UI while you are working is usually you. Never conclude the server is idle from the panel.

## Frontend changes

The first upgrade to the release-aware backend requires an explicitly requested deferred deployment. Verify that the reverse proxy forwards WebSocket upgrades under the entire application prefix.

- Run `npm run build:ui` in the serving checkout to publish frontend-only changes. The server reads the atomic pointer in `dist/webview`. Keep its retained releases for open tabs. Never point raw Vite builds at a release container.
- Run `npm run preview:ui` in a feature checkout, or `npm run preview:ui -- ../feature` from an updated checkout with the target worktree's dependencies installed. The sidebar's UI Previews picker opens the published `dist/webview-preview` on the same server. Only publish trusted code, as previews share the authenticated origin and live data.
- Run `npm run dev:ui` for loopback HMR at `127.0.0.1:5173`. Set `AGENT_TEAM_PORT` to proxy a different backend. Use SSH forwarding for remote development.

None of these commands restarts the server. Reserve `scripts/deploy-deferred.sh` for backend deployments.

## Redeploy

Only when the user asked for a restart in this turn. Finish all edits, run `npm run check && npm test` first, then schedule `scripts/deploy-deferred.sh` outside the current command runner and server cgroup. Prefer `systemd-run --user` when available (`agy`'s command runner reaps backgrounded `setsid nohup ... &` children when the call exits):

```bash
systemd-run --user --collect --unit="agent-team-deploy-$(date +%s)" \
  --setenv="PATH=$PATH" --working-directory="$PWD" \
  /bin/bash scripts/deploy-deferred.sh 8
```

Where there is no systemd user bus, fall back to:

```bash
setsid nohup scripts/deploy-deferred.sh 10 >/dev/null 2>&1 < /dev/null &
```

The script sleeps, runs `npm run build`, and restarts through systemd, else `agent-team-service restart`, logging to `~/.cache/agent-team-deploy.log`. It lives in the repo on purpose: `/tmp` gets wiped and a script placed there once silently never ran. End your turn promptly after scheduling — the delay only has to outlast your final message.

If the user said "先别重启" (don't restart yet), commit and stop; schedule nothing.

## Verify (next turn, or when asked "重启了吗")

```bash
tail -20 ~/.cache/agent-team-deploy.log        # "=== build ok, restarting" / "=== restarted"
systemctl --user show -p ActiveEnterTimestamp -p MainPID agent-team-server \
  || ps -o pid,lstart -p "$(pgrep -f '^\S*node dist/server.js' -o)"
git -C dist log -1 2>/dev/null; ls -l --time-style=+%T dist/server.js
```

Compare the start time with the log's timestamp and `dist/server.js` mtime with your last commit. If the log has no entry after your commit, the deferred script did not run: reschedule, don't assume.

## Testing a build without touching production

Run a second instance on another port with its **own base dir and its own build**. Without `AGENT_TEAM_BASE_DIR` it would read and write production's data (the repo root's `.agent-team/`); built into `dist/`, production would serve the new bundle.

```bash
D=$PWD/.agent-team/dev-9801                      # needs a config.toml (copy config.example.toml)
(cd webview && npx vite build --outDir $D/build/webview --emptyOutDir)
npx esbuild service/src/index.ts --bundle --format=cjs --platform=node --target=node26 \
  --outfile=$D/build/server.js --external:@anthropic-ai/claude-agent-sdk --external:@cursor/sdk
npm run demo -- $D                               # optional, on an empty base dir: demo project and history
AGENT_TEAM_HOST=127.0.0.1 AGENT_TEAM_PORT=9801 AGENT_TEAM_BASE_DIR=$D node $D/build/server.js > /tmp/agent-team-9801.log 2>&1 &
```

Stop it by PID (`kill $!`), never with `pkill -f` on the command line — that pattern matches your own shell. Writing to an agent there starts a real session on the user's account.

## Never

- `systemctl restart` / `kill` the server inline.
- Restart without `npm run check && npm test` green.
- Trust "没有活跃的进程" without `pgrep -P` — the count has been wrong before.
