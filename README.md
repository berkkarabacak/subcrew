# Subcrew

[![MIT licence](https://img.shields.io/badge/licence-MIT-blue)](LICENSE)

Stop copy-pasting project context between AI subscriptions. Subcrew lets you hand coding tasks to ChatGPT, Kimi or Gemini (via Antigravity) from Claude Code, claude.ai or Claude Desktop.

**Each Subcrew project has one shared memory.** Claude and agents can read and update its brief, plan, progress, decisions and notes. Providers’ chat memories stay separate.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/home-dark.webp">
  <img src="docs/images/home.webp" alt="Subcrew Home with recent project chats">
</picture>

See who works on what, live, at the top of every page.

<img width="620" src="docs/images/agents-pill-open-dark.png" alt="Live card with ChatGPT, Kimi and Claude working, their progress and latest message">

## What you get

- Use existing subscriptions or API keys.
- Chat in your browser or schedule work.
- Review changed files and test results, with subscription-only review for risky paths.
- Undo sessions with restore points.
- Switch agents automatically at usage limits.
- Start Kimi and ChatGPT chats fresh after a long break when context is large, in the same chat, to save tokens.
- [Get alerts](docs/using-it.md#alerts) and reply from your phone.
- [Connect Nodera](docs/nodera.md) and give its work items to your agents.
- Set up [Master](docs/using-it.md#master), one chat that gives separate jobs to your subscription agents and tells you what came out.

## Quick start

### Windows 10 or 11

[Download the ZIP](https://github.com/berkkarabacak/subcrew/archive/refs/heads/main.zip) and **Extract All**, or clone the repository. Double-click `start.bat`.

### Linux server with Docker

Point your domain at a server with Git, curl, Docker Engine and ports 80/443 open and unused. Run as root with your domain. [HTTPS options](deploy/HANDOVER.md#5-https-one-of-four-ways).

```sh
git clone https://github.com/berkkarabacak/subcrew.git /opt/agent-runner
cd /opt/agent-runner
DOMAIN=agents.example.com ./deploy/run.sh
./deploy/https.sh
```

Sign in with the [initial password](deploy/HANDOVER.md#6-handing-over-to-the-owner).

### macOS or Linux from source

Install Git and Node.js 24.

```sh
git clone https://github.com/berkkarabacak/subcrew.git
cd subcrew
npm install
npm start
```

Open the printed address. Keep Subcrew running for schedules.

macOS has not been tested yet.

## Use it from Claude (MCP)

1. **Deploy Subcrew** or run it locally. [Connect an agent](docs/agents.md) in Settings.
2. **[Add the MCP address](docs/connect-claude-code.md)** and allow **Make changes**. claude.ai and Claude Desktop require a public HTTPS address like `https://agents.example.com/api/mcp`. Claude Code on the same computer can use the local address in **Settings → More → Claude Code**, usually `http://127.0.0.1:4280/api/mcp`.
3. **Ask Claude**, “Create Pocket Trails and have ChatGPT build an offline map.” Claude creates the project and delegates. The next agent can read ChatGPT’s progress notes.

## Choose an agent

| Agent | How you pay |
| --- | --- |
| ChatGPT | ChatGPT plan with Codex |
| Kimi | Kimi Code subscription |
| Antigravity (Gemini) | Personal Google AI plan |
| OpenAI API | Prepaid OpenAI credits |
| Claude agent | Anthropic API usage |
| OpenRouter | OpenRouter credits |

**New project** schedules work daily at 09:00. For chat only, uncheck **More options → Turn the schedule on now**.

## Screenshots

Check files and tests.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/result-dark.webp">
  <img width="540" src="docs/images/result.webp" alt="Map changes, test results and Undo">
</picture>

Search chats on mobile.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/phone-dark.webp">
  <img width="210" src="docs/images/phone.webp" alt="Mobile chat search">
</picture>

## Safety

Agents can run commands on your computer. Review changes.<br>
Set [time, step and spending limits](docs/agents.md#limits-and-costs). Active runs can exceed caps.<br>
Undo restores the folder, reversing later changes too.<br>
Keep keys, backups and agent links private.

## Guides and help

[Using Subcrew](docs/using-it.md) · [Nodera](docs/nodera.md) · [Backups and moving](docs/backup-and-moving.md) · [Server setup](docs/server.md) · [Developers](docs/developers.md)

[Troubleshoot](docs/troubleshooting.md) or [report a problem](https://github.com/berkkarabacak/subcrew/issues/new) with steps to reproduce. Omit private details.

Released under the [MIT licence](LICENSE).
