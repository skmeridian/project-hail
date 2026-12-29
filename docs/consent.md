# Consent

Project Hail (HAIL: Human AI Loop) acts on a pull request only when a human has opted that pull request in and its author is on the installation's trusted-author allowlist, or the author is a bot listed in `trust.bot_authors` and a trusted person has opted that pull request in. This page describes how the opt-in is expressed on different code hosts and how Hail reads it.

**Status: pre-alpha.** The decision logic is in `src/pipeline/consent/`, and the handlers of `hail worker` ask it.

## The two checks

Every decision makes two checks, in this order:

1. **The author is one Hail may work for.** The author is on the allowlist, or is a bot listed in `trust.bot_authors`. If the author is neither, or cannot be read, the decision ends there and no opt-in signal is examined. A listed bot is not a trusted author for anything else.
2. **The pull request is opted in** under the configured consent policy. A listed bot's pull request needs a trusted person in every mode, including `branch`.

Both must hold. There is no global switch that opts every pull request in.

## Policies

A consent policy has one of four modes. One policy applies per repository.

| Mode       | A human opts in by                                   | Needs from the code host                  | Opts out by                          |
| ---------- | ---------------------------------------------------- | ----------------------------------------- | ------------------------------------ |
| `label`    | Adding the consent label (default `bot`)             | Labels, and a record of who added a label | Removing the label                   |
| `reviewer` | Requesting the bot account as a reviewer or assignee | Reviewer or assignee requests for the bot | Removing the bot from the request    |
| `command`  | Somebody who may opt in commenting `bot:on`          | Comments (every code host has them)       | The same people commenting `bot:off` |
| `branch`   | Naming the head branch to match a pattern            | Nothing                                   | Renaming is not possible; see below  |

The label and tag names are configurable. The defaults are the label `bot` and the tags `bot:on` and `bot:off`. The `on` tag gives consent only with `command`. With any other mode it does one thing: it lifts a stop by `bot:off`. While there is none, a comment that says it does nothing.

### `bot:off` works everywhere

Besides the way out in the table, a comment that says `bot:off` stops Hail on that pull request in every mode ([ADR 0013](decisions/0013-off-by-comment-is-a-full-stop.md)).

