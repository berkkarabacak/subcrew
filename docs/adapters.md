# Agent adapters and voice

[Developer guide](developers.md) · [Account setup and costs](agents.md)

The adapters in `src/agents/` run conversations. [The runner](runs.md) handles shared session rules.

## ChatGPT

`src/agents/codex.js` and `src/agents/codexInfo.js` use the Codex CLI signed into ChatGPT. Each prompt starts `codex exec --json`, with stdin for the prompt and JSONL events on stdout. Later prompts use `codex exec resume <thread>`. An unusable thread starts fresh with the full prompt.

The app starts the native binary from the global `@openai/codex` package. Stop and the step limit end its child commands too, through `taskkill /T` on Windows or a dedicated process group on Linux. Tests override `RUNNER_CODEX_COMMAND` with `test/fixtures/fake-codex.mjs`.

- `CODEX_HOME` points to `data/codex` or `RUNNER_CODEX_HOME`. The app avoids the user's `~/.codex` and excludes `OPENAI_API_KEY`. An API login counts as signed out to prevent per-use charges.
- Standing rules use `developer_instructions`. The HTTP MCP server `agent_memory` provides memory as it does for Kimi.
- Each launch sets options with `-c`. Sandbox and approvals are off. Login lives in a file under the private home. Codex memories, history, update checks, connected ChatGPT apps, plugins, computer use and browser use are disabled. Codex ignores unfamiliar options across versions.
- Readiness uses `codex app-server` with `account/read` and `model/list`. It uses no quota and falls back to `codex login status`.

## OpenAI API

`src/agents/openai.js` uses that adapter with `apiKey: true`. The separate home is `data/codex-api` or `RUNNER_CODEX_API_HOME`. Saving a key checks `GET /v1/models` before `codex login --with-api-key`. The key travels only on stdin.

The app prices `turn.completed` usage from OpenRouter’s public `openai/*` catalog. It caches prices for a day and has conservative fallbacks. It subtracts cached input before pricing uncached input. Costs go to `runs.cost_usd` and `openai_spending`.

The adapter stops after a turn reaches the session budget or monthly cap. It treats `insufficient_quota` as a fatal credit error distinct from rate limiting. See `test/openai.test.js` for fake CLI and HTTP tests.

## Claude

The Agent SDK runs in-process with streaming input. Stop and time limits interrupt gracefully and still report cost. The SDK returns cumulative cost on resume. The runner subtracts prior spending.

## OpenRouter

The [Chat Completions API](https://openrouter.ai/docs/api/api-reference/chat/create-a-chat-completion) uses file and shell tools, project memory and the latest session saved locally. OpenRouter’s [Claude SDK integration](https://openrouter.ai/docs/guides/coding-agents/claude-code-integration) only guarantees compatibility with Anthropic’s first-party provider.

Near the context limit, the app shortens older tool output. If needed, a new session starts with project memory. Costs come from the stream or a generation lookup if missing. Temporary errors get up to three retries. Stop cancels a retry wait. See [usage accounting](https://openrouter.ai/docs/cookbook/administration/usage-accounting).

## Kimi

`src/agents/kimi.js` starts `kimi acp` using Agent Client Protocol over stdio in Never Ask mode. The app supplies memory through a per-session HTTP MCP server at `/mcp/<one-time token>` in `src/mcpHttp.js`. This preserves Claude’s tool names such as `mcp__agent_memory__memory` without writing to Kimi’s config or the project.

`session/load` resumes work and `session/cancel` stops it. Kimi reports a normal end at its own step limit. The app disables that limit with `KIMI_LOOP_MAX_STEPS_PER_TURN=0`, counts tool calls and cancels at its own limit. Kimi can start another turn after a background task. The runner waits for ten quiet seconds with no active tool before finishing. See `test/fixtures/fake-kimi.mjs`.

## Antigravity and subscription sign-in

`agy acp --process-per-session` attaches memory to each session. Sign-in and model checks use a private copy of the account home without running a prompt. Linux keeps a private recovery copy of the login file. See `test/antigravity.test.js`.

`src/loginSessions.js` runs Codex, Kimi and Antigravity over ordinary pipes. Antigravity runs `agy acp --login` in a temporary account folder and installs the file after success. See `test/login-sessions.test.js`.

## Voice assistant

`src/voice.js` requires a signed-in browser for `POST /api/voice/session`. It calls `POST $RUNNER_OPENAI_BASE_URL/realtime/client_secrets` (base default `https://api.openai.com/v1`). Only `ephemeral_token` and `expires_at` return to the client.

`public/js/voice.js` connects over WebRTC to `/realtime/calls`. Function calls use `oai-events`. Arguments go to `POST /api/voice/tool`. Only allowlisted operations run. Proposals bind to the browser session and a random conversation ID. They expire after five minutes and work once. Voice shares `updateSettingsFromBody`, `updateProjectFromBody`, `createProjectFromBody`, availability and `sendMessageTicket` with the UI and MCP.

`response.done` usage goes to `/api/voice/usage`. Text and audio use catalog prices where available, otherwise a conservative $0.60/minute estimate. Costs join `openai_spending`. Elapsed time joins `voice_usage` by Europe/Istanbul day. `GET /api/voice/status` controls availability and the timer.

The shared microphone and responsive panel need no build step. Tests in `test/voice.test.js`, `test/voice-ui.test.js` and the Realtime pricing cases in `test/openai.test.js` fake all OpenAI calls.
