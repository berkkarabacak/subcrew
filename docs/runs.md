# How sessions work

[Developer guide](developers.md) · [Agent adapters](adapters.md)

## Chats and queues

`src/runner.js` manages the run lifecycle. A chat message creates a run with trigger `chat` and text in `runs.user_message`. The value of `runs.conversation_id` is the ID of the first run in the conversation. See `src/conversations.js`.

A fresh chat gets the memory snapshot through `buildChatPrompt`. Later messages use the shorter `chatTurnPrompt`. Chat uses `CHAT_SYSTEM_APPEND` in place of the unattended rules in `src/prompt.js`. Scheduled runs continue the conversation. If “Fresh session every N runs” is set, chat can keep the agent session for up to three times that interval.

A session survives if the agent worked or replied. Kimi counts only tool calls, so a plain answer can take zero steps. After a failure that reached the agent, `fresh_pending = 2` starts the next session fresh.

### Fresh start after a long break

Kimi's and ChatGPT's prompt caches expire after a while. Continuing a large session after that repays the whole context; a fresh session with a hand-over costs much less. With **Fresh start after a long break** on (`fresh_after_break`, default on, owner-only like **Save tokens**, in `PORTABLE_SETTINGS`), `startRun` applies this rule when a run would otherwise resume `project.session_id`:

- Agent is `kimi` (break over 30 minutes) or `codex` (over 2 hours). The break runs from `ended_at` of the latest non-review run with that `session_id` (so it includes checks after the last model call) to the new run's start. `freshStartAfterBreak` in `src/longBreak.js` is the pure decision; `LONG_BREAK_LIMITS` holds both limits, and context must be strictly over 120,000 tokens.
- Context comes from `runs.context_tokens`, written at the end of every Kimi/Codex run (`NULL` when unknown, so 1.11.1 databases and runs continue as before). For Codex, `readCodexContextTokens` in `src/credits.js` reads `info.last_token_usage.input_tokens` of the last `token_count` entry that has it (`input_tokens` already includes cached input). For Kimi, `readKimiContextTokens` in `src/agents/kimiRecord.js` finds `agents/main/wire.jsonl` from `session_index.jsonl`'s last `sessionId` entry and its `sessionDir` (never outside `sessions`, even via links or `..`, and never sub-agent files) and sums `inputOther + inputCacheCreation + inputCacheRead` of the last `step.end` with usage, which is the next call after a compaction. Both read only file tails and never throw.
- Never for other agents (`openai`, `claude`, `antigravity`, `openrouter`), an existing `freshSessionReason` (such as a thinking-effort change), a stand-in or agent change, an app restart resume (`restart`), check follow-ups, reviews, review repairs, or unknown end time/context. Messages handed to a session still running stay in `onTurnEnd` and never start a run.

The fresh session keeps `conversation_id` through `pickConversation` (so its GitHub branch, PR and `conversation_meta` stay too). It sets `session_mode = 'fresh (long break)'` (starts with `fresh`, so `runs_on_session` resets to 1) and `resumeId = null`; the next message resumes the new `project.session_id`. Instead of the usual fresh-session line it logs one system line, `Fresh start after a break of ${length}, to save tokens. ...`. `buildFreshPrompt` still builds the normal fresh prompt with memory (`buildChatPrompt`/`buildPrompt`) and appends `longBreakHandoffContext`: the agent's last final reply (from its last turn with a reply, up to 6,000 characters) and, before it, recent `user`/`assistant` messages before the current request up to 14,000 characters total, newest kept, each cut at 2,000, not repeating the reply's own lines and excluding reviewer runs and automatic check/review messages (messages after an earlier reply, such as an unanswered request, stay). The context read finishes before the run's final status/`ended_at` update so no caller or restart sees a finished run without its context and project session. The line matches `SHOWN_SYSTEM` in `public/js/chat.js`, so the chat renders it. `chatHint` in `src/controlMcp.js` counts runs only since the last fresh `session_mode` run and `sendMessageTicket` drops the pre-send hint when this very run is a long-break fresh start, so `send_message` never warns about a chat just made small. Public API and MCP reply shapes are unchanged (`runFacts` and `sessionFacts` pick explicit fields).

Messages sent during a run go into `chat_queue`. The `onTurnEnd` hook delivers one per turn. Subscription agents count steps per turn. New chats and anything still waiting start after the run. After Stop, failure or app shutdown, the owner can release held messages with `POST /api/projects/:id/queue[/:qid]/send`.

A message can name an earlier chat (`conversationId` of `sendMessage`, `chat_queue.conversation_id`). Its run continues that chat with the chat's own agent session, and `openChat` in `src/runner.js` puts that session back in `projects.session_id`. If the agent changed or its session is gone, the run starts fresh in the same chat with a hand-over. A chat deleted meanwhile becomes a new one. Messages for another chat are never handed to a running session.

## Stuck agents

Every log entry, SDK message and Kimi update showing work calls `ctx.touch()`. After `stuck_minutes` without activity, `src/stuck.js` stops the run like Stop and records `limit_reached`. It also watches tool calls and results. A block of up to four identical steps repeated `loop_repeats` times stops the run.

If the run still hasn't ended a minute after the agent was killed, the project is released. Tests shorten these waits with `RUNNER_STUCK_MS` and `RUNNER_HARD_STOP_MS`.