- **Who:** an account with the role that `consent.off` needs, `maintainer` by default ([authorization](authorization.md#what-each-role-may-do)). With `command`, a trusted author as well.
- **What stops:** everything, as if the label had been taken off: reviews, fixes, requests to outside reviewers and the merge. Hail's own entry comes out of the merge queue, and an agent at work is ended. A new commit does not lift the stop. Hail does not touch the label or the request.
- **The answer:** Hail posts one comment that says who stopped it and how to start it again. It posts none where the pull request was not opted in; the stop is recorded all the same.
- **Starting again:** a person who may opt pull requests in comments `bot:on`, or takes the label (or the review request) away and gives it again. Hail then starts afresh at the current commit. `bot:on` replaces no missing label or request. Hail has to see that a request is gone before it can see a new one, so wait a moment in between.
- **Which one counts:** the newer comment, whatever order the events arrive in. An `off` counts from its last edit, so editing a comment into `off` stops. An `on` counts from its creation, so to start again write a new comment. When both are of the same second, `off` counts. Editing the `off` away or deleting it lifts nothing. (With `command`, an `off` of a trusted author follows the rules [below](#command).)
- **When the role cannot be read,** Hail tries once more, and then the `off` counts. The answer says so.

### Accounts are identified by id

Every identity question consent asks is answered on the code host's **stable account id**, never on a login: is the author on the allowlist, is this the bot's own account, may this account opt a pull request in, is the person who gave a command still trusted. A login can be renamed and then registered again by someone else; an id cannot.

- An account the code host reports without an id is not trusted and is not recognised as anybody.
- An allowlist entry without an id matches nobody.
- The bot's own account id must be configured. Where a policy has to recognise the bot (`label`, `reviewer`, `command`) and no id is configured, there is no consent (`policy-invalid`); Hail does not assume that nobody is the bot.

### Who applied the label

Under `label`, the label is not consent just by being there. On most code hosts anyone with triage rights, an automation or another bot can add a label, so Hail asks the code host who applied the consent label and decides on that account:

- the account must be allowed to opt a pull request in **now** (the installation's role check, by the code host's stable account id; where no role check is configured, the account's id must be on the trusted-author allowlist; a login is never consulted either way). With `authz.forge_permission.enabled`, an account with `maintain` or `admin` on the repository may do so too, read live ([authorization.md](authorization.md));
- the bot's own account never opts a pull request in, so a label the bot added itself is not consent;
- if the code host names nobody, the label is not consent;
- if the answer cannot be read (an error, a rate limit, an event list that could not be read whole), there is no consent.

The account is identified by the code host, on every consent read, never by the event that reported the label. A code host that cannot say who applied a label cannot support `label` consent, and the configuration is refused at startup.

The read is `EditHistory.labelAppliedBy`, and the GitHub adapter implements it. Where an adapter does not, `label` consent grants nothing.

### Default policy

When configuration names no policy, Hail picks one from what the code host can do:

1. `label`, where pull requests can carry labels;
2. otherwise `reviewer`, where the bot account can be requested;
3. otherwise `command`.

`branch` is never chosen by default, because it opts pull requests in without a separate act for each one.

A configured policy that the code host cannot support (for example `label` on a host without pull request labels) is refused at startup with a plain message.

### `label`

The pull request carries the configured label. The match is exact and case-sensitive: `Bot` does not satisfy `bot`.

### `reviewer`

The bot's own account, recognised by its account id, appears among the pull request's requested reviewers (or assignees, where the code host has no reviewer concept). Requests to other accounts do not count, whatever they are called.

Some code hosts drop an account from the requested list once it submits a review. On such a host this policy would withdraw consent after the bot's first review, so the adapter for that host must report the bot through a signal that persists, or the installation should use another policy. Each adapter's documentation states which signal it reads.

### `command`

A trusted author posts a comment with the `on` tag. A later comment with the `off` tag from a trusted author withdraws it.

- With `authz.forge_permission.enabled`, an account with `maintain` or `admin` on the repository counts as a trusted author for these two tags, for as long as it has that access ([authorization.md](authorization.md)). As the last editor of somebody else's comment it counts only when it wrote one of these tags on the pull request itself.
- A tag counts only when it opens a line of prose. A tag mid-sentence, in a `>` quote or inside a fenced code block is not a command.
- Only comments by trusted authors count. A comment by anyone else is data, whatever it says, and that includes `bot:on`. The one exception is `bot:off` from an account with the role for it, which [stops Hail everywhere](#botoff-works-everywhere).
- The bot's own comments are never commands.
- A comment that contains both tags means `off`, and so do an `on` and an `off` of the same second.
- Comments are read as they are now. A trusted person who edits the tag out of a comment withdraws that command. When that gives consent back, Hail starts again at the current head.
- **An `on` that did not count after an `off` is not answered on the pull request.** [`hail status`](ask-hail.md) says why. An `on` of an account that may not opt in at all is left out where consent is given by command.
- **`on` counts only from a text that is surely a trusted person's.** Everybody with write access can edit or hide somebody else's comment. So the comment must be shown, and either unchanged or last changed by a trusted account, by id. If not, it gives no consent, and the log event `consent.on-refused` says why: `hidden`, `editor-not-trusted` or `editor-unknown`. The remedy is a new comment.
- **`off` counts from any comment of a trusted author,** also a changed or hidden one. Once Hail has recorded an `off`, only a newer `on` ends it, or a trusted person who edits the tag out. Deleting the comment, or an edit by somebody else, does not (`consent.off-kept` in the log).
- Hiding a comment sends no event. Hail notices it when the next comment on the pull request arrives.

Whether a changed `on` can count depends on what the code host tells Hail:

| Code host       | A changed `on` comment                                         |
| --------------- | -------------------------------------------------------------- |
| GitHub          | Counts when a trusted account changed it last                  |
| GitLab          | Never counts: the API that Hail reads does not name the editor |
| Gitea, Forgejo  | Never counts: the API does not name the editor                 |
| Bitbucket Cloud | Never counts: the API does not name the editor                 |
| Azure DevOps    | Never counts: the API does not name the editor                 |

- The person who opted in must still be trusted when consent is checked. The stored state keeps their account id (and their login, for readers only); removing that account from the allowlist withdraws the consent it gave, and a stored state without an account id grants nothing.

The current state is stored by Hail, one row per pull request, so checking it does not mean re-reading every comment. It is recomputed from the full comment list whenever a comment on the pull request is created, edited or deleted. The row is marked stale before the comments are read and the mark is cleared only when the new state is written; a stale row reads as "no consent". If the refresh fails half-way, consent stays closed until a later refresh succeeds.

Long after a pull request was closed, Hail forgets this row and most of what it knew about it. What that means for one that is opened again stands in [Closed pull requests](cleanup.md#closed-pull-requests).

Limit: where a code host lets people other than the author edit a comment, such a person could edit a tag into a trusted author's comment. That requires write permission on the repository, which is already beyond what this policy defends against.

### `branch`

The head branch name matches a pattern. Patterns are a small glob, matched against the whole name, case-sensitive:

| Pattern element | Matches                                      |
| --------------- | -------------------------------------------- |
| `*`             | any run of characters except `/`             |
| `**`            | any run of characters, including `/`         |
| `?`             | one character except `/`                     |
| anything else   | itself (`.`, `+`, `[` and so on are literal) |

For example `hail/*` matches `hail/widget` but not `hail/a/b` or `feature/hail/widget`.

A pattern that is empty, contains whitespace, is longer than 200 characters or has more than eight wildcards is refused at startup. Branch names longer than 255 characters never match.

This is the weakest policy: the opt-in is a naming convention, and on an open pull request only a comment with [`bot:off`](#botoff-works-everywhere) or closing it takes it back. The author allowlist still applies. Prefer one of the other policies where the code host allows it. A pull request by a listed bot is never opted in by a branch name: a branch name asks no person, and that pull request needs one.

## Pull requests opened by a listed bot

`trust.bot_authors` lists other bots by stable account id. An empty list changes nothing. A pull request opened by a listed bot may be worked on, in shadow mode, only when a trusted person opts that pull request in. The listing does nothing else.

- The account holds no role. It cannot opt a pull request in, give a command, approve, hold or lift a hold, waive a rule, or have its title, body, commit messages or comments trusted. When a person edits the body, lines the bot brought in stay untrusted.
- The opt-in is read from the code host with the id of who gave it: who added the label, who requested the bot as a reviewer, or who wrote the command. A label or request from a bot, from the listed bot itself, or from an account the host does not identify, is not an opt-in.
- The head has to be in the same repository. A fork is not opted in.
- The opt-in stays while the listed bot pushes more commits that the host links only to that bot. A commit linked to any other account, or to none, means the opt-in does not count (`foreign-commit`), unless that commit's exact id is in Hail's record of a push to this pull request. A name or an email never counts. A commit that is still on the pull request is not cleared by a later opt-in. Putting the opt-in label back does not start Hail while that commit is there. The record of a closed pull request goes with the rest of its history after the retention time, so when it is reopened later, Hail's own commits count as somebody else's.
- Hail's record is written before the push. `fix-author` names the head and, when the row lists them, every commit that push brings; an older row without that list vouches for the head only. `update-push` and `resolve-push` name the merge commit. The record has to be for this pull request. A row written in shadow mode vouches for nothing, because that commit was never pushed. A row whose push was refused or never sent matches nothing here. A record that cannot be read leaves consent unreadable.
- Who pushed is read as well, and only after the commits are acceptable. From the newest creation of the branch up to the live head, the changes have to follow one another, and each is by the listed bot or by Hail landing a recorded commit. Anyone else, a missing account, a merge the host recorded, any other kind, a gap, no record of the branch being created, or a list cut off after 10 pages ends the opt-in, each with its own sentence. A list that does not yet reach the head, or a head that moved while it was read, is unreadable for the moment and is asked again: a new entry can show up about half a second after the push. It is not judged foreign. A push by somebody else stays in that list, also after the commit is gone: only a new branch by the listed bot starts afresh. A renamed branch starts a new list with one creation at its head by whoever renamed it, so earlier pushes are not visible then.
- A code host that cannot list those changes leaves the opt-in unreadable. GitHub can (`GET /repos/{owner}/{repo}/activity`, Contents read; pages follow the `Link` header). GitLab and the others do not. Only commits of the pull request itself are judged, so a merge of the base does not put the base's own commits on trial. Hail merges locally and records the merge commit. An update made by the code host's own call is not that record.

The commits, and then the branch changes, are read when consent is read, and only when the author is a listed bot and an opt-in signal is present. That is one request for the commits and one or more for the branch changes, and only then. A pull request with 250 commits or more is refused, because GitHub does not list more. None of this opens live mode: a worker still does not start while a repository in live mode lists a bot.

## Pull requests that Hail built

A pull request that Hail opened for an issue stands on the opt-in of the person who opted the issue in, as long as that person may still do so. The label that Hail sets on it counts as nobody's word, but it has to be there: take it off, or write `bot:off`, and Hail stops. A person who sets it again opts the pull request in themselves.

- The branch may be changed by Hail, and by people who may opt pull requests in. "Update branch" on the code host counts as a change by the person who pressed it.
- When anybody else changes the branch, Hail stops there and says so in one comment, which names the commit and the account. It does so for a build that has ended as well, as long as the pull request is open. To accept the change, look at it, then take the label off and set it again (in `command` mode, write `bot:on`). That covers the branch up to the commit in the comment. What was pushed after that commit needs a look of its own.
- Closing the issue or taking its label off does not stop the pull request.
- When the build has ended, for example because the pull request was closed, the opt-in of the issue ends with it. Hail goes on when the pull request is opened again within 14 days. After that, or when it was part of a split that has ended, a person has to set the label on the pull request.
- When a split ended because one of its parts was closed, and that part is opened again and merged, the part is done and the split stays ended. Set the label on the parent issue again to go on with the rest.

The configuration in the checkout is not used for such a pull request, and Hail's account has no role on it. See [ADR 0021](decisions/0021-consent-on-a-pull-request-hail-built.md).

## Reading consent

- **Fresh, every time.** Consent is read from the code host (and, for `command`, from Hail's store) immediately before each side effect. It is never taken from a webhook payload and never cached between side effects. A label removed a moment ago stops the next comment, push or merge.
- **While an agent runs, too.** Hail looks every 10 seconds whether an event came in after which consent may be gone, and then reads consent. Without an event it reads consent every 5 minutes, because an event can get lost. Each time it reads the comments again too, for a `bot:off`. A read that fails is repeated a minute later. An `off` ends the agent at once; a missing label, request or `on` ends it when it is still missing at the next look, 10 seconds later. The agent is ended with everything it started, and its result does not count. The same holds for the check commands of a fix. An agent also ends when its pull request was merged or closed: Hail looks when that event came in, and every 5 minutes without one. A comment that is under way is never cut off. A push is inspected first, which can take minutes, and consent, an unhandled `off` and the holds are read once more directly before the commits leave: a stop, or a read that fails, sends nothing. Consent and an unhandled `off` are read in the same way directly before a comment or an answer in a review thread leaves, and before an agent starts: an `off` that nobody has acted on ends the step and is answered then, also when its event never arrives. A read that fails sends nothing, and the job comes back. A withdrawal that arrives after a request has left is seen by the next read. What it used is counted. While consent cannot be read the agent goes on, because nothing is written without reading consent again. Only when such an event came in and could not be checked for 5 minutes is the agent ended; its job goes back to the queue and nothing is posted.
- **Three writes are allowed without it.** Two only take back something Hail did: Hail takes its own entry out of a merge queue when consent ends ([ADR 0010](decisions/0010-leaving-the-merge-queue-after-a-stop.md)). And it sets its own check on a queue's commit from success back to pending when a hold, an `off` in a comment, a person's request for changes, an open review thread or the kill switch is in the way, or when its check is no success any more for a pull request ahead in the queue ([ADR 0011](decisions/0011-taking-back-the-check-on-a-queue-commit.md)). The third is the one answer to a `bot:off` ([ADR 0013](decisions/0013-off-by-comment-is-a-full-stop.md)).
- **Removing the label does not stop a merge that a person queued.** It only makes Hail leave the pull request alone. To stop such a merge, use a hold, comment `bot:off`, request changes, or take the pull request out of the queue. A hold and `bot:off` work after the label is gone too, where the queue waits for [Hail's own check](checks.md#in-a-merge-queue): Hail takes its success back.
- **Fail closed.** If anything needed for the decision cannot be read, the answer is "no consent". That covers a code-host error, a rate limit, a list that could not be read whole, a store error, a stale `command` row, a policy that cannot be evaluated and a mode Hail does not know.
- **A rate limit is still "not now".** The decision records it separately from other failures, with the reset time when the code host states one, so the job can be re-queued instead of being treated as a refusal.

A decision carries a reason code:

| Reason             | Meaning                                                                                                                                      |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `granted`          | The opt-in was observed and Hail may work for this author                                                                                    |
| `author-untrusted` | The author is not on the allowlist                                                                                                           |
| `not-opted-in`     | The policy's signal is absent                                                                                                                |
| `foreign-commit`   | The pull request is by a listed bot or built by Hail and has an opt-in, and a commit or a change of the branch is not one that opt-in allows |
| `opted-out`        | A comment says `bot:off`, and no later opt-in answered it                                                                                    |
| `unreadable`       | A needed fact could not be read                                                                                                              |
| `rate-limited`     | A needed fact could not be read because of a rate limit                                                                                      |
| `policy-invalid`   | The policy cannot be evaluated (empty label, bad pattern, unknown mode)                                                                      |

Only `granted` permits a side effect.

## Capability table

At startup Hail is designed to print, per configured code host, what the host can do and what Hail does where a capability is missing, for example:

```
forge  kind   capability  value  fallback
-----  -----  ----------  -----  ----------------------------------------------
main   gitea  labels      no     consent by reviewer request, command or branch
```

Every capability is listed, so a missing one is never hidden. The table contains configuration keys and capability values only.
