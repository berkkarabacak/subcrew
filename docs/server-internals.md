# Server, MCP and backup internals

[Developer guide](developers.md) · [Deployment](../deploy/HANDOVER.md) · [Connecting Claude Code](connect-claude-code.md)

## Server mode

Set `RUNNER_SERVER=1` and `RUNNER_PUBLIC_URL`. See `src/serverMode.js`. The desktop version needs no account.

- `src/db.js` stores Owners and Members in `users`. `src/auth.js` uses scrypt password hashes. An optional Guest password gives view-only access.
- `ensureOwner()` moves the shared password and existing Owner sessions to the main Owner without signing anyone out. Password alone identifies that Owner. Email login can find any account.
- Sessions use random tokens stored only as SHA-256 hashes, a sliding 30-day cookie and the current role in `users`. Wrong passwords and unknown invite or reset tokens share per-address and overall limits.
- `src/accountRoutes.js` implements `/api/me`, People, hashed one-time invitation and reset links, sign-up modes and login options. **Nobody new** blocks invitations too. `public/js/people.js` implements **Settings → More → People** for Owners and **Your account** for signed-in account holders. Members see only the latter settings page.
- `src/memberLimits.js` lists Member writes, hidden Owner reads and explicit Owner and public routes. `test/accounts.test.js` walks the Express routers and fails on unclassified writes. Projects retain `created_by_user_id`. Activity uses the person’s name and stable `user:<id>`.
- `src/buildCleanup.js` (`startBuildCleanup`, a timer 5 minutes after start and hourly) renames rebuildable folders of server projects idle 24 hours into `PROJECTS_DIR/.subcrew-trash` inside `withIdleProject` and deletes them outside it; `src/alertWatcher.js` checks disk space in its minute timer through `freeDiskBytes()` in `src/system.js` and `noteDiskOutage()` in `src/alerts.js` (`alert_outages` key `disk`).

Protected pages and APIs require a session. Host and Origin checks use the public address. Desktop-only endpoints return 400. The app chooses project folders. Previews at `/preview/:id/` use `CSP: sandbox`. The memory endpoint under `/mcp/` only answers loopback.

Use `src/cli.js` for `set-password`, `new-password`, `people` and `make-owner`. The Dockerfile packages the app. `deploy/run.sh` builds and restarts the container with limits and saves settings in `/etc/agent-runner/run.env`. On an unused web host, `deploy/https.sh` adds Caddy. See the deployment guide for recovery and rollback. Real server tests include desktop mode in `test/auth.test.js`, `test/accounts.test.js` and `test/server-mode.test.js`.

## Control MCP

`src/controlMcp.js` serves stateless Streamable HTTP at `POST /api/mcp`. The [list of 21 tools](../CLAUDE_CODE.md#4-the-tools) covers projects, chat, queue, schedules, limits, memory, files, undo, publishing, deletion, idle waits and activity. REST shares `createProjectFromBody`, `updateProjectFromBody`, `deleteProjectFromApp` and `restoreRunFolder` in `src/server.js`.

`delete_project` only removes app-created folders (`projects.folder_by_app`). These come from server mode or `create_project` without a folder. A folder chosen in Setup or moved into the app stays intact. The app renames a folder first so an in-use folder stays whole.

### Waiting for replies

`send_message` waits up to `wait_seconds` (default 200, maximum 600). Without a progress token the maximum is 280 seconds. An early return explains the shorter wait in `wait_note`. Use the ticket with `wait_for_reply`. Delivery records in `queueDelivery` in `src/runner.js` distinguish queued messages even with identical text.

“Finished” completes the reply. `src/replies.js` returns the agent’s final message after its last tool call in `reply`. Memory writes don't count. `earlier_messages` counts prior messages. `get_conversation` returns the full exchange.

Progress notifications go out at least every ten seconds. Claude Code timed out after five minutes without them in tests with npm CLI 2.0.76 and SDK engine 2.1.330. SSE keep-alives alone don't count. The SDK's `keepAliveMs` also sends an SSE comment every 15 seconds to keep clients and proxies connected. Fetch can give up after 300 seconds without data. Tests shorten the waits with `RUNNER_MCP_KEEPALIVE_MS` and `RUNNER_MCP_SILENT_MAX_WAIT`.

### Authorization

MCP and the public API accept script tokens or resource-scoped OAuth bearer tokens. `src/oauth.js` handles discovery, dynamic client registration and consent. SQLite stores credential hashes. Access tokens last an hour. Refresh tokens rotate with a sliding 30-day expiry.

Changing the main Owner password revokes both forms of access. Script tokens, codes and grants retain `created_by`. Removing the maker deletes them. `makerMayUse` in `src/oauthStore.js` requires the maker to remain an Owner. Older credentials without a maker keep working. Server mode creates no new ones without a maker. See `test/control-mcp.test.js` and `test/replies.test.js`.

## Backup format

`src/backup.js` streams a ZIP from `GET /api/backup?files=0|1`.

| Entry | Contents |
| --- | --- |
| `manifest.json` | App version, desktop or web mode, file inclusion and names omitted in `files_left_out` |
| `settings.json` | Only `PORTABLE_SETTINGS`. Tests require every setting to be classified as portable, secret or local. |
| `projects.json` | Projects and original IDs |
| `memory/<id>.json` | Dated entries |
| `files/<id>/...` | With `files=1`, project files including `.git`, excluding `node_modules`, links and unreadable files |

`GET /api/backup/info` and the restore report also name omitted files. Export and restore enforce 2 GB and 200,000 entries. Tests use `RUNNER_BACKUP_FILES_LIMIT_MB` and `RUNNER_BACKUP_MAX_FILES`.

### Import

1. `POST /api/backup/import` streams the request body to `data/tmp`. Node’s whole-request timeout is disabled (`requestTimeout = 0` in `listen()`). Headers get a minute. The first `app.use` middleware in `src/server.js` gives bodies five minutes even before login (`RUNNER_BODY_TIME_LIMIT_SECONDS` in tests). The signed-in backup route lifts that limit. Two minutes without data ends the upload.
2. Validate the entire ZIP before changing anything. Escaping paths, corruption or excess bytes reject it. Yauzl rejects absolute paths and `..` and verifies declared sizes while reading. Unsupported Windows filenames are skipped and reported.
3. Manifest, settings, project and memory lists are limited to 64 MB each and 256 MB total. Count up to a million values per list before `JSON.parse` because tiny values expand in memory. Read memory only for listed projects, one project at a time.
4. Skip names already present before import. Duplicate names within the ZIP get separate folders. Preserve IDs above the previous high-water mark (`lastProjectNumber()` from `sqlite_sequence`) up to `MAX_PROJECT_NUMBER` of one billion. This leaves room for future IDs. Insert those first, lowest first.
5. Disable schedules. The route supplies `folderFor` through `newProjectFolder` and `validateFolder` in `src/server.js`. Linux and macOS retain executable bits. `test/backup.test.js` uses four real servers including one in web mode.

## Share copies

`src/shareCopy.js` bundles the app and `START HERE.txt`. It excludes `data`, `projects`, `runtime`, `node_modules`, `.git` and existing key files. On request it adds `claudeapi.key` for first-start import and `copy-settings.json` with only `monthly_cap_usd`. The app tracks `copy_settings_hash` to apply settings once.
