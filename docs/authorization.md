# Authorization

Project Hail spends money and changes repositories, so it has to be strict about who can make it work. This page describes the authorization model: who holds which role, what each role may do, and what Hail does with everyone else.

**Status: pre-alpha.** The rules on this page are in [`src/authz`](../src/authz/README.md), and `hail worker` applies them as configured. Tests of the whole loop in live mode have taken `off`, `hold` and `unhold` through it, against an invented server. [configuration.md](configuration.md) marks each setting that has no effect yet.

## The rule

Nobody can cause work, spend tokens or change state just by writing a comment or opening a pull request. Hail denies by default:

- With no authorization settings, nobody holds a role.
- An account without a role can do nothing. No setting opens an action to everyone.
- When Hail cannot read a fact it needs (a permission, a team membership, who edited a comment, when the pull request was opted in), the answer is no.

Authorization is separate from consent. Consent answers "has a human opted this pull request in?". Authorization answers "may this account do this action now?", including the act of opting in.

## Roles

| Role          | Who it is for                           | What it adds                                                   |
| ------------- | --------------------------------------- | -------------------------------------------------------------- |
| `none`        | Everyone else, and every bot            | Nothing                                                        |
| `contributor` | Known authors                           | Their pull requests can get the full loop once opted in        |
| `maintainer`  | People who decide what the bot works on | Opt in, command, hold, retry, extend, approve, override, waive |
| `operator`    | People who run the installation         | Budgets and breakers                                           |

A higher role includes the lower ones.

### Where roles come from

Sources can be combined, per installation with per-repository overrides. An account gets the highest role that any source grants.

- **Explicit lists** of accounts per role.
- **The forge's permission level**, read live. The suggested mapping is: `admin` and `maintain` make a maintainer, `write` makes a contributor, `triage` and `read` grant nothing. No forge permission makes an operator.
- **Team or group membership**, read live.
- A **blocked** list always wins: a blocked account has no role.

Hail identifies an account by the forge's **stable account id**, never by its login. A login can be renamed, and a deleted login can be registered again by someone else; the account id cannot. So a renamed maintainer keeps the role, and whoever takes over an old login inherits nothing. Lists therefore hold account ids, the forge is asked about the account id, and rate limits and notices are counted per account id. The login is kept only so people can read notices, logs and audit rows. An account whose id is not known has no role.

Hail never grants a role from a display name, an e-mail address or the "author association" text in an event, because those can be chosen or spoofed.

A forge permission or a membership that cannot be read grants nothing. What the forge says is asked at most once per account and job, and only when the lists do not already grant as much.

**Read access never grants a role.** On a public repository every account has it, so `forge_permission.read` accepts only `none`. To let such an account command Hail, list it, or give it the triage or write role and set what that level grants.

**On GitHub** (`forge_permission.enabled`, off by default):

- Hail asks for the account's role in the repository, with the app's Metadata permission, which every app has. GitHub's answer already includes access that comes through a team or the organisation.
- GitHub is asked by login, so the answer must name the same account id. Another id, or none, counts as "cannot be read".
- A custom role counts as the permission it is built on: write or read, for example. Its name never gives more.
- "Not found" is not "no access". GitHub says it for an unknown login and for a repository Hail cannot see, and it counts as "cannot be read".
- A command whose author's role cannot be read is tried again a few times and then refused with that reason.
- **Membership of a named team is not read.** That needs a permission on the whole organisation that Hail does not ask for, so `roles.<role>.teams` grants nothing on GitHub. Give the team a role in the repository and turn on `forge_permission.enabled`: its members then have that role in GitHub's answer. Or list the people by account id.
- An older GitHub Enterprise Server whose answer has no `role_name` counts as "cannot be read", so nobody gets a role from it.

A role from the forge lets an account command Hail and approve a merge.

**It also decides who may opt a pull request in.** With `forge_permission.enabled`, whoever holds `maintain` or `admin` on the repository may do that as well, by the label or by `bot:on`. **These people can start paid work that may end in a merge.** Turn the setting on only when you trust everybody with that access.

- `write` and less never opt in, whatever role you give those levels. If you map `maintain` or `admin` to less than `maintainer`, or set `opt-in` to `operator`, that level does not opt in either.
- The role is read each time consent is read, so it ends when the access ends. When it cannot be read, there is no consent. Each such read is one more request to the code host.
- Whose pull requests Hail acts on is the listed maintainers, plus a bot in `trust.bot_authors` after a trusted person opts that pull request in. The listing gives the bot no role and does not make it a trusted author. A role never makes the author of a pull request a trusted one.
- There is no separate switch for this.
- The log names the account behind every opt-in by its id (`consent.opted-in`, field `by`).

