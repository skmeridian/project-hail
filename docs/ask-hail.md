# Ask Hail

`hail status` says how the pull requests stand, and the issues that Hail plans and builds: who must act, why, since when, and what a person can write to move them. You can type it, and your own AI assistant can run it for you. It reads Hail's database, changes nothing and asks no code host.

```sh
hail status                                # pull requests and issues, those that need somebody first
hail status octo-org/widgets#12            # one pull request or issue, also a closed one
hail status --repo octo-org/widgets --json # for scripts and assistants
```

The list holds the open pull requests, the unfinished issues, and the issues that stopped in the last seven days. The place of an issue in the line is not shown yet.

```
octo-org/widgets#12: a maintainer must act. The pull request changes more files than the limit allows.
Since 2031-03-04 06:31 UTC (1 h 29 min). To move it, comment on the pull request: bot:extend
```

## What an answer means

- **"It looks like this"** (`certainty: assumption` in JSON) is a guess from what is stored, for example a worker without a sign of life. Everything else is a stored fact.
- **"The older commit"** (`forThisHead: false`): a review or a condition that says nothing about the present commit.
- **"Not known"** lists what Hail cannot tell. Hail learns of a new commit from an event or a poll, so the code host can be ahead.
- **Merged** is said only when Hail recorded its own merge, or when polling saw it. Otherwise a closed pull request is only "closed".
- **Off** means that a person switched Hail off there with a comment (`bot:off`) and nobody opted in since. It stays in the list until the pull request is closed. When Hail does not know the time or the account, "Not known" says so; it never names the account. When a later `bot:on` did not count, the answer says why ("Since then", `refusedOn` in JSON); Hail writes nothing about it on the pull request. The first line says how many have been off for longer than [`notices.stop_reminder`](configuration.md) (`offForLong` in JSON, null when that is `0`); without a configuration that is three days.
- **Shadow mode:** Hail changed nothing on the code host.
- **"The agent now"** (`doing`) says which tool the AI agent waits for and since when, or how long it gave no sign. A long tool call is work; the agent looks stuck only after the silence limit of its run. Hail names only tools it knows; any other is `other`.
- **The worker** is `running`, `stopped` (it ended cleanly, which is normal between scheduled runs), `lost` (it fell silent without stopping) or `unknown` (none has signed in). A worker counts as running until it gave no sign for 5 minutes. Running does not mean that it takes new work.
- **The words of a command**, such as `bot:retry`, are those of your configuration when `hail status` finds it (`--config <file>`, `HAIL_CONFIG`, `HAIL_CONFIG_FILE`, or `hail.config.yaml` where you are). It reads nothing else from that file. Without one they are the defaults, and the answer says so.

## Give an assistant an account that can only read

Whoever has `HAIL_DATABASE_URL` is an operator (see [authorization.md](authorization.md)). An assistant that can run commands could use it for anything, whatever its instructions say. Give it the reader account instead:

1. An administrator runs [`deploy/postgres/reader.sql`](../deploy/postgres/reader.sql) once, in the schema that holds Hail's tables, and again after an update of Hail.
2. They make a login for each reader: `CREATE ROLE status_alice LOGIN PASSWORD '...' IN ROLE hail_reader;`
3. The assistant's environment gets `HAIL_READ_DATABASE_URL`, and **not** `HAIL_DATABASE_URL`.

The account sees views without payloads, errors, patches, prompts, comments, findings and names of people. Postgres refuses it everything else. Reason codes pass only when they are on the closed list in the file; any other word becomes empty, and the answer says that the reason is not known. Names of tools have such a list too. External reviewers all appear as `external`, and only the newest verdict among them is shown. It sees all repositories of the installation.

**After each update of Hail** an administrator runs `hail migrate` and then the same file again. Until then, `hail status` with this account can stop with `status failed (error 42703)`, because a view lacks a column that the new version asks for, or it does not know a new reason and says so.

The views hold on to the columns they read. When a later `hail migrate` is refused because of that, an administrator runs `DROP SCHEMA hail_read CASCADE`, migrates, and runs the file again.

Without `HAIL_READ_DATABASE_URL`, `hail status` uses `HAIL_DATABASE_URL` and says so each time.

What an assistant reads goes to its vendor: names of repositories, numbers of pull requests, commits, times, names of reviewers, names of the tools an agent uses and Hail's own sentences.

## Teach an assistant

### In any AI: copy the text

Sign in to Hail's status site and choose **Copy for my AI** on the start page, or on one issue or pull request. Paste the read-only text into any AI and ask your question. It says when it was read, names first what needs a person, and holds no command, because your AI may be connected to tools that can act. When the last report is too old, it only says that nobody knows how things stand now.

[`skills/hail-status`](../skills/hail-status/SKILL.md) is a skill in the open Agent Skills format: a file that tells an assistant to run `hail status` and how to read it. Copy the folder:

| Assistant                                      | For you                                    | For one repository                     |
| ---------------------------------------------- | ------------------------------------------ | -------------------------------------- |
| Claude Code                                    | `~/.claude/skills/`                        | `.claude/skills/`                      |
| Codex                                          | `~/.agents/skills/`                        | `.agents/skills/`                      |
| Grok Build                                     | `~/.agents/skills/`                        | `.agents/skills/`                      |
| Gemini CLI (from its documentation, not tried) | `~/.gemini/skills/` or `~/.agents/skills/` | `.gemini/skills/` or `.agents/skills/` |

Then ask, for example, "Where are we with the pull requests in Hail?" or "Why has octo-org/widgets#12 not merged?".

Tried once by hand on Linux on 2026-12-25, with the skill in the repository and an invented database: Claude Code 2.1.358, codex-cli 0.180.0 and Grok 1.0.116. Codex runs commands in a sandbox without a network, so it needs `sandbox_workspace_write.network_access = true` to reach the database.

The fields `doing` and `worker` were tried on 2026-12-26 in the same way: Claude Code and Codex read them correctly. Grok gave no answer within the time limit of the trial (at most 165 seconds), so they are not confirmed for it.

### Why a skill and not an MCP server

This is a choice. Hail has no MCP server today.

- A skill is one text file, and `hail status` is an ordinary command. Nothing runs all the time and no port is open.
- It works with any assistant that can run commands. One that does not read skills can be given the text of the file.
- An assistant without a shell, such as a chat app on a phone, cannot use the skill. Those apps connect only to a remote server, through a connector (MCP underneath). Hail does not offer that yet.

### What the skill does not protect

The skill tells the assistant to show commands and never to run them. That is an instruction and no protection; the reader account is the protection.
