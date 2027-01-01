# Give Nodera's items to your agents

[Subcrew](../README.md) · [Using Subcrew](using-it.md)

Nodera is a separate app for planning work: projects with work items, their docs and their code. Connect it, and you can give an item there to an agent here. Nodera shows how far the agent is and what came out. Subcrew works the same with and without it.

## Connect it

1. In Nodera, the owner opens **Agents** and chooses **Connect Subcrew**. It shows an address and a key that starts with `ncrew_`.
2. In Subcrew, an owner opens **Settings → Nodera**, pastes both and chooses **Connect**.

On a server, a command does the second step. It reads the key from its input, so the key is in no command line and no log:

```sh
docker exec -i agent-runner node src/cli.js connect-nodera https://nodera.example.com < key.txt
```

When both run on the same server, Subcrew's container often can't open the server's own public address. Give `deploy/run.sh` the name of Nodera's site once. It restarts Subcrew, and later updates keep it:

```sh
LOCAL_SITES=nodera.example.com /opt/agent-runner/deploy/run.sh
```

Subcrew calls Nodera, never the other way round. So Nodera needs no key of Subcrew, and a Subcrew on your own computer can be connected too. **New key** in Nodera ends the old key at once.

## What happens with an item

1. Somebody gives an item to an agent in Nodera, by name or **Suggested**.
2. A few seconds later Subcrew has it. The agent gets the item with its comments, and the docs of that project, which are kept in the project's memory under `/memories/nodera/`. With a repository chosen in Nodera, it works on a branch of its own, as in every [GitHub project](../CLAUDE_CODE.md#github-projects).
3. Nodera shows the agent's latest message while it works.
4. At the end Nodera gets its report, how the tests did, how many files changed and the pull request. Nobody merges anything by itself.
5. A comment on the item goes to the same agent, in the same chat. **Stop** in Nodera ends the work.

When the agent has no usage left, another subscription takes over, as with all work here. If none can, the item waits, and Nodera says until when.

| In Nodera | In Subcrew |
| --- | --- |
| A project | One project for each agent that gets its items. Subcrew makes it with the first item. In Nodera's project settings you can choose one that you have. |
| An item | One chat |
| A comment for the agent | A message in that chat |

You can write in these chats too. Nodera only hears about the work that came from there.

## Which agents

Nodera's work goes to your subscriptions only: ChatGPT, Kimi and Antigravity. **Use paid agents too** under **Settings → Nodera** also lets it use the ones that cost money per use, with your usual limits. It is off at first, and then no paid agent takes over such work either.

Everyone who may change items in a project of Nodera can give work to your agents. Agents run commands on your computer or server, so connect only a Nodera whose people you trust.

## Disconnect

**Disconnect** in either app ends it. Chats, projects and pull requests stay. Work that an agent has at that moment goes on, and Nodera doesn't hear how it ends.

## If something is wrong

**Settings → Nodera** says how the last call went.

- **Nodera does not answer.** Subcrew tries again by itself, at least once a minute. Work here goes on, and Nodera hears of it later. Nothing is done twice. If both run on the same server, set `LOCAL_SITES` as [above](#connect-it).
- **Nodera does not know this key.** Somebody made a new key or disconnected Subcrew in Nodera. Connect it again.
- **The agent can't reach the repository.** Subcrew uses its own GitHub sign-in, under **Settings → GitHub**. It needs access to that repository.

For how the two apps talk, see [the developer's notes](runs.md#work-from-nodera).
