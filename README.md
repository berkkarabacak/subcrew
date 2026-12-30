# Subcrew

Subcrew is a browser app for building software with AI coding agents in chat or on a schedule.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/home-dark.webp">
  <img src="docs/images/home.webp" alt="Home with a draft request and recent project chats">
</picture>

## What you get

- Use multiple agents with your existing subscriptions or API keys.
- Chat or schedule work. Each session reads the project notes.
- Review changed files and test results. Undo any session that has a restore point.
- Let another agent take over when one hits a limit.
- Delegate from [Claude Code over MCP](docs/connect-claude-code.md).
- Use the web app on your phone and [get alerts](docs/using-it.md#alerts) when work finishes.

## Quick start

### Windows 10 or 11

[Download the ZIP](https://github.com/berkkarabacak/subcrew/archive/refs/heads/main.zip) and **Extract All**, or clone the repository. Double-click `start.bat`. It downloads dependencies and opens your browser. The shortcut says **Claude Agent Runner**.

### Linux server with Docker

Point your domain at a server with Git, curl and Docker Engine. Replace `agents.example.com` and run as root. Ports 80 and 443 must be open and unused. Otherwise see the [HTTPS guide](deploy/HANDOVER.md#5-https-one-of-four-ways).

```sh
git clone https://github.com/berkkarabacak/subcrew.git /opt/agent-runner
cd /opt/agent-runner
DOMAIN=agents.example.com ./deploy/run.sh
./deploy/https.sh
```

Sign in over HTTPS with the [initial password](deploy/HANDOVER.md#6-handing-over-to-the-owner).

### From source on macOS or Linux

Install Git and Node.js 24, then run

```sh
git clone https://github.com/berkkarabacak/subcrew.git
cd subcrew
npm install
npm start
```

Open the printed address. Keep Subcrew running for schedules.

Tested from a fresh clone on Linux. Windows, macOS and Docker startup remain untested here.

## Choose an agent

| Agent | How you pay |
| --- | --- |
| ChatGPT | ChatGPT plan with Codex |
| Kimi | Kimi Code subscription |
| Antigravity | Personal Google AI plan quota |
| OpenAI API | Prepaid OpenAI credits |
| Claude | Anthropic API usage |
| OpenRouter | OpenRouter credits |

[Connect one agent in Settings](docs/agents.md), then choose **New project**. Schedules default to **daily at 09:00 Istanbul time**. For chat only, clear **Turn the schedule on now** under **More options** before pressing **Create**.

## A closer look

Choose an agent or a task level.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/choose-dark.webp">
  <img width="480" src="docs/images/choose.webp" alt="Six agents with ChatGPT selected and Kimi ready">
</picture>

Review the last test result and the agent’s question.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/result-dark.webp">
  <img width="540" src="docs/images/result.webp" alt="Offline map chat with changed files, passing tests and Undo">
</picture>

Search chats on your phone.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/phone-dark.webp">
  <img width="210" src="docs/images/phone.webp" alt="Mobile project picker and chat search">
</picture>

## Safety

Agents can run commands on your computer. Use trusted projects and review changes.<br>
Set [time, step and spending limits](docs/agents.md#limits-and-costs). Work in progress can exceed a cap.<br>
Undo restores the whole folder and reverses later changes. Keep separate backups.<br>
Keep keys, backups and agent links private.

## Guides and help

[Using Subcrew](docs/using-it.md) · [Backups and moving](docs/backup-and-moving.md) · [Server setup](docs/server.md) · [Developers](docs/developers.md)

[Try troubleshooting](docs/troubleshooting.md) or [report a problem](https://github.com/berkkarabacak/subcrew/issues/new) with your version, OS and steps to reproduce. Omit private details.