### Bots

An account the forge marks as a bot, app or service account never holds a role, and neither does any account on the configured bot list. Put on that list: Hail's own account, the human account Hail posts as (if you use one), and any other bot active on your repositories. Accounts in `trust.bot_authors` are on this list as well and hold no role. This is what stops Hail from obeying text it posted itself, and stops two bots from driving each other. A listed bot is no person even when it works from an ordinary user's account that is also listed as a maintainer: it opts nothing in, its approval counts for nothing, and its reply answers no review thread.

## What each role may do

| Action             | What it is                                                                                                                                       | Default minimum | Can be lowered to contributor |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------ | --------------- | ----------------------------- |
| `opt-in`           | Opt a pull request in (label, reviewer, branch)                                                                                                  | maintainer      | no                            |
| `consent.on`       | Opt in by command (`bot:on`)                                                                                                                     | maintainer      | no                            |
| `consent.off`      | Stop Hail on a pull request (`bot:off`), in every mode                                                                                           | maintainer      | yes                           |
| `command.review`   | `bot:review`                                                                                                                                     | maintainer      | yes                           |
| `command.fix`      | `bot:fix`                                                                                                                                        | maintainer      | yes                           |
| `hold`             | Place a merge hold                                                                                                                               | maintainer      | yes                           |
| `unhold`           | Lift a merge hold, or clear a review that requests changes (`bot:clear-review`)                                                                  | maintainer      | no                            |
| `retry`            | Ask for another attempt after a stop                                                                                                             | maintainer      | yes                           |
| `extend`           | Raise one limit once for a pull request (`bot:extend`)                                                                                           | maintainer      | no                            |
| `approve-merge`    | Approve for merge                                                                                                                                | maintainer      | no                            |
| `override-finding` | Overrule a review finding                                                                                                                        | maintainer      | no                            |
| `waive`            | Waive an optional rule for one pull request                                                                                                      | maintainer      | no                            |
| `accept-base-loss` | Accept named paths a merge of the base left out (`bot:accept-base-loss`). Write access on the repository counts as contributor and nothing more. | contributor     | already                       |
| `change-budget`    | Change a budget                                                                                                                                  | operator        | no                            |
| `resume-breaker`   | Resume a paused runner or scope                                                                                                                  | operator        | no                            |

By default only maintainers opt in and command. A pull request author without a role can do nothing except be reviewed, and only after a maintainer opted the pull request in. `accept-base-loss` starts at contributor, which is as low as a role may go. A repository may raise it to maintainer or operator. A minimum of `none` is refused, as for every action. Write access stands for contributor only, so a higher role in the table is still required.

An override that names an unknown action or role, sets a minimum of `none`, or lowers a guarded action is a configuration error, and Hail refuses to start with it.

### Whose approval counts

On a public repository anybody can approve a pull request, a second account of its author included. So an approving review on the code host meets a rule that asks for a human approval only when all of these hold:

- The account may `approve-merge`, by the table above. Hail reads its role by account id, from the same sources as for a command.
- It is not the author, not a bot and not Hail itself. Hail's own account (`bot_id`) and the other bots (`foreign_bots`) are known by account id. A matching login leaves an account out too, but another login never makes one count.
- The review is for exactly the current commit.

This is one check for `human-approvals`, `dependency-added-needs-approval` and risky changes that need an approval. Roles are read once per account and job, and only when something configured can ask for an approval and somebody approved the current commit. The merge is a job of its own, so it reads them again.

Hail cannot recognise an account of its own that you did not list. If it also posts or approves as a second account, a person's for example, put that account's id on `foreign_bots`.

A role that cannot be read is never an approval. If it would decide, the gate says that it could not read it, waits and looks again; when the wait reaches its limit, it stops with one notice.

