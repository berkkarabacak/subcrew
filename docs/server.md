# Run Subcrew on a server

[Subcrew](../README.md)

Use a Linux server with Docker on x86-64 or ARM64. Follow the [installation and HTTPS instructions](../deploy/HANDOVER.md) and [hand over the first password privately](../deploy/HANDOVER.md#6-handing-over-to-the-owner). Move desktop projects and settings with a [backup](backup-and-moving.md#back-up-or-move-to-the-web-version).

Everyone opens one address, such as `https://agents.example.com`, and signs in without installing anything. Everyone works on the same projects. Owners manage people and settings. Members run agents and change projects. The optional demo password grants read-only Guest access. The original shared password still signs in the main Owner without email.

## Automatic agent updates

The server updates the agent programs by itself with
[`deploy/release.sh install`](../deploy/HANDOVER.md#releases-on-the-server-without-github-actions). The rest of this part
is the same job on GitHub Actions, not used since the end of December 2026.

Updates are off by default. After [setup](../deploy/HANDOVER.md#automatic-agent-updates), set the GitHub repository
variable `AGENT_UPDATES=on` to check every 30 minutes. Each run updates at most one program, in order of Codex,
Kimi, Antigravity, then Claude Agent SDK. Releases must be six hours old by default, counted from first sight
for Kimi. Change the wait with `AGENT_UPDATES_MIN_AGE_HOURS`. Set `AGENT_UPDATES_HOLD=codex,kimi`, for example,
to skip those two programs.

GitHub tests the update on a separate branch and again on `main` before deployment. Failed checks open one issue
for that version. Close it to retry, or wait for a newer release. A failed real agent check restores the previous
server version. Set `AGENT_UPDATES=off` to stop updates.

## Build folder cleanup

Only in the web version, Subcrew removes rebuildable build folders from projects that have been idle for at least 24 hours. It checks a few minutes after start and then once an hour. It removes `node_modules` only when a `package.json` file sits beside it, and Rust `target` folders only when a `Cargo.toml` sits beside them and a `CACHEDIR.TAG` or `.rustc_info.json` file is inside them. Other folders such as `dist`, `build` and `.venv` stay, and so do `.git`, source files, symbolic links and folders that Git tracks files in. Busy projects and folders shared with a project that is not also quiet stay too.

Each folder is first moved into `.subcrew-trash` in the projects folder and deleted from there, so stopping the app never leaves a half-deleted folder in a project. Leftovers in `.subcrew-trash` are removed at the start of the next check. Agents install the packages and build `target` again when they next need them.

See also [release checks](developers.md#releases) and [phone alerts](using-it.md#alerts).
