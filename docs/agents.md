# Agents and costs

[Subcrew](../README.md)

## What you need

You need at least one of these accounts. See [first-time setup](using-it.md#first-time-setup-about-2-minutes) to create a project.

- **Claude**: a Claude API key from the Claude Console (<https://console.anthropic.com/settings/keys>). Claude's work is billed to that account, per use.
- **Kimi**: a Kimi Code subscription (<https://www.kimi.com/code>). No per-use cost and no API key. Kimi Code CLI must be installed and logged in on the computer. The app can do both for you (Settings → **Kimi**).
- **ChatGPT**: a ChatGPT plan that includes Codex, such as Plus or Pro (<https://chatgpt.com/codex>). No per-use cost and no API key. OpenAI's Codex CLI must be installed and signed in with your ChatGPT account on the computer. The app can do both for you (Settings → **ChatGPT**).
- **OpenAI API**: an API key from the [OpenAI platform](https://platform.openai.com/api-keys), paid per use from that account's prepaid credits. It uses the same Codex CLI as ChatGPT, but with a separate API-key login.
- **Antigravity** uses your personal Google AI plan (Free, Plus, Pro or Ultra). The server includes the CLI. On desktop, install the CLI from the link in Settings → **Antigravity**, then sign in there. Use it for your own work only.
- **OpenRouter** uses a standard API key and charges per use.

## Choosing an agent

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="images/choose-dark.webp">
  <img width="480" src="images/choose.webp" alt="Six agents with ChatGPT selected and Kimi ready">
</picture>

**Settings** and **New project** show agents you’ve signed in to, saved a key for or used in the past 30 days first. Open **More agents** for the rest. Before you set up your first agent, you see them all.

You choose the agent when you create a project. You can also ask the voice assistant to change it later, after confirming its proposal.

Older Gemini projects can still be opened, renamed and deleted, including after a backup restore. Their sessions and schedules are disabled. To continue that work, create a new Antigravity project that uses your Google AI plan.

| | ChatGPT | Kimi | Antigravity | OpenAI API | Claude | OpenRouter |
| --- | --- | --- | --- | --- | --- | --- |
| How it is paid | Your ChatGPT subscription | Your Kimi Code subscription | Your Google AI plan quota | Your OpenAI platform credits, per use | Your Anthropic API key, per use | Your OpenRouter credits, per use |
| Default model | Automatic with High reasoning | Automatic with Max thinking | Automatic with the default thinking level | Automatic with High reasoning | Newest Sonnet (5.5 if unavailable) | DeepSeek V4.1 Flash 1017 if available |
| Limits per session | Steps and time | Steps and time | Steps and time | Steps, time and money | Steps, time and money | Steps, time and money |
| Chat, message queue, memory, schedules, Stop, restore points, run history | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |

ChatGPT, OpenAI API, Kimi and Antigravity follow the program’s default model and choose a newer version only within the same family and variant. A project’s own model takes priority while it is available.

All agents share the same project memory system. Each session reads what earlier sessions recorded and writes down what it did.

## Sign in with a subscription

Open Settings → **ChatGPT**, **Kimi** or **Antigravity** and press **Sign in** for Main or for an extra account in the Accounts list. Open the link in the sign-in panel. ChatGPT and Kimi show a one-time code to enter on the provider's page. For Antigravity, paste Google's authorization code or the full callback URL into the app and press **Done**.

The same steps work on the web and desktop versions. On Windows and macOS, use the Main Antigravity account. The app checks the account automatically when the sign-in finishes. To replace a login or refresh the models it offers, press **Sign in again**. If the panel fails, open **Use a terminal instead** in the account's row for the fallback command. After running it, press **Check again**.

For ChatGPT, enable device code sign-in for Codex in ChatGPT's Security settings first. The app keeps its own Codex login, settings and history and turns off access to connected apps such as Gmail and Google Drive. Your plan's Codex usage limits apply.

## Set up paid agents

For Claude, open **Settings → Claude → Add key**. Paste your key and choose **Save**.

### OpenAI API

Install Codex CLI under **Settings → ChatGPT** if needed. Open **Settings → OpenAI API**, choose **Add key**, paste your [OpenAI platform API key](https://platform.openai.com/api-keys) and choose **Save**.

Saving checks the key with OpenAI and signs in a separate Codex home (`data/codex-api`) used only for paid API runs. ChatGPT still uses only its own subscription login. The project’s model and reasoning choices come from Codex under this key. Costs are estimates from Codex’s token usage and OpenRouter’s public prices, shown with “about”. The defaults are **$5 per session** and **$50 per month**. A value of 0 for a session budget means no per-session limit, but the monthly cap still applies.

**Remove** deletes both the saved key and its Codex API login. Neither is included in backups or share copies.

### OpenRouter

Open **Settings → OpenRouter**, choose **Add key** or **Replace**, paste a standard [OpenRouter API key](https://openrouter.ai/keys) and choose **Save**. OpenRouter shows the remaining spending limit for a capped key. The account-wide balance is in your OpenRouter dashboard. In **New project → More options** or **Setup**, search for a model and compare its input and output prices per million tokens. If `deepseek/deepseek-v4.1-flash-1017` is unavailable, the default is a cheap tool-capable model from the public catalog.

## Limits and costs

Agents run commands with the permissions of the account running them. They start in the project folder. Treat the computer and its accessible files as exposed to those commands. Desktop access defaults to this computer only. The app keeps saved keys in its data folder and out of project files and logs.

Subcrew tries to save a restore point before each session. It keeps the last five ZIP restore points. If a folder exceeds the backup size limit, a session can run without one. Check for warnings about skipped files. [Undo](using-it.md#checking-a-result) restores the whole project folder.

Each session defaults to **50 steps and 60 minutes**. Claude, OpenRouter and OpenAI API also default to **$5 per session**. Set limits in Settings or per project. Zero removes that limit.

**Save tokens** is on by default under **Settings → Runs and limits**. ChatGPT and OpenAI API keep about 6,000 tokens per tool result and start summarizing history at about 110,000 tokens. They also leave out tools Subcrew does not use, such as Codex's own subagents. Kimi summarizes at 60% of the model's context or earlier if it needs room to reply. OpenRouter can drop older tool results sooner while keeping the latest three. Claude and Antigravity keep their usual context settings.

**Fresh start after a long break** is on by default next to **Save tokens** (owners only, and included in backups). Kimi's and ChatGPT's cached prompt gets expensive to send again once the cache expires. When a message, scheduled run or keep-going session would continue a saved Kimi session after over 30 minutes, or a ChatGPT session after over 2 hours, and the last run's last model call used over 120,000 input tokens (new and cached, after compaction), Subcrew starts a fresh session of the same agent **in the same chat**: the GitHub branch and pull request stay, and the agent gets its project memory, earlier recent messages and its last full reply. A quiet line in the chat says why. It never applies to other agents, OpenAI API, an app restart resume, check follow-ups, reviews, review repairs or messages handed to a session that is still running, or when context size or last end time is unknown. Turn it off to always resume the saved session.

All agents are told to work in few, large steps, because every step sends the whole conversation again. In a test with three past tasks from this project, that took about 85% less input than before for the same work. Larger jobs may save less. Ask for the complete test suite when you want the agent to run it.

Summaries can omit details. ChatGPT, OpenAI API and Kimi can retrieve the current task and project memory again while working. To compare similar work before and after a change, check [Usage](using-it.md#the-start-page).

A stuck agent stops even with limits off. By default this happens after 30 minutes without signs of work or 25 identical steps with the same result in a row. You can change or disable these checks in Settings. Changes stay in the folder. Send a message to continue.

Monthly caps default to **$100 for Claude**, **$20 for OpenRouter** and **$50 for OpenAI API**. Each cap blocks new sessions on that agent until next month. OpenRouter checks between requests. OpenAI API checks after each Codex turn. Work in progress can exceed the cap.

### When an agent is out

If an agent runs out of usage or credit or hits its cap, another can take new work in the same chat. Subcrew checks the task level and backup before the default order of ChatGPT, Antigravity, Kimi and then OpenAI API if its key is ready. Claude and OpenRouter require opting in. Change the order or turn off handoffs under **Settings → Task levels**.

The original agent takes over again when available. With handoffs on, scheduled work can continue and messages wait in order if no agent is ready. With handoffs off, reaching the monthly cap pauses that agent’s schedules.

After **3 failed sessions in a row** a project's schedule pauses and the reason is shown. A problem starts a fresh agent session next time. The project memory carries over.

### Keep going

Switch on **Keep going** in **Setup** to start the next plan step when nothing is waiting. It defaults to off. **Settings → Runs and limits** defaults to eight sessions per project per day, two minutes apart, with three running at once. Paid agents need permission in Settings and a per-run budget.

Stop, Undo, two consecutive failures, a stuck session, a budget limit or three automatic sessions without changes turn it off. Setup explains why. Find idle projects under **Usage** and choose **Continue the plan**.