## Handoffs

`src/availability.js` blocks new work when all accounts rest after hitting usage limits, a monthly cap is reached or a credit hold applies. Holds in `agent_holds` start at six hours. A repeat within a day doubles the hold up to 24 hours.

1. `plannedAgent` tries the project agent, the task level’s agent or backup, then `stand_in_order`. A handover prompt preserves the conversation. The original agent stays in `projects.home_agent`.
2. With no available agent, a queued message has a `held_reason` beginning with `Waiting for ` (including the space).
3. After 30 minutes away and ten minutes of availability, the original agent can return. `POST /api/agents/:agent/turn-on` allows immediate return. This happens at session start or through `swapHomeIfIdle`. After an idle switch the next session detects the previous agent and adds the handover.

Every 60 seconds the watcher started by `startAvailabilityWatcher` records `agent_events`, emits `agents-changed`, clears expired holds and starts waiting messages in order on idle projects. It also checks for returns and rechecks OpenRouter and OpenAI API keys at most every 30 minutes. Override the interval with `RUNNER_AVAILABILITY_TICK_MS`. See `test/stand-in.test.js`.

## Keep going

`src/keepGoing.js` tracks `projects.keep_going`, `keep_going_note` and `keep_going_since`. It checks every 60 seconds (`RUNNER_KEEP_GOING_TICK_MS`) and immediately on `project-idle` or `agents-changed`. When `keepGoingBlock` is empty, it calls `startRun(id, 'continue')` with the attribution “Keep going”. The `onlyAgent` option restricts it to the agent that passed the checks.

Checks run in this order.

1. Is a session running or a message waiting?
2. Since activation, has there been a Stop, too many consecutive failures, a stuck or looping session, a budget limit or three unchanged automatic sessions? These turn the option off. Undo and Stop (button or MCP) turn it off immediately.
3. Is the plan finished, entirely blocked, still the starter plan or missing?
4. Check availability, permission for paid agents, monthly cap, daily session count, spacing and concurrency.

`dayStart` counts from midnight in the project’s time zone, even across toggles. The prompt begins with `KEEP_GOING_LINE`. After restart, `endAutomaticRun` in `src/runner.js` ends an interrupted automatic run without a message. The next sweep checks everything again. Interruptions due to usage, credit or restart don't count as lack of progress. See `test/keep-going.test.js` and the real server tests in `test/idle.test.js`.

## Activity history

`src/dailyStats.js` computes `daily_stats` hourly. Ten seconds after startup it also processes the last 35 days (`RUNNER_HISTORY_DELAY_MS` in tests).

- Per project, agent and account it records sessions, tool, test, thinking and model time, steps, tokens, cost, queue waits and end reasons.
- Per project it tracks busy and idle time. A project counts if it worked that day or in the previous seven days, or from the time Keep going was enabled.
- For the app it records uptime.

Each calculation rebuilds the day from `runs`, `run_steps` and `app_events`. Days before step logging use runs alone. Repeating a calculation gives the same rows. If sessions were still running, startup or the hourly check for the past week recalculates those days after they finish.

Before deletion the app saves project days. It leaves complete days alone and adds only that project for missing days. Rows marked `deleted` use the negative project ID so restored IDs have separate history. Stored `busy_spans` preserve the day's combined busy time.

Use `GET /api/activity` with step labels, `GET /api/v1/activity` without labels, or the MCP tool `activity`. Choose today or 7, 30 or 90 days. The report's `availability` uses `agentOutages`, current `availabilityFacts` and hours unavailable from `agent_events`. It tracks periods when all current accounts rested, credit holds and monthly caps. Events `available_again` and `turned_on` can end these periods early. See `test/daily-stats.test.js`.

## Work from Nodera

[Nodera](nodera.md) gives items to the agents. `src/nodera.js` asks for them, `src/noderaWork.js` turns each into a project, a memory and a message, and `src/noderaSettings.js` has the settings. Nodera never calls this app.

Every few seconds there is one call, `POST /api/v1/crew/sync` with the key as a bearer token. It carries:

| Field | Contents |
| --- | --- |
| `agents` | The agents that Nodera may use, the suggested one first, with what each has left and until when it rests |
| `places` | The projects here, only when they changed |
| `work` | Every message that isn't settled, with its `state`: `queued`, `waiting`, `working`, `done`, `failed` or `stopped` |

The answer has `orders` (messages that Subcrew didn't name yet), `stop` (messages to end), `settled` (ends that Nodera has) and `seconds` until the next call. Changes of a run bring the next call forward.

Calls and answers can get lost or come twice, so each side repeats what the other hasn't named:

1. An order is written to `nodera_work` before anything else, and its ID can be there only once.
2. The message is sent with that ID as `started_by_id`. After a crash between sending it and writing down the ticket, `sentBefore` finds it in the queue or among the runs instead of sending it again.
3. The end stays in `nodera_work` and is reported until Nodera settles it.

`nodera_chats` keeps the chat of each item and `nodera_projects` the project for each pair of Nodera project and agent. Backups leave all three out. Failed calls wait longer each time, up to a minute. A command on the server can connect Nodera, so the app looks for a key every five seconds.

The key is in `nodera.key` beside the other key files. It goes to the saved address only, and redirects aren't followed. See `test/nodera.test.js`, whose stand-in for Nodera loses answers and repeats orders.
