# Consent

Project Hail (HAIL: Human AI Loop) acts on a pull request only when a human has opted that pull request in and its author is on the installation's trusted-author allowlist. This page describes how the opt-in is expressed on different code hosts and how Hail reads it.

**Status: pre-alpha.** The decision logic in `src/pipeline/consent/` is implemented and tested. It is not yet wired into job handlers or the CLI, though the Postgres store for `command` consent exists (`src/pipeline/stores`).

## The two checks

Every decision makes two checks, in this order:

1. **The author is trusted.** The pull request's author must be on the allowlist. If the author is not trusted, or cannot be read, the decision ends there and no opt-in signal is examined.
2. **The pull request is opted in** under the configured consent policy.

Both must hold. There is no global switch that opts every pull request in.

## Policies

A consent policy has one of four modes. One policy applies per repository.

| Mode       | A human opts in by                                   | Needs from the code host                  | Opts out by                          |
| ---------- | ---------------------------------------------------- | ----------------------------------------- | ------------------------------------ |
| `label`    | Adding the consent label (default `bot`)             | Labels, and a record of who added a label | Removing the label                   |
| `reviewer` | Requesting the bot account as a reviewer or assignee | Reviewer or assignee requests for the bot | Removing the bot from the request    |
| `command`  | Somebody who may opt in commenting `bot:on`          | Comments (every code host has them)       | The same people commenting `bot:off` |
| `branch`   | Naming the head branch to match a pattern            | Nothing                                   | Renaming is not possible; see below  |

The label and tag names are configurable. The defaults are the label `bot` and the tags `bot:on` and `bot:off`. The `on` tag is a command only with `command`; with any other mode a comment that says it does nothing.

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

No adapter implements this read yet (`EditHistory.labelAppliedBy`); until one does, `label` consent grants nothing through the consent reader.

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
- Only comments by trusted authors count. A comment by anyone else is data, whatever it says, and that includes `bot:off`: a person who is not trusted cannot switch someone else's loop off with this tag. (Anyone with permission on the pull request can still stop Hail by other means, such as a hold marker or closing it.)
- The bot's own comments are never commands.
- A comment that contains both tags means `off`, and so do an `on` and an `off` of the same second.
- Comments are read as they are now. A trusted person who edits the tag out of a comment withdraws that command. When that gives consent back, Hail starts again at the current head.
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

This is the weakest policy: the opt-in is a naming convention, and it cannot be withdrawn on an open pull request without another mechanism (a hold marker, or closing the pull request). The author allowlist still applies. Prefer one of the other policies where the code host allows it.

## Reading consent

- **Fresh, every time.** Consent is read from the code host (and, for `command`, from Hail's store) immediately before each side effect. It is never taken from a webhook payload and never cached between side effects. A label removed a moment ago stops the next comment, push or merge.
- **While an agent runs, too.** Hail looks every 10 seconds whether an event came in after which consent may be gone, and then reads consent. Without an event it reads consent every 5 minutes, because an event can get lost; with `command` it reads the comments again for that. A read that fails is repeated a minute later. An `off` ends the agent at once; a missing label, request or `on` ends it when it is still missing at the next look, 10 seconds later. The agent is ended with everything it started, and its result does not count. The same holds for the check commands of a fix. A push or a comment that is under way is never cut off; the next one reads consent. What it used is counted. While consent cannot be read the agent goes on, because nothing is written without reading consent again.
- **One write is allowed without it.** Hail takes its own entry out of a merge queue when consent ends, because the queue would merge after the stop otherwise ([ADR 0010](decisions/0010-leaving-the-merge-queue-after-a-stop.md)).
- **Fail closed.** If anything needed for the decision cannot be read, the answer is "no consent". That covers a code-host error, a rate limit, a list that could not be read whole, a store error, a stale `command` row, a policy that cannot be evaluated and a mode Hail does not know.
- **A rate limit is still "not now".** The decision records it separately from other failures, with the reset time when the code host states one, so the job can be re-queued instead of being treated as a refusal.

A decision carries a reason code:

| Reason             | Meaning                                                                 |
| ------------------ | ----------------------------------------------------------------------- |
| `granted`          | The opt-in was observed and the author is trusted                       |
| `author-untrusted` | The author is not on the allowlist                                      |
| `not-opted-in`     | The policy's signal is absent                                           |
| `opted-out`        | `command` mode: the newest command is the `off` tag                     |
| `unreadable`       | A needed fact could not be read                                         |
| `rate-limited`     | A needed fact could not be read because of a rate limit                 |
| `policy-invalid`   | The policy cannot be evaluated (empty label, bad pattern, unknown mode) |

Only `granted` permits a side effect.

## Capability table

At startup Hail is designed to print, per configured code host, what the host can do and what Hail does where a capability is missing, for example:

```
forge  kind   capability  value  fallback
-----  -----  ----------  -----  ----------------------------------------------
main   gitea  labels      no     consent by reviewer request, command or branch
```

Every capability is listed, so a missing one is never hidden. The table contains configuration keys and capability values only.
