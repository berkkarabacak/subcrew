# Backups, moving and sharing

[Subcrew](../README.md)

| Goal | Use |
| --- | --- |
| Transfer projects between desktop and server | [Backup ZIP](#back-up-or-move-to-the-web-version) |
| Keep the full history and local settings on a new Windows computer | [Copy the app folder](#moving-the-app-to-another-computer) |
| Give someone an independent Windows installation | [Share a copy](#share-a-copy) |

## Back up, or move to the web version

**Settings → More → Backup and restore** creates one ZIP with settings and all projects. It includes each brief, standing task, agent, model, limits, schedule and memory. You can move projects in either direction between desktop and web.

### Download

1. Choose **Download backup**. Select **Include project files** to take the folders too. Git history in `.git` stays. The agent reinstalls dependencies in `node_modules`.
2. Copy larger folders separately. The limit is 2 GB of project files and 200,000 entries. The download message and restore report name skipped links and files that were in use or unreadable.
3. Keep the ZIP private. Project files and memory may contain sensitive information.

The app leaves out saved Claude, OpenRouter and OpenAI API keys, the app password, connected app grants, script tokens, agent logins and conversations. Each restored project starts a fresh session with its memory.

For GitHub projects, the ZIP keeps the repository and base branch, plus one copy of the current shared note and its checked commit per repository. Restore preserves any local version of the note. Earlier versions stay in the original app. The separate Markdown import and export cover project memory only. Restore the clone with its `.git` folder and add the GitHub token again before working on it.

### Restore

1. In the destination app, choose **Settings → More → Backup and restore → Restore from a backup**. Choose the file and press **Restore**. A slow upload can continue as long as data keeps arriving.
2. On desktop choose the destination or accept the app’s `projects` folder. The server uses its own projects folder. Each project gets a new folder. Existing folders are left alone.
3. Check the report for restored names and numbers, skipped projects and reasons, changed settings and remaining setup.
4. Sign in to agents again as needed. Restored schedules start off. Re-enable them under **Scheduled tasks**. **Keep going** also starts off. The report lists projects that previously used it.

A name already present at the destination is skipped. Projects sharing a name within the ZIP can all come over. A project keeps its number if it is above the highest number issued at the destination. Otherwise the report gives its new number. Even deleted numbers aren't reused, so “project 5” stays unambiguous in one installation.

The backup’s run defaults and monthly caps replace the destination values. Port, *Start with Windows* and tray icon preferences stay local.

## Moving the app to another computer

The Windows app folder includes settings, API keys, project memory, run history and folders inside `projects`. Transfer it privately.

1. Open **Settings → More → Move to another computer → Open app folder**. Check the list of projects stored elsewhere, such as Documents. Copy those separately or use **Move into the app folder** here or in the project's **Setup** tab.
2. Choose **Settings → More → Help and troubleshooting → Shut down app** so everything is saved. Copy the whole app folder by USB or over a trusted network.
3. Double-click `start.bat` in the copy. It adds a desktop shortcut. It downloads Git only if neither the computer nor the copy has it. Automatic Windows startup carries over if enabled.
4. Kimi Code CLI is installed per computer. Under **Settings → Kimi**, install the CLI and sign in. The reminder stays until setup is complete. For ChatGPT use **Settings → ChatGPT → Install Codex CLI**. The sign-in travels with the folder. Sign in again if asked.

A project’s first session at its new location starts fresh because the previous session remembers the old path. Project memory carries over. A second copy on the same computer runs independently and leaves the original shortcut and startup entry alone.

## Where things are stored

Look in the Windows app folder beside `start.bat`. If you launched from OneDrive, Subcrew installs in `%LOCALAPPDATA%\Claude Agent Runner` to avoid database damage from syncing. The desktop shortcut opens that copy. Check Settings for the active folder before moving it.

| Location | Contents |
| --- | --- |
| `projects` | Default folder for new projects |
| `data\app.db` | Settings, Claude key, projects, run history and agent memory. The last seven daily copies are in `data\db-backups`. |
| `data\backups` | Project restore points |
| `data\logs` | Troubleshooting logs |
| `data\codex` | Private ChatGPT login and Codex sessions |
| `data\antigravity` | Main account settings and sessions. Linux servers also keep the sign-in and recovery copy here. |
| `data\openrouter.key` | OpenRouter key, excluded from database and exported backups |
| `data\openai.key`, `data\codex-api` | OpenAI key, separate login and sessions. Excluded from backups and share copies. |
| `runtime` | Private Node.js and Git downloads when needed |

Keep all of these folders private. To uninstall, save anything you need, shut down through **Help and troubleshooting**, then delete the app folder and desktop icon.

## Share a copy

**A share ZIP can contain your Claude API key.** Anyone with it can spend against your Anthropic account. For a key-free copy, clear **Include my Claude API key** or use **Code → Download ZIP** on GitHub. Recipients can add their own keys in Settings.

1. Choose **Settings → More → Share the app**. If sharing your key, check the monthly Claude limit for the other computer ($20 by default). Each computer counts its own spending. Set an overall limit in **Claude Console → Settings → Limits**.
2. Choose **Create the ZIP file**. The app saves `Claude Agent Runner.zip` on your Desktop. Your projects, history and personal settings stay behind.
3. Transfer privately by USB or direct message. Never publish a key or upload it to the public repository. An exposed key can be blocked within minutes, interrupting every computer using it.
4. On the other computer, [unblock and extract the ZIP](using-it.md#start-on-windows), then double-click `start.bat`. See `START HERE.txt` inside. Claude works immediately if its key was included.
5. For Kimi, ChatGPT or Antigravity, install the CLI if needed and sign in under **Settings**. Each account's usage limits apply. Each Antigravity user needs their own Google account.
