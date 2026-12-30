# Connect Claude Code, claude.ai or Claude Desktop

[Subcrew](../README.md)

Claude Code can assign coding work, chat with agents and review their changes. The work uses the app's Claude, OpenRouter or OpenAI API key, or the ChatGPT, Kimi and Antigravity accounts. Claude Code spends its own tokens on instructions and replies.

`send_message`, `send_to_projects` and `wait_for_reply` give short replies by default. A finished session includes the last test outcome, changed file count, token readings and any pull request. Use `detail: true` for file names, timing and costs. On `status`, it adds credit sources and the reasons behind agent rankings. See the [reply fields](../CLAUDE_CODE.md#what-a-reply-looks-like).

## Connect over MCP

- **Claude Code.** Copy the command from Settings → **More** → **Claude Code**, for example
  `claude mcp add --transport http agent-runner https://agents.example.com/api/mcp`. Open `/mcp`, select
  **agent-runner**, and authenticate. With Agent Runner on the same computer, use the local address shown in Settings
  (usually `http://127.0.0.1:4280/api/mcp`). [Claude Code MCP setup](https://code.claude.com/docs/en/mcp#authenticate-with-remote-mcp-servers)
- **claude.ai and Claude Desktop.** In **Customize → Connectors**, add a custom web connector with your Agent Runner
  address ending in `/api/mcp`. Choose **Sign in now** and **Register automatically** if prompted. Both clients
  connect through Anthropic's cloud, so use the web version's public HTTPS address.
  [Claude custom connectors](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp)

In the browser, enter the app password if asked. Review **Make changes** before choosing **Allow**. Clear it for
view-only access to projects, sessions, usage, files and memory. With it checked, Claude can send messages, stop
agents, undo work and manage projects.
For example, you can ask Claude to make a small to-do site as an easy project and review the result. Claude Code uses the choices in **Settings → Task levels**, just like New project.

## Give Claude a task

[CLAUDE_CODE.md](../CLAUDE_CODE.md) covers the setup, every
tool, good practice and the rules. Give Claude Code this repository's address and ask it to read that file and set
itself up. It can also install the guide as a skill, so that it knows it in every session.

Claude Code then has tools such as `create_project`, `send_message` (it waits for the agent's reply), `wait_for_reply`,
`wait_for_idle` (it waits until a project has nothing left to do, so Claude Code can give it its next job),
`get_conversation`, `files`, `memory`, `stop` and `undo`. Its messages appear in the app's chat like your own, so you
can watch along and step in.

## Manage access

**Connected apps** in Settings → **More** → **Claude Code** shows what each app can do, its connection and last-used times,
and a **Disconnect** button. If a connection ends, sign in again from the client. Changing the main Owner's password
disconnects all apps and removes script tokens. In the web version each connection and script token belongs to the
Owner who made it. Removing that person under Settings → More → People removes their grants and tokens.
These stop working while the creator is a Member. An app may need to reconnect. Older grants and tokens marked
“Who made it is not known” keep working until an Owner removes them.

For scripts, create a token under **Access tokens for scripts** and send it as `Authorization: Bearer <token>`
to `/api/mcp` or to the `/api/v1` API. Copy it when it appears and keep it private.

## Agent links

Ask an owner-authorized MCP client to create an [Agent link](AGENT-LINKS.md) with `agent_links`, or use **Settings → More → Claude Code → Agent link → Make link**. Paste the private URL into a trusted agent. The same URL serves a setup guide and the control MCP server. Its secret also works with the REST API and Picture jobs.

**Anyone with the URL has full owner access**, including the ability to spend money and make more links. Remove **Agent link · name** under **Access tokens for scripts** to revoke it. A reverse proxy may log URLs. Exclude `/connect/` paths from logging before sharing links, and keep them out of shell history, screenshots and shared configuration.

## Request pictures

[Picture jobs](IMAGE-JOBS.md) let Yearloop request pictures under `/api/v1/images`. Once enabled in Settings → More → Picture jobs, automatic requests try the paid OpenAI API first with a saved key ($5 daily by default), then the ChatGPT subscription, then optional Google Flow for small batches.

The optional [Google Flow helper](../flow-helper/README.md) uses your existing Google sign-in. In `chrome://extensions`, enable **Developer mode**, click **Load unpacked** and choose `%LOCALAPPDATA%\SubcrewFlowHelper\extension` once. The helper reconnects automatically. Chrome shows a debugging banner while Subcrew controls its own Flow tab. This is expected. The debugger permission is powerful. Install the extension only from your own trusted Subcrew and keep the helper folder private. See [setup and risks](FLOW-HELPER.md).
