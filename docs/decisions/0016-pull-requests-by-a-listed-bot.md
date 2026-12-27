# 0016. Pull requests by a listed bot

- Status: Accepted, for shadow mode
- Date: 2026-12-26

## Context

Hail works only on pull requests whose author is a listed person. In a repository where another bot opens most pull requests, that leaves Hail almost nothing to do. The person who started that bot is not the author the code host names, and a bot cannot be trusted like a person: its text can hold what somebody else wrote, and two bots can drive each other.

## Decision

A repository may list other bots in `trust.bot_authors`, by stable account id. The list is empty by default.

- **A person opts in each pull request.** Hail may work on a pull request by a listed bot only after a trusted person opted that one in. Who gave the opt-in is read from the code host, by id. A bot's label, request or command is none. A branch name asks no person, so it is none either.
- **The listing grants no role.** The bot cannot opt in, command, approve, hold, lift a hold or waive a rule. Its title, description, commit messages and comments stay untrusted, also after a person edited the description, and the configuration of its checkout is not used.
- **A foreign commit ends the opt-in.** Every commit of the pull request is linked only to the listed bot, or its exact id is in Hail's record of a push to that pull request. A name or an email never counts. Who pushed each change of the branch, from when it was created, is the listed bot, or Hail landing a recorded commit. Anything else ends the opt-in for as long as it stands. A code host that cannot list those changes leaves the opt-in unreadable.
- Only pull requests from the same repository, never a fork. Hail's own account cannot be listed.
- The limits per pull request count over all heads, so pushes of the other bot do not start them again.
- **Shadow mode only.** A worker does not start with a repository in live mode that lists a bot.

## Consequences

- Invariant 1 names a second kind of author. A person's opt-in for each pull request stays necessary.
- A commit's author and committer are what its maker wrote. Hail's own commit counts only when its exact id is in a record Hail wrote for that same pull request before the push: `fix-author` (the head, and every commit of that push when the row lists them; an older row without the list vouches for the head only), `update-push` or `resolve-push` (the merge commit). A row written in shadow mode vouches for nothing, because that commit was never pushed. A row whose push was refused or never sent matches nothing on the pull request. A record that cannot be read leaves consent unreadable, rather than treating the commit as foreign.
- Who pushed is read where the code host lists the changes of the branch, only after the commits themselves are acceptable, and only for a listed bot that already has an opt-in. From the newest creation of the branch up to the live head, each change follows the one before it, and each is by the listed bot or by Hail landing a recorded commit. Anyone else, a missing account, a merge the host recorded, any other kind, a gap, no creation, or a list cut off after 10 pages ends the opt-in (`foreign-commit`). A list that does not yet reach the head, or a head that moved while it was read, is unreadable for the moment and is asked again: a new entry can show up about half a second after the push. A renamed branch starts a new list with one creation at its head by whoever renamed it, so earlier pushes are not visible.
- GitHub lists those changes with `GET /repos/{owner}/{repo}/activity?ref=refs/heads/<branch>`, Contents read. Pages follow the `Link` header's `after` cursor. Without that permission the answer is 403 and consent stays unreadable. GitLab and the other hosts do not list this, so a listed bot's pull request there stays unreadable once an opt-in is present.
- Only the commits of the pull request itself are judged. A merge of the base brings the base's own commits with it, and those are not commits of the pull request. Hail merges locally and pushes, and records that merge commit before the push. An update the code host makes with its own call is not that record, so it stays foreign. A merge commit the host links only to the listed bot does not end the opt-in; one linked to a person does, unless Hail recorded that exact id.
- Reading the commits costs one more request, and the branch changes cost one or more, each time consent is read, only for a listed bot and only when an opt-in is there. A pull request with 250 commits or more is refused, because GitHub does not list more.
- This does not open live mode. A worker still does not start with a repository in live mode that lists a bot.
- A standing opt-in for a whole repository is not part of this. It would take away the human gate.