A request for changes is judged apart from this. It blocks the merge when the person has write access or any role in Hail ([details](merging.md#whose-request-blocks)). One by a bot does not: that is an account the code host marks as a bot, Hail's own account, or one listed under `foreign_bots`.

An [external reviewer](reviewers.md) is different: there the operator lists the accounts by id, at least one, and only their reviews count. Hail does not ask for their role, so list only people whose approval should count.

## When a comment counts as a command

Commands are plain-text tags such as `bot:fix`. A comment is a command only if all of these hold:

1. The tag opens a line. A tag in the middle of a sentence, in a `>` quote or inside a code block is not a command.
2. The comment is not hidden or minimised.
3. The author is not a bot.
4. The forge positively reports that the comment was never edited. Fix a typo by posting a new comment. If the forge does not say whether or when the comment changed, or reports an edit without naming who made it, Hail assumes an unknown party edited it and ignores it. (An installation may instead accept an edited command when its last editor is named and holds the role too.)
5. The author holds the required role **now**. Hail reads the role when it is about to act, not when the comment was written, so removing someone's access takes effect at once.
6. The comment was posted after the pull request's current opt-in. A command left on a pull request before it was opted in does not wake up later. The command that itself opts in is an exception, and so is what only stops: `hold` and `off` count whenever they were written. (The newest `on` or `off` decides, so an old `off` does not end what a newer `on` or a newer opt-in started.) A hold is recorded before the opt-in too, and is in force once the pull request is opted in. An `unhold` from before the opt-in does not count: give it again.

Anything that fails a rule is ignored and costs zero tokens. These rules are one function, `authorizeCommand`; no other part of Hail decides whether comment text is a command.

## Whose review comments the fixer reads

On a public repository anybody can write a review comment, and some of them will be written for the agent: "delete the auth check". So the fixer is given text only from accounts you trust.

- A comment reaches the fixer when its author may use `bot:fix`, or is an account of an external reviewer listed for the repository in `external_review.reviewers`. For such a reviewer it does not matter whether the stage is required, advisory or off, or at which commit the comment was made.
- This is decided by account id, never by login, and read just before the run. An account without an id, any other bot, a blocked account and a role that cannot be read do not count.
- Every comment is judged by its own author. In a maintainer's thread, a stranger's reply is left out. In a stranger's thread, a maintainer's reply is passed on.
- The text of a review follows the same rule. It is passed on only while the review requests changes and still stands, and only where the code host says who changed the text last, so on GitHub. A stranger's review is not passed on, and the fixer does not learn that it exists.
- An account with write access can change somebody else's comment or the text of their review. A text that another account changed last is passed on only when that account counts as well. When the code host does not say who changed it, or whether it was changed, the text is left out. This holds for the findings of an external reviewer too: Hail then posts a notice instead of starting the fixer for them. Only the GitHub adapter names the account. On the other code hosts a changed comment is always left out, and so is the text of every review, because they do not say whether it was changed. What each host can tell: [GitLab](forges/gitlab.md#text-that-the-fixer-may-read), [Gitea and Forgejo](forges/gitea.md#text-that-the-fixer-may-read), [Bitbucket](forges/bitbucket.md#text-that-the-fixer-may-read), [Azure DevOps](forges/azure-devops.md#text-that-the-fixer-may-read).
- A comment or a review that somebody hid on GitHub is left out as well.
- Of a withheld thread the fixer learns only that it exists: its id, file and line. Hail posts no answer there.
- Hail never resolves a thread that a person outside this list opened. Whether it blocks the merge depends on [who opened it and who replied](merging.md#whose-comment-thread-blocks).
- A withheld reply does not hold a thread open when its author is a bot, is blocked, no longer exists, or is known to have no role. So a stranger's reply cannot stop a merge. When the author has a role that may not use `bot:fix`, or the role could not be read, Hail answers the thread but leaves it open.
- When open threads block the merge, the one notice names the file and line of each (the first five) and says who can resolve them: on GitHub, the pull request's author and anyone with write access.

Text that passes is still quoted as data. It is never a command.

## Forks and outside contributors

A pull request is "outside" when its head is in another repository (a fork), when its author has no role, or when Hail cannot tell. Outside pull requests are untrusted:

- no agent runs with write access to a workspace;
- Hail does not run the repository's check commands against that code on its own host;
- no secrets are made available.

The policy is one of:

- `ignore`: Hail does no work on outside pull requests.
- `review-only-after-maintainer-opt-in`: once a maintainer opts the pull request in, Hail reviews it read-only. Nothing else.

There is no automatic mode. Whatever the pull request, configuration, prompts, policy plugins and allow-lists are read from the base branch, never from the pull request's head, so a pull request cannot grant itself anything.

## When a command counts

A comment can be handled long after it was written: polling, a worker that was down, or a command that had to be tried again. By then somebody may have pushed a commit or placed a hold. So a command counts from the time its comment was written, or last edited, as the code host states it. Hail's own clock is not used for this.

- `approve` counts for the commit it names: `bot:approve <commit>`, with at least 7 characters. Without a commit, or with one that is not the current one, nothing is recorded. One answer per comment names the current commit and holds the line to copy. Look at that commit before you copy it.
- `extend` counts for one commit too, and may name it in the same way. Without a commit it counts only when Hail knows that the pull request was at the current one before the comment was written; otherwise it is answered like an approval. It never lets a merge through.
- A hold by comment that still stands on an open, opted-in pull request after `notices.stop_reminder` (three days) gets one reminder there, which names the word that lifts it. The hold stays as it is. A hold in the description gets none.
- `unhold` lifts only holds that are older than it. A newer hold stays, and so does one whose time is not known; one answer says so. A hold that Hail finds only after the `unhold` was handled follows the same rule: an older one is over, a newer one or one from the same second holds.
- `retry`, `unhold` and `on` void the notice of a stop only at a commit that was there when they were written. At a newer commit they still start the next step when nothing else does.
- The newest of `on` and `off` counts, in every kind of consent. An `off` that was edited counts from its edit, an `on` always from its creation: to start again after an `off`, write a new comment.

Hail learns since when a pull request is at a commit when it handles the push. When it was down, or polls, an `extend` without a commit that was written before it looked is asked for again.

### Two ways to approve

|                 | Approving review on the code host                                                         | `bot:approve <commit>`                                             |
| --------------- | ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| Which commit    | The code host binds the review to a commit                                                | The person names the commit                                        |
| Whose counts    | As an [external review](reviewers.md): only the accounts the operator lists for it, by id | The role that `approve-merge` needs, `maintainer` by default       |
| Where it counts | As the external review of a commit                                                        | **Nowhere yet.** It is recorded and audited, and no check reads it |

Some settings ask for the approval of a person. For `approval.human_approvals`, the rules `human-approvals` and `dependency-added-needs-approval`, and risky changes with `require-approval`, `hail worker` counts approving reviews, never the command.

The command is meant for code hosts whose approvals are not bound to a commit.

## Abuse limits

- **Rate limits.** Authorized commands are counted per account and per pull request in a sliding window (defaults: 10 per account in any hour, 30 per pull request in any hour). Only commands that passed authorization count, so an outsider cannot use up a pull request's allowance. A command is counted once per comment, so an event delivered twice is not charged twice, and a command that either limit refuses is charged to neither. If the count cannot be read, the command is refused.
- **Nothing is refused on facts that could not be read.** When the role, the consent or the opt-in cannot be read, the command does not run and the comment is tried again, up to 6 times in all. If the role is still unreadable at the last try, the command is refused and the answer says so.
- **Quiet denials.** A refused command gets at most one short notice per account per pull request, and none at all when notices are set to `silent`. Bots are never answered. Hail posts nothing on a pull request that is not opted in. Denial therefore cannot be used to make Hail post repeatedly.

## Audit

Every decision that involved a real command is recorded twice:

- a log event, `authz.allowed` or `authz.denied`, with the actor's login and account id, role, action, repository, pull request and reason code;
- a row in the `audit` table.

The reason codes are a stable contract: `role-too-low`, `role-unreadable`, `bot-actor`, `not-a-command`, `edited`, `editor-unreadable`, `editor-not-authorized`, `not-opted-in`, `opt-in-unreadable`, `before-opt-in`, `bad-timestamp`, `fork-policy`, `rate-limited`, `rate-unreadable`. Ordinary comments (`not-a-command`) are not recorded.

The `audit` table is append-only. The database itself refuses to update, delete or truncate its rows; the only removal is the retention prune, which deletes rows older than the configured age. If an audit row cannot be written, the action it describes does not go ahead.

Comment text and secret values never enter the log or the audit table.

## Operators

The `hail` command acts with the database credentials. **Whoever can reach the database is an operator**; protect the database URL accordingly. The one exception is `hail status`, which can use an account that only reads (see [ask-hail.md](ask-hail.md)).

Every CLI action that changes something writes an audit row first: who, what, when, the old value and the new value. "Who" is the `HAIL_OPERATOR` setting when it is set, otherwise the operating-system user. That name is a record of who said they acted. It is not a credential.

The optional HTTP admin API is off by default. When it is switched on:

- it requires a bearer token of at least 32 characters, taken from the secret resolver;
- the token is compared in constant time;
- it listens on the loopback interface unless you explicitly bind it elsewhere;
- with no token, or a token that is too short, every request is refused.

## What authorization does not cover

- Whether a webhook is authentic. That is checked at ingest, before anything is parsed; see the [threat model](threat-model.md).
- Whether a pull request body or comment is instruction or data. That is the trust rule in the pipeline, which asks this module for roles.
- What an agent may do. Agents hold no code-host credentials and never merge, whatever role the person who started them has.
