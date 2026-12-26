# 0016. Pull requests by a listed bot

- Status: Accepted, for shadow mode
- Date: 2026-12-26

## Context

Hail works only on pull requests whose author is a listed person. In a repository where another bot opens most pull requests, that leaves Hail almost nothing to do. The person who started that bot is not the author the code host names, and a bot cannot be trusted like a person: its text can hold what somebody else wrote, and two bots can drive each other.

## Decision

A repository may list other bots in `trust.bot_authors`, by stable account id. The list is empty by default.

- **A person opts in each pull request.** Hail may work on a pull request by a listed bot only after a trusted person opted that one in. Who gave the opt-in is read from the code host, by id. A bot's label, request or command is none. A branch name asks no person, so it is none either.
- **The listing grants no role.** The bot cannot opt in, command, approve, hold, lift a hold or waive a rule. Its title, description, commit messages and comments stay untrusted, also after a person edited the description, and the configuration of its checkout is not used.
- **A foreign commit ends the opt-in.** Every commit of the pull request has to be linked to the listed bot and to nobody else. One that is linked to another account, or to none, ends the opt-in as long as it is on the pull request.
- Only pull requests from the same repository, never a fork. Hail's own account cannot be listed.
- The limits per pull request count over all heads, so pushes of the other bot do not start them again.
- **Shadow mode only.** A worker does not start with a repository in live mode that lists a bot.

## Consequences

- Invariant 1 names a second kind of author. A person's opt-in for each pull request stays necessary.
- A commit's author and committer are what its maker wrote. A commit that somebody else pushed in the bot's name is not noticed. Before live mode is opened for listed bots, Hail has to read who pushed each change of the branch as well, where the code host lists that, and refuse where it does not.
- A commit by Hail itself is a foreign one too. For live mode it is to be recognised by its exact id in Hail's own record of pushes to that pull request, written before the push, and never by an account. A merge of the base branch that Hail makes goes into the same record. A merge of the base by the listed bot does not end the opt-in; one by a person does. None of this is built yet.
- Reading the commits costs one more request each time consent is read, only for a listed bot and only when an opt-in is there. A pull request with 250 commits or more is refused, because GitHub does not list more.
- A standing opt-in for a whole repository is not part of this. It would take away the human gate.
