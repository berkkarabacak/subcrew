# Developing Subcrew

[Subcrew](../README.md)

Use Node.js 24. Run `npm install`, then `npm start`. To choose a port, run `node src/server.js --port=4290`. Use `node src/launcher.js` for automatic restarts.

Run `npm test`. For the full Linux browser checks, first run `npm ci --prefix flow-helper --ignore-scripts` and `node flow-helper/node_modules/playwright-core/cli.js install chromium --no-shell`. Then run `FLOW_CHROMIUM_TEST=1 npm test`.

## Find the code

- [Chat, scheduling, activity and work from Nodera](runs.md)
- [Agent adapters and voice](adapters.md)
- [Server accounts, MCP and backups](server-internals.md)

## Process and storage

One Node.js process in `src/server.js` runs Express on `127.0.0.1`, the `croner` scheduler and the runner. The launcher in `src/launcher.js` runs in the background, logs to `data/logs` and restarts the server after crashes. All adapters in `src/agents/` share the lifecycle in `src/runner.js`. Claude uses `@anthropic-ai/claude-agent-sdk`.

Node's built-in `node:sqlite` includes FTS5 and needs no compilation. The Agent SDK's native memory tool cannot use custom storage. Subcrew provides MCP tools for the SQLite store instead.

- `memory` supports Anthropic's view, create, str_replace, insert, delete and rename operations. Use `memory_search` for search. See `src/memory.js` and `src/memoryTools.js`.
- Claude Code auto-memory is off. Agent configuration and transcripts live in `data/agent`.
- Templates live in `src/templates.js`. Standing instructions live in `src/prompt.js`.

## Browser interface

Plain ES modules need no build step. `public/app.js` handles pages, routing and the sidebar. `public/js/chat.js` handles conversations, drafts and the queue. Helpers and icons live in `public/js/util.js`.

Each desktop or tray click opens another tab. Browsers allow about six connections per host, so `public/js/events-worker.js` uses a SharedWorker to share one Server-Sent Events connection. Without shared workers each page connects separately. On reconnect the page reloads data to catch missed events.

The UI renders agent text with `marked` and escapes raw HTML. Only HTTP, HTTPS and mailto links stay clickable. They open in a new tab. Drafts stay in `localStorage`.

## Windows desktop

`start.bat` calls `scripts/start.ps1`. It verifies the Node.js 24 LTS checksum and installs a private copy under `runtime/node`. If Git is missing it installs portable Git under `runtime/git`. It then runs `npm ci` and starts the launcher hidden.

### Moving a folder

- `src/projects.js` stores internal folders relative to the app. `src/paths.js` resolves links and 8.3 short names for comparison.
- `data/runtime.json` records the app folder to distinguish copies. A change to a project's `session_folder` starts a fresh session. The desktop icon and Startup entry are created or taken over only if missing or pointing to a missing folder.
- To support copying while running, `checkpoint()` in `src/db.js` folds the write-ahead log into `app.db` after idle heartbeats and runs. At startup a damaged database is set aside. The app restores the newest daily backup and explains the recovery in a banner.

### Tray icon

`scripts/tray.ps1` uses Windows PowerShell 5.1 and Windows Forms. No native modules or compiled binaries are needed. When started by the launcher, the server uses `src/tray.js` to start the icon. It polls `GET /api/tray` every two seconds for state, tooltip and menu lines from `src/status.js`. It closes when disabled in Settings or when the server exits.

A short-lived `Start-Process` avoids two problems. Node kills direct children on exit, leaving a stale icon until the pointer passes over it. Detached PowerShell without a console exits immediately. If polling stops the server restarts the icon up to four times an hour. `-SelfTest` builds the icon and menu without displaying them.

## Releases

A systemd timer starts `deploy/release.sh` on the server. It checks each new commit on `main` in throwaway containers. The image, Linux tests and `.github/agent-cli-checks.mjs` must pass before handoff to `agent-runner-deploy`. Releases don't wait for the [Windows laptop](#windows-tests-on-the-laptop), which may be off. See the [release guide](../deploy/HANDOVER.md#releases-on-the-server-without-github-actions).

### GitHub Actions

The project stopped using this workflow at the end of December 2026. When enabled, `.github/workflows/ci.yml` runs Linux and Windows tests and checks deployment on GitHub's x86-64 and ARM64 machines.

1. Run `deploy/run.sh` and `deploy/smoke-test.sh` directly and through `deploy/https.sh` with a test certificate.
2. Run `.github/container-checks.sh`. It checks limits, read-only code, installed Kimi, Codex and Claude, full chats with Kimi and Codex stand-ins, Claude Code tools and the automatic update user. An update must retain data and settings.
3. For a passing change to `main`, **Deploy to the server** uses the repository's `production` environment key. The user `agent-runner-deploy` can only run `deploy/auto-deploy.sh`, installed as `/usr/local/sbin/agent-runner-deploy`. It runs the deployment and smoke test scripts for that commit and rolls back if either fails. Active agent work resumes after startup.

## Windows tests on the laptop

The owner's Windows laptop checks the newest `main` and open pull requests whose author and head branch both belong to `berkkarabacak/subcrew`. It never checks out fork code. A commit with a final **Windows tests** status is left alone. A pending status without a final result is tried again after an interruption.

The laptop needs Node.js 24 LTS, npm, Git and GitHub CLI on `PATH`, with GitHub CLI already signed in (`gh auth login`). From the project folder, in Windows PowerShell 5.1:

```powershell
# Install or update the scheduled task (no administrator rights needed).
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\windows-tests.ps1 install

# One look now, or plain words about the latest results and failed files.
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\windows-tests.ps1 run
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\windows-tests.ps1 status

# Turn the automatic checks off; local results stay available.
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\windows-tests.ps1 uninstall
```

The task runs as the signed-in normal user every 15 minutes, hidden, with no overlapping runs, and does not start on battery. It waits up to five minutes for lower processor load, runs at below-normal priority, and limits the whole look to two hours. Test files run one at a time. Only files that fail get up to three total tries. The result names files that needed a repeat.

Code and dependencies live only under `%LOCALAPPDATA%\SubcrewWindowsTests`. `npm ci` runs when the lock file changes. Full logs stay in its `logs` folder, last 20 only. GitHub receives only a one-line `pending`, `success`, `failure` or `error` status, without local paths. Run `install` again after changing `windows-tests.ps1` so the task uses the new copy. Server releases never wait for the laptop.
