# Ask Hail

`hail status` says how the pull requests stand: who must act, why, since when, and what a person can write to move them. You can type it, and your own AI assistant can run it for you. It reads Hail's database, changes nothing and asks no code host.

```sh
hail status                                # all open pull requests, those that need somebody first
hail status octo-org/widgets#12            # one of them, also a closed one
hail status --repo octo-org/widgets --json # for scripts and assistants
```

```
octo-org/widgets#12: a maintainer must act. The pull request changes more files than the limit allows.
Since 2031-03-04 06:31 UTC (1 h 29 min). To move it, comment on the pull request: bot:extend
```

## What an answer means

- **"It looks like this"** (`certainty: assumption` in JSON) is a guess from what is stored, for example a worker without a sign of life. Everything else is a stored fact.
- **"The older commit"** (`forThisHead: false`): a review or a condition that says nothing about the present commit.
- **"Not known"** lists what Hail cannot tell. Hail learns of a new commit from an event or a poll, so the code host can be ahead.
- **Merged** is said only when Hail recorded its own merge, or when polling saw it. Otherwise a closed pull request is only "closed".
- **Shadow mode:** Hail changed nothing on the code host.
- An idle worker leaves no trace, so `worker` is `unknown` when none is at work.
- **The words of a command**, such as `bot:retry`, are those of your configuration when `hail status` finds it (`--config <file>`, `HAIL_CONFIG`, `HAIL_CONFIG_FILE`, or `hail.config.yaml` where you are). It reads nothing else from that file. Without one they are the defaults, and the answer says so. In this version `bot:retry` is the only one of them that can be renamed; `bot:extend`, `bot:unhold` and `bot:clear-review` are fixed.

## Give an assistant an account that can only read

Whoever has `HAIL_DATABASE_URL` is an operator (see [authorization.md](authorization.md)). An assistant that can run commands could use it for anything, whatever its instructions say. Give it the reader account instead:

1. An administrator runs [`deploy/postgres/reader.sql`](../deploy/postgres/reader.sql) once, in the schema that holds Hail's tables, and again after an update of Hail.
2. They make a login for each reader: `CREATE ROLE status_alice LOGIN PASSWORD '...' IN ROLE hail_reader;`
3. The assistant's environment gets `HAIL_READ_DATABASE_URL`, and **not** `HAIL_DATABASE_URL`.

The account sees views without payloads, errors, patches, prompts, comments, findings and names of people. Postgres refuses it everything else. Reason codes pass only when they are on the closed list in the file; any other word becomes empty, and the answer says that the reason is not known. External reviewers all appear as `external`, and only the newest verdict among them is shown. It sees all repositories of the installation.

The views hold on to the columns they read. When a later `hail migrate` is refused because of that, an administrator runs `DROP SCHEMA hail_read CASCADE`, migrates, and runs the file again.

Without `HAIL_READ_DATABASE_URL`, `hail status` uses `HAIL_DATABASE_URL` and says so each time.

What an assistant reads goes to its vendor: names of repositories, numbers of pull requests, commits, times, names of reviewers and Hail's own sentences.

## Teach an assistant

[`skills/hail-status`](../skills/hail-status/SKILL.md) is a skill in the open Agent Skills format: a file that tells an assistant to run `hail status` and how to read it. Copy the folder:

| Assistant   | For you             | For one repository |
| ----------- | ------------------- | ------------------ |
| Claude Code | `~/.claude/skills/` | `.claude/skills/`  |
| Codex       | `~/.agents/skills/` | `.agents/skills/`  |
| Grok Build  | `~/.agents/skills/` | `.agents/skills/`  |

Then ask, for example, "Where are we with the pull requests in Hail?" or "Why has octo-org/widgets#12 not merged?".

Tried once by hand on Linux on 2026-12-25, with the skill in the repository and an invented database: Claude Code 2.1.358, codex-cli 0.180.0 and Grok 1.0.116. Codex runs commands in a sandbox without a network, so it needs `sandbox_workspace_write.network_access = true` to reach the database.

The skill tells the assistant to show commands and never to run them. That is an instruction and no protection; the reader account is the protection.
