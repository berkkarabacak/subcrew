# Troubleshooting

[Subcrew](../README.md)

| Problem | What to do |
| --- | --- |
| The page says **"The app is not running"**, or there is no icon next to the clock | Double-click the **Claude Agent Runner** icon on the desktop (or `start.bat`). |
| The icon next to the clock has a **red dot** | Click it to open the app, which shows what needs your attention. (Right-clicking the icon lists it too.) |
| **This server has no internet connection.** | As an owner, open **Settings → More → Help and troubleshooting**. Check the internet connection on the computer running Subcrew and press **Check again**. |
| A session failed with **"API key was rejected"** | Settings → **Claude** → **Replace** → **Save**. Use **Test** to check the saved key. |
| OpenRouter rejected its key | Open **Settings → OpenRouter**, choose **Replace**, paste a working key and choose **Save**. |
| OpenAI API rejected its key | Check or replace the key under **Settings → OpenAI API**. |
| OpenAI API ran out of credit | Add credit to the OpenAI platform account. The app hands new work to another agent and checks the key again periodically. A plain rate limit is not treated as out of credit. |
| A session failed with a **billing** message | For Claude, check Billing in the Claude Console. For OpenRouter, add credit or check the key’s limit in OpenRouter. For OpenAI API, check the platform account’s credit. |
| OpenRouter could not find a provider that supports tools | Choose another OpenRouter model in the project’s **Setup** tab. |
| A Kimi session failed with **"not logged in"** or **"not installed"** | Settings → **Kimi** → **Sign in**. Use **Install Kimi Code CLI** first if it is missing. |
| A Kimi session failed with **"usage limit"** | Your Kimi subscription's usage window is used up. Another agent finishes the request if one is free. Otherwise it waits and starts by itself when Kimi is back. |
| A ChatGPT session failed with **"not signed in"** or **"not installed"** | Settings → **ChatGPT** → **Sign in**. Use **Install Codex CLI** first if it is missing. |
| A ChatGPT session failed with **"usage limit"** | Your ChatGPT plan's Codex limit is used up for now. Another agent finishes the request if one is free. Otherwise it waits and starts by itself when ChatGPT is back. |
| A project says its **folder was not found** | The folder was moved or not copied along. Open the project → **Setup** → **Browse…** to where it is now → **Save**. |
| You want to reverse file changes | In the chat, choose **Undo** under that session (older sessions: **Runs** tab → click the session). |
| `start.bat` shows an error | Check the internet connection and start it again. If it keeps failing, check `data\logs\setup.log`. Remove private details before sharing an excerpt with the person who gave you the app. |
| Anything else | Settings → **More** → **Help and troubleshooting** shows a health check, **Open log folder**, **Restart app** and **Shut down app**. |

### Checking the server’s internet connection

Only owners see this check. Opening Help or pressing **Check again** checks GitHub and each provider you’ve set up (ChatGPT, Kimi, Antigravity, Claude, OpenAI API and OpenRouter). The server sends the requests together over HTTPS, without credentials, and waits up to five seconds. It never repeats the check in the background.

**Reachable** means the service answered, even if it returned an error. It doesn’t confirm that your sign-in or key works. If only one service is **Not reachable**, check that service and whether the server’s network allows it. If none answers, Subcrew shows **This server has no internet connection.**

On Home, **Needs you** shows the same warning when a recent session failed with a connection error or got stuck reconnecting. Home uses the session record and makes no connection check. Open Help to check whether the server is back online.

For server problems see [the administrator guide](../deploy/HANDOVER.md#8-everyday). For a bug, [open an issue](https://github.com/berkkarabacak/subcrew/issues/new) with your version, operating system, steps and expected result. Remove personal data and credentials.
