# Using Subcrew

[Subcrew](../README.md) · [First project](#first-time-setup-about-2-minutes) · [Check a result](#checking-a-result) · [Schedules](#schedules-and-restarts) · [Alerts](#alerts) · [Voice](#voice-assistant)

## Start on Windows

Use Windows 10 or 11 with internet access. The desktop icon and shared ZIP still say **Claude Agent Runner**.

1. If you have a ZIP, right-click it and select **Properties**. Tick **Unblock** if shown, then **OK**. Right-click again and choose **Extract All… → Extract**.
2. Open the extracted folder and double-click `start.bat`. If Windows asks whether to run it, proceed only if you trust the source. Choose **Run** or **More info → Run anyway**.
3. Allow a few minutes for the first download (about 400 MB). A black window shows progress, then closes when your browser opens. Subcrew keeps running in the background.

Use the new desktop shortcut next time. If you place a file called `claudeapi.key` beside `start.bat`, the app imports your Claude key automatically. Keep that file private.

### Icon next to the clock

Look under the small arrow if Windows hides the icon. Drag it onto the taskbar to keep it visible. Click to open the app. Right-click to quit or toggle *Start with Windows*.

| Icon | Meaning |
| --- | --- |
| Plain | Running. Hover for the next scheduled session. |
| Blue dot | Working on a project. |
| Red dot | Click to see what needs attention. |
| Missing | The app may be closed. Open the desktop shortcut. |

## First-time setup (about 2 minutes)

1. [Connect an agent](agents.md) in Settings. For Claude choose **Add key**, paste the key and **Save**. For Kimi or ChatGPT, install the CLI from that agent's page if missing. Choose **Check again → Sign in**.
2. Click **New project** at the top left. Name the project and describe what to build.
3. Choose an agent or pick **Hard**, **Medium** or **Easy** under **How hard is the work?** Set the agent, model, thinking effort and backup for each level under **Settings → Task levels**.
4. Use **More options** to change the model, effort, limits, schedule or standing instruction, or to work on a GitHub repository. Desktop users can **Browse…** for a folder. The default is inside the app's `projects` folder.
5. The schedule starts **on**, daily at **09:00** in your computer's time zone. In **More options**, clear **Turn the schedule on now** for chat only. You can also choose another time, interval or weekday. Adjust it later in **Scheduled tasks**.
6. Press **Create**. If something needs fixing, **More options** opens automatically. Otherwise a new chat opens. Type a request such as *Start with the home page* and press **Enter** to watch the agent work.

## The start page

On **Home**, write a request, choose a project and press **Enter** to start a new chat. Subcrew remembers your last selection.

- **Needs you** lists agents needing sign-in, credit or usage. It also shows held messages and projects whose last session failed or reached a limit in the past seven days.
- The **agents pill** at the top of every page shows live work and plan progress. Open it and select an agent to go to its chat.
- **Your chats** lists conversations across all projects.

Open **Usage** for sessions, time, costs and tokens. **By agent** and **Latest sessions** show input tokens per step, the percentage of input served from cache and output tokens. Select a session to see those figures alongside its steps.

**By project** shows average input plus output tokens per finished session in the selected period. Cached input counts once. The average excludes sessions with missing readings and shows how many had both numbers. **Unknown** means the agent did not report a number or there was no step or input to divide by.

## Finding a setting

**Settings** starts with **General**, **Runs and limits**, **Task levels** and, when available, **Your account** and **Alerts**. Open **More** for the rest. The browser remembers if you left it open. Pages with errors and agents needing sign-in stay visible.

**Search settings** includes folded pages. Press **Enter** for the first match or **Escape** to clear. Use **Tab** to reach **More** or **More agents** and **Space** to expand it.

**Settings → Runs and limits → Save tokens** starts on. It shortens long tool results or reduces older chat history for [supported agents](agents.md#limits-and-costs). Turn it off to use their usual limits from the next session. All agents are asked to search first, keep output short and run focused tests before one final full suite.

Next to it, **Fresh start after a long break** (owners only, on by default, carried over in backups) starts a fresh Kimi or ChatGPT session in the same chat when a saved session is continued after over 30 minutes (Kimi) or 2 hours (ChatGPT) with over 120,000 context tokens. The agent gets its memory and recent messages, a quiet line in the chat explains the start, and Undo and restore points work as usual.

## Everyday work

The sidebar lists projects with their newest conversations first. A blue dot marks active work. A red dot signals that something needs attention. **New chat** starts a fresh conversation.

- **Chat** lets you send messages with **Enter** and follow work live. **Stop** ends the run safely. Check the result after each session.
- **Memory** contains the **Brief** (what to build), editable **Plan**, **Progress** (one note per session), notes, search and change history. Edit the brief or plan, or steer the agent in chat. Future sessions follow your changes.
- **Runs** lists dates, outcomes, costs and changed files. Select a session to open its conversation.
- **Setup** controls the name, folder, instructions, model, limits and schedule. Optional **Keep going** continues the plan when nothing is waiting. It starts off.
- **More project actions** at the top right offers **Open project folder** on desktop or **Download project files (ZIP)** on the web. **Open website** appears when available. **Move to sidebar folder** only reorganizes the list.

### Starting the next task

Continue the chat for follow-ups. For a separate task in the same code, use **New chat** in the existing project. Sessions with changes should leave a short progress entry with the key files, decision, tests, open points and next step.

Projects linked to the same GitHub repository share one note under **Memory → Notes** at `/memories/shared/map.md`. Each fresh chat gets this note and up to 24 file names changed since the saved commit. If the commit is unavailable, the agent sees a warning. Agents can correct the note and add useful file locations, commands, pitfalls and decisions within 6,000 characters. Editing or deleting it affects all projects for that repository. Other memory stays with each project.

### Queue messages or delete chats

Keep typing while an agent works. Messages wait above the composer. The agent gets one after each reply. **Edit** puts a message back in the box. **✕** removes it. After Stop or a failed session, press **Send** or **Send all** to release waiting messages.

To delete conversations, choose **Select chats** in the sidebar. Tick individual chats, whole projects or **Select all**, then **Delete**. Home also offers **Select** and **Delete all**.

### Checking a result

When files change, a card at the end of the chat shows the beginning of the reply. It highlights a closing question or decision when it detects one. Expand **More from the agent** for a longer reply. Click the file count to see names. Plain answers stay in chat. Older chats get the same view without another agent call.

When tests overlap, the card reports **the last test command to finish**.

| Label | Meaning |
| --- | --- |
| **Last tests passed** | The summary confirms a pass with no failures. |
| **Last tests failed** | That command failed. |
| **Tests ran, result not clear** | Subcrew could not confirm the outcome. |
| **No tests seen** | Subcrew found no test command. |

If the last result passed or was unclear, **· earlier tests failed** flags an earlier failure in that session. Later commands may cover different files. Open the steps to check what ran.

In the current chat, **Continue** sends “continue” without changing your draft. Clear queued messages first. If the agent needs a fresh chat, send a new message.

**Undo** needs a restore point and asks for confirmation. It restores the whole folder to its state before that session, reversing later changes too. Both actions are hidden for guests, in view-only chats and during active work.

## Master

Master is one chat that runs the others. It is off until an owner sets it up. On **Home**, press **Set up Master** under the short explanation. Medium work in **Settings → Task levels** must use a subscription agent (ChatGPT, Kimi or Antigravity). If medium work uses a paid agent, setup refuses and says why. Master gets a new empty app folder and the name **Master**. It has no schedule, no keep going and no GitHub repository, and you cannot turn those on for it. Deleting Master works as for any project. It removes its team records and never deletes the team's projects.

Write to Master in plain words. It gives each separate job to one agent and ends its turn. When an agent answers, fails, stops or gets stuck, Subcrew reports to Master's chat. Each report is one collapsed line that opens the agent's chat. Above the message box you see **2 working · 1 finished** and a **Stop all** button. **Stop all** stops Master and all working team agents after confirmation. Master is visible only to owners and on the desktop app. Members and demo guests cannot see it or write to it, even through the API. Master is also the first choice on Home's project picker, preselected once it exists.

What Master never does:

- It never writes or reads code itself.
- It never uses a paid agent, a paid stand-in or a paid level backup.
- It has no tools for deleting, undo, schedules, keep going, settings, accounts, publishing, merging or deploying. It asks you first about deleting, money, paid agents, settings, merging or going live.

Limits and rules:

- **Settings → Runs and limits → Master: jobs at the same time** (default 3, from 1 to 4) caps how many team jobs work or wait at once. This setting travels in backups; the Master project itself and its memory are left out of file backups, so press **Set up Master** again on a restored copy. Extra jobs wait on a list in Master's memory.
- Master never starts a job on a busy project, a project with other waiting messages, a picture project, Master itself or a project another account made. Follow-ups go in the job's own chat (`team_message`). `team_read` gives up to 6,000 characters of the last answer plus check, review, changed files and pull request. `team_stop` stops an agent and can close the job. Nothing is deleted.
- Reports are collected for 20 seconds and sent as one message. A job is reported only after its check command, automatic repair and review are over. Each answer is reported once, also across a restart. Writing to a team agent yourself is still possible while its job is open, and its next answer is reported too. A deleted team project's job closes and is reported as gone.
- After a failed Master session, held reports are released once more. If that fails too they stay and show under **Needs you**. After you press **Stop**, held reports wait for your next message.
- After 20 wake-ups by reports without a message from you in between, reports are kept but no longer wake Master. A short line in Master's chat and **Needs you** say so. The count survives a restart. Your next message sets it to 0 and delivers what waited.
- A Master session woken by reports sends no alert while a team job is still working. When none is working, owners get a normal **finished** chat alert. Master's failures alert as usual. Team agents' own sessions count as **automatic** alerts (off by default).

## Schedules and restarts

Scheduled sessions continue the current conversation. In **Scheduled tasks**, turn schedules on or off, use **Change schedule** to adjust an interval (for example, from 30 minutes to two hours), or press **Run now**.

**Keep Subcrew running for schedules.** On Windows, the first schedule prompts you to enable startup at login. Choose **Yes** to resume after restarting and signing in. Change this in Settings or the tray menu. A session missed while the computer was off runs once when Subcrew starts again.

Active requests resume after restart or deployment. The agent checks files and continues in the same chat with fresh step and time limits. Each request can resume automatically twice. Messages follow in order. MCP clients keep the same ticket. Shutdown allows agents 20 seconds to stop. Change this with `RUNNER_SHUTDOWN_GRACE_MS`.

See [limits, automatic handoffs and Keep going](agents.md#limits-and-costs).

## Run checks after a session

In the project's **Setup** tab, under the instructions, enter a **Check command** such as `npm test` and save. Leave it empty to switch checks off. Only an owner or a member who can edit the project can set it. Use a single line of up to 500 characters. Choose a trusted command without credentials. It runs in the project folder with the app user's permissions. Backups keep the command, but restoring leaves it off. Review the saved command in Setup before copying it into the empty field.

After a successful session that changed files, Subcrew runs the command at low priority while the agent is idle. Two projects can run checks at once. The project stays busy, new messages wait and **Stop** ends the check and its children. The time limit defaults to 30 minutes and can be changed in Settings. If the app restarts during a check, it retries the command once.

The result card shows **Checks passed** and the time taken, or **Checks failed** with a short, redacted excerpt. On failure the agent gets the exit code and up to 3,000 characters from failing lines and the end of the output. It can try two fixes per request in the same chat. A final failure triggers the usual failed-session alert. If the command cannot start or runs out of time, the card explains why and the agent gets no follow-up.

## Review risky changes

In **Setup → Review risky changes**, keep one path pattern per line. The starting list covers sign-in, permissions, payments and database changes. Empty the list to turn reviews off, or use **Restore the starting list**. After a successful session and a passing check command (when one is set), a ready subscription agent reviews matching changed files and uses some of that agent's usage. Paid agents never review.

The reviewer gets the request, changed paths and a bounded diff, without secret files. It may read but not change the project; any writes are restored and its answer is discarded. Findings go back once to the original agent, which must prove each one before fixing it and may skip wrong findings. No second review follows. Scheduled, Keep-going, stopped, failed, unchanged, review and repair sessions are not reviewed. Stop prevents the repair. A restart during review marks it as not run rather than repeating it.

The result card reports the reviewer and findings, or why no review ran. MCP replies add `review` (`passed`, `findings` or `not_run`), `review_count` and `review_note` as applicable. The ticket stays active through the repair, and a GitHub repair goes to the same branch and pull request.

## Alerts

Open **Settings → Alerts**. Nothing is sent until you enable a device or email.

1. On each device, choose **Turn on for this device** and allow notifications. Use the HTTPS web address or the desktop app on its own computer. On iPhone, first choose **Share → Add to Home Screen** in Safari and open that icon.
2. On the web, **Email alerts** need email configured and enabled by an Owner under **Sign-in and email**. Add your address under **Your account** and confirm with an emailed sign-in link. The main Owner can use **Confirm my email** under **Sign-in and email**.
3. Choose **Send a test alert**. Remove devices from any signed-in browser. Signing out removes that browser's alerts.

By default, alerts cover finished app chats, failures, stuck sessions, limits, sign-in problems and exhausted usage. Owners also hear about failed server releases and agent program updates. On a server, Owners also get **Server disk almost full** when less than 10 GB is free, and not again until free space has gone back above 12 GB. **Other work finished** adds schedules, Keep going, manual runs and connected apps. Members only hear about sessions they start. Guests get no alerts.

Nearby updates for a chat are grouped. Tap an alert or follow its email link to open the chat. The project name may appear on the lock screen. Message text, logs and folder paths stay private. Subcrew must be running to send alerts, even with the browser closed.

## Voice assistant

Tap the top-right microphone on any desktop or web page. Speak English or Turkish, or type in the panel. Try “Show me the projects that are running.” The assistant answers aloud with live captions. Tap again or say “stop” or “that’s all” to finish.

The assistant can read status and settings, inspect projects and open pages. It can change task levels, general settings and project options including agent, model, effort, limits, schedule, Keep going and sidebar folder. It can also create a project, send a message without waiting or reactivate a resting agent. Appearance changes apply to the current browser.

**Review proposals before confirming.** Check the card and spoken summary. Say “yes”, “do it” or “okay” to apply it. “Undo my last change” restores previous values except for creating projects and sending messages.

Handle credentials, sign-in and sign-out, project or file deletion, backup restore and project-file undo yourself. The assistant can open those pages.

Voice uses OpenAI Realtime (`gpt-realtime`, Marin voice). Save a key under **Settings → OpenAI API**. Without one, the panel links there and the text box explains the requirement. The server keeps the saved key. The browser receives a temporary credential.

Realtime counts toward the **OpenAI API monthly cap**. **Voice minutes per day** defaults to 30 and resets at midnight in the app’s time zone. Set it to zero to disable voice. The microphone tooltip and panel explain exhausted allowances.
