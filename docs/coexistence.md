# Coexistence and migration

How Hail shares a code host with another bot, how two Hail instances are kept off the same repository, and how to move a repository to Hail without a day on which two systems both act on it.

**Status.** Hail is pre-alpha. A repository is in [shadow mode](#shadow-mode) unless it says `mode: live`. The whole loop has run live in tests alone, against an invented server. On 2026-12-27 and 2026-12-28 a live worker reviewed, pushed fixes and answered review comments with a real session of Grok, on a private repository made for that, and published its own checks. Merging by Hail has not been tried on a real host. Live mode has not been run beside another bot. Two instances have not been run against a real code host. In use today:

- **Routing:** `repos`, `mode` and [`routing.owned_repos`](configuration.md#routing) decide what a worker takes.
- **The ownership lease:** a worker takes it at its start (`ownership.claimed`), renews it, asks it again before each job and each write, and does nothing for a repository that another instance holds. It keeps two Hail instances apart only when they share a database. Another bot, or an instance with its own database, is kept apart by configuration.
- **The write guard** ([`src/forge/writeGuard.ts`](../src/forge/writeGuard.ts)): every code-host client of the worker, `git push` and a reviewer's requests go through it. In `shadow` it holds each write back and logs it as `effect.would`.
- **`foreign_bots`, `consent` and `commands`:** see [Beside another bot](#beside-another-bot).

## Three layers, each fails closed

| Layer           | Question it answers                                     | Where it lives             | If it cannot be answered |
| --------------- | ------------------------------------------------------- | -------------------------- | ------------------------ |
| Routing         | Is this repository configured for this instance at all? | The configuration file     | The event is dropped     |
| Ownership lease | Is this instance the one that holds the repository now? | The `repo_ownership` table | No work is done          |
| Mode            | May this instance write to the forge, or only decide?   | The repository's `mode`    | Writes are refused       |

Routing is a promise the operator makes. The lease is how Hail checks that promise against every other instance that uses the same database, because configuration files drift and a migration between hosts has a moment when two of them list the same repository.

## Sharing a forge with another bot

Another bot here means any other automation that comments, labels, pushes or merges: an older system that Hail is replacing, or a different tool altogether.

- **Give each repository to one system.** List under `repos` only the repositories Hail should serve, or list them all and name Hail's share in `routing.owned_repos`. An event for any other repository is dropped before any work.
- **Name the other bot's accounts** in the forge's `foreign_bots`. Their comments are never commands, and nothing they write is trusted as a person's or as Hail's own. A push by one of them is a new commit and is reviewed like any other. Without this, two bots can answer each other without end.
- **Give the other bot an account of its own.** If it works from the account of a person, that account counts as a bot from the moment it is in `foreign_bots`, even when it is a maintainer too: the person can no longer opt a pull request in, approve a merge or give a command. On one account nobody can tell the person's word from the program's. `hail config check` and the start of the worker warn about it. Where the bot cannot move, the person has to act from another account.
- **Do not share a consent label, command words or marker prefix** with the other system. Hail acts only on a pull request that carries its own opt-in; a label both systems read opts a pull request into both.
- The other bot does not take part in Hail's lease. Nothing in Hail can stop it from acting; keeping it off Hail's repositories is done in that bot's own configuration.

### What words of its own do not separate

Hail's own label, commands, holds and markers keep the two bots apart. These things belong to the pull request, and both bots see them:

- **`Spec:` lines.** Hail follows each `Spec:` line of a trusted person in the description, and the other bot may read the same line. Write there only what both may follow, or let Hail ignore all of them with [`trust.body_trust: none`](configuration.md#trust). Removing a hold from the description then no longer lifts it; that needs the `unhold` word.
- **The external reviewer.** It answers whoever asks, and an answer to the current commit counts for both bots. Let only one of them ask: set `auto_reviews_on_push: true` for that reviewer in Hail, or switch the request off in the other bot.
- **Open review threads.** Hail merges only when every thread is resolved, whoever opened it. Agree on who answers and resolves the threads of each bot, or a thread of one keeps the other from merging.
- **Pushes.** A push by one bot is a new commit for the other, which reviews again, and earlier verdicts no longer count. Let only one of them push fixes: set `fix.enabled: false` in Hail, or switch the fixer of the other bot off.

### One hold for both bots, or one each

`bot:hold` in a comment, and `bot:hold-merge` in a comment or the description, hold for Hail also when `commands.hold` names another word. So a hold that somebody writes for the other bot stops Hail too. That is the safe choice, and the default. Lifting is separate: only Hail's own `unhold` word lifts a hold for Hail.

Give Hail holds of its own only when both bots are meant to work on the same pull requests and a hold for one must not stop the other, for example to compare the two:

```yaml
defaults:
  commands:
    hold: "hail:hold-merge"
    unhold: "hail:unhold"
    default_hold_words: false
```

**What you give up:** somebody who knows `bot:hold` from the documentation or from the other bot writes it, and Hail goes on. In live mode it may then merge a pull request that this person believes is on hold. Hail does not say that it left the word unread. So tell everybody who may hold a pull request to write both words, and leave the setting alone where Hail is the only bot that merges.

A hold that Hail recorded before you switched the words off stays until the `unhold` word lifts it.

**`bot:off`** stops Hail in every kind of consent, so one `bot:off` in a comment stops both bots on that pull request. That is the safe choice, and the default. With `consent.off` and `consent.on` you can give Hail words of its own. Then `bot:off` no longer stops Hail, and Hail does not say that it left the word unread: tell everybody who may stop it which word to write.

## Beside another bot

You can let Hail watch a repository on which another bot already works, and compare the two. Use [shadow mode](#shadow-mode), so that Hail writes nothing. Add this to your configuration, for example to the one of [Try Hail in shadow mode](try-shadow-mode.md); lines under a key you already have go under that key:

```yaml
forges:
  main:
    # Nothing these accounts write is a command, and none of it is trusted.
    foreign_bots:
      - { id: "5151", login: "other-bot[bot]" } # CHANGE: the other bot's account

reviewers:
  second-opinion: # CHANGE: the reviewer that the other bot asks
    type: native-review
    accounts:
      - { id: "1002", login: bob }

defaults:
  # Hail's own label and words. The other bot must not know them.
  consent: { mode: label, label: hail }
  commands:
    fix: "hail:fix"
    review: "hail:review"
    retry: "hail:retry"
    extend: "hail:extend"
    hold: "hail:hold-merge"
    unhold: "hail:unhold"
    clear_review: "hail:clear-review"
    accept_base_loss: "hail:accept-base-loss"
    approve: "hail:approve"
    answer: "hail:answer"
    waive: "hail:waive"
    require_evidence: "hail:require-evidence"
  # Hail reads this reviewer's answers. In shadow mode it asks nobody.
  external_review:
    reviewers: [second-opinion]
```

- **The label and the command words must be Hail's own.** The defaults are common words: the label `bot`, and `bot:fix`, `bot:review`, `bot:retry`, `bot:extend`, `bot:hold-merge`, `bot:unhold`, `bot:clear-review`, `bot:accept-base-loss`, `bot:approve`, `bot:answer`, `bot:waive` and `bot:require-evidence`. If both bots know them, one label opts a pull request into both, and one comment commands both. Hail also reads `require_evidence` in descriptions, so it would obey one that was written for the other bot. While `foreign_bots` names a bot, `hail config check` lists in a note every word that is still a default. Create the label `hail` and use it wherever a page here says `bot`.
- **One hold stops both bots, unless you switch that off.** `bot:hold` in a comment, and `bot:hold-merge` in a comment or the description, hold for Hail as well. [One hold for both bots, or one each](#one-hold-for-both-bots-or-one-each) says when to change that. What lifts a hold for Hail is only `hail:unhold`, and for one in the description also that a person who may lift it removes the line.
- **Enter the user id of the other bot, not its App ID.** Open `https://api.github.com/users/OTHER-BOT%5Bbot%5D` in a browser, with the bot's name in small letters, and take `id`. Or read it from something that the bot wrote:

  ```sh
  gh api repos/OWNER/REPO/issues/NUMBER/comments --jq '.[].user | {id, login, type}'
  ```

  The App ID on an app's own page is another number. With it, Hail does not know the bot, and nothing says so.

- **Name the reviewer that the other bot asks,** if you have one; otherwise leave `reviewers` and `external_review` out. Hail waits for its answer to the current commit and uses it, whoever asked. [reviewers.md](reviewers.md) describes the other types of reviewer.
- **Hail does not recognise the requests that the other bot posts, only the reviewer's answers.** A comment such as `@reviewer review` by an account in `foreign_bots` is no command, no request of Hail's and no answer. In shadow mode nothing more is needed. In live mode Hail asks unless the reviewer has already judged the current commit. So while an answer is still on its way, both bots can ask, and you pay for two reviews. **Before you switch Hail to live mode, [let only one of the two bots ask](#what-words-of-its-own-do-not-separate).**
- **Hail leaves pull requests alone that the other bot opened.** The author must be a maintainer listed in the configuration, and an account in `foreign_bots` never counts as one. So where the other bot opens most pull requests, a trial in shadow mode shows little.
- **A push of the other bot is a new commit, and Hail reviews it.** That costs tokens, and a decision about the commit before is then `outdated`. Pushes, review threads and `Spec:` lines are [shared by both bots](#what-words-of-its-own-do-not-separate).

**If the reviewer gives its all-clear in a comment** and not in a review, describe it by its wording. Replace the reviewer above by this:

```yaml
reviewers:
  second-opinion:
    type: comment-pattern
    accounts:
      - { id: "5150", login: "review-service[bot]" } # CHANGE: the reviewer's account
    # CHANGE all three: copy the words from a real answer, from the start of a line.
    approve_pattern: "^No issues found"
    commit_pattern: "^Reviewed commit:\\s*([0-9a-f]{7,40})"
    changes_pattern: "^Found [0-9]+ issues?"
```

An all-clear in a comment counts only if the comment names the commit. If this reviewer never does, leave `reviewers` and `external_review` out. [reviewers.md](reviewers.md#2-describe-the-reviewer) explains each pattern and how to check it against a real answer.

**Hail's key.** Agents run as the same user as Hail and can read what Hail reads, also the private key of its GitHub App. That is so whether the key comes from a file, a variable or a command. Hail has no setting yet that runs agents as another user. So give the app of a trial **read access only, and to one repository only**, and keep the key out of the directory in which the agents work. Running Hail as a user of its own protects your other files and sign-ins, and the other bot's key if it lies there. It does not protect Hail's own key.

**Not possible yet:** a setting that only reads a reviewer in live mode. `auto_reviews_on_push: true` comes close: Hail then never posts a request, and waits for the answer to the one that the other bot posted.

[Comparing Hail with another bot](#comparing-hail-with-another-bot) says how to read the results.

## Two Hail instances

**For more capacity you do not need a second instance.** Run more workers with the same `routing.instance_id`, on as many hosts as you like: they share the repositories (see [Several workers with a file each](deployment.md#several-workers-with-a-file-each)). Two instances that list the same repositories do not share them. One holds the lease, and the other does nothing for them.

Two instances may run against the same database on purpose (each with repositories of its own, or while a repository moves from one to the other) or by accident (an old configuration file, a host that was meant to be retired). For job claiming that is fine: a job is claimed by one worker. The lease covers what job claiming does not: scheduled work, reconciliation and anything else an instance starts on its own for "its" repositories.

How the lease behaves:

- One row per repository holds the instance that owns it and when that ends. The key is the forge's base URL plus the repository's immutable id, so two instances that give the same forge different names in their configuration still contend for the same row, and a rename does not free the repository. A repository whose immutable id is not known is refused: its path is no substitute, because a path can change hands.
- An instance takes the lease when nobody holds it, extends it while it works, and gives it up on a clean stop.
- **Several worker processes of one instance share the lease.** Each has a share of its own in the lease's row, under a name made when it starts, and extends only that. A worker that ends gives up its own share, and the lease ends with the last one. Nothing tells Hail that a killed worker is dead, so its share counts until it runs out, at most one lease length later.
- A worker that was paused until its share ran out gets a new one when it wakes up. What it decided before that is refused, also when another worker kept the lease and the epoch is the same.
- **Another instance gets the repository only after the lease has expired.** A crashed instance therefore blocks its repositories for at most one lease length; a clean stop frees them at once.
- Extending and releasing are checked against the instance id. An instance whose lease was taken over learns it on its next attempt and must stop.
- Every newly taken lease has a higher **epoch** than any before it, also after a release and also for the same instance. Work remembers the epoch it was decided under. A write to the forge is refused when the epoch has moved on, and so is a push. For a push, ownership is read inside the send, right before the commits leave, and so are consent, an unhandled `off` and the holds. For Hail's own database writes there is a fence that a transaction checks first and holds until it commits, so a takeover waits for it. The stores for thread state, waits, effects, holds, retry budgets, preserved work, verdicts, consent, limit grants, step budgets and budget reservations require it, and so does the job queue for writes made without a job lease (`src/core/README.md` lists them).
- Expiry is judged by the database clock, so hosts whose clocks disagree still agree on who holds a lease.
- Before work for a repository, and again before each side effect, the instance reads the lease and asks `mayActOn`. The answer is yes only when the repository is listed, routed to this instance, not `off`, the lease names this instance, and this process has a live share in it. No lease, another instance's lease, or a lease that could not be read all mean no.

Each instance needs an id that is the same after a restart (or it waits out its own old lease) and different from every other instance. Two instances that do not share a database cannot see each other's leases; for them, routing is the only separation, and `hail config check` on both files is the only check.

Choose the lease length as the longest time you accept a repository going unserved after a crash, and extend at a third of it or less.

## Shadow mode

`mode: shadow` on a repository means: take events in, run the whole decision process, and log every write Hail would have made as an `effect.would` event (the operation, the target, and the arguments with secrets removed and long text cut), while sending nothing to the forge. Reads still happen.

The guard covers every way out, not only the code-host API. A `git push` runs its checks, then logs `effect.would` with the commit it would have pushed and does not contact the remote. A request to an external reviewer is a comment or a review request like any other and is held back the same way. With `mode: off` each of these is refused.

Credentials are held back as well, so that no code Hail runs through the guard is given a token that could push. This is a rule about what is handed out, not about what exists: the forge adapter still holds the credentials it was configured with and could mint a write token, so for a stronger guarantee give the instance credentials that cannot write. The credential for pushing is released only in `live`, and the push accepts only the credential that was released to it. The credential for cloning is handed out in shadow only when it is read-only:

- **GitHub App:** always. Hail asks GitHub for a token of its own for each clone, limited to reading the contents of one repository.
- **GitHub with a token:** only when `auth.read_token` is set. The worker [checks that token at its start](forges/github.md#a-token-that-can-only-read) and does not start with one that can write, or that nothing proves to be read-only unless you accept that.
- **GitLab, Gitea, Bitbucket and Azure DevOps:** never. Their adapters have one kind of token, and `read_token` changes nothing there. `hail worker` does not serve these forges yet.

Where Hail withholds the credential it logs `credential.withheld` and clones anonymously, which works for a public repository only. [A private repository](deployment.md#a-private-repository) shows both ways for GitHub.

What shadow mode does not hold back: agent runs still cost tokens (a review is needed to know what Hail would have said), and Hail still writes its own state to its database. A shadowed write is recorded in the effect ledger flagged as shadow, so a shadow run moves through the same states as a live one (it does not, for example, plan the same step again on every event). A request to an external reviewer is the exception: [it was not sent, so it is never late](#shadow-mode-beside-another-live-bot). A flagged record never stands for a real write: once the repository goes live, each effect happens once for real.

### Shadow mode beside another live bot

The other bot does its work, and Hail watches the same pull requests. When both use the same external reviewer, the other bot asks and Hail reads the answer:

| What happens                                                     | What Hail does                                                                        |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| The reviewer answered before Hail looked                         | Uses the answer                                                                       |
| The reviewer answers while Hail waits                            | Uses the answer when it looks again                                                   |
| The answer names another commit, or comes from another account   | It does not count                                                                     |
| The reviewer refuses the other bot, for example at a usage limit | Goes on waiting. It was not Hail's request and does not use up Hail's own limits      |
| An approval, and then findings for the same commit               | The findings count                                                                    |
| Nobody asks, or nobody answers, for a day                        | Records one notice and goes on listening. A later answer for this commit still counts |

**Problems in a comment that names no commit count** until the reviewer approves the current commit, also when the comment is about an older one. In live mode the same holds before Hail's first request for a commit.

**How soon Hail sees an answer that comes while it waits.** A comment by anybody but Hail makes it look again two minutes later, once for all comments in that time:

| How Hail learns of the comment | From the comment to the decision                                                       |
| ------------------------------ | -------------------------------------------------------------------------------------- |
| Webhook                        | A little over 2 minutes                                                                |
| Polling                        | The same, plus the time until the next poll: up to `polling.interval` (2 minutes here) |

So with polling every 2 minutes it takes about 2 to 4.5 minutes. In a measured run with a poll right after the comment it took 125 seconds, 120 of them the fixed wait. The code host and the agent were stand-ins, so real ones add their own time, and so does a worker that is busy.

Hail cannot know who asked. Its record says that Hail did not, and that somebody else did or nobody. With several reviewers, `any` takes an answer of any of them; `all` and `quorum` need as many as they do live.

### What Hail would have done

For every pull request Hail decides on in shadow mode there is one row per head in the table `shadow_decision`, and one `shadow.gate-decided` event each time that row changes. `hail decisions` lists them; [how to compare](#comparing-hail-with-another-bot) is below.

| `outcome`         | Meaning                                                                                                                                                              |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `would-merge`     | Every condition held and none was missing                                                                                                                            |
| `would-merge-if`  | Nothing stands against the merge, and `onlyIf` names what is not there yet: checks that still run, a merge window, a person who has to merge. **This is not a pass** |
| `would-not-merge` | `because` names every condition that does not hold                                                                                                                   |
| `undecided`       | A fact could not be read; `because` names it. The next try replaces the row                                                                                          |

- A later decision at the same head replaces the earlier one. The row keeps the time of the first (`first_at`) and how many there were (`decisions`).
- The row names the review and the external verdict it used, each with its commit, and holds the notice a live run would have posted, marked `"posted": false`.
- It holds codes, commits, reviewer names and Hail's own text, never text of the pull request. The newest row of a pull request is kept while the pull request is open, and for `retention.effects` after it was closed. A row about an earlier head is kept for `retention.effects`.
- A pull request that stops before the gate has its row too: a loop limit, a budget, a reviewer who did not answer, a finding only a person can settle. It is `would-not-merge` with the notice. Where Hail itself did not get to a judgement (a job that failed for good, a review without a usable result, no agent to run, a stored commit that is gone) it is `undecided`.
- A step that only hands the pull request on, to a review or to the fixer, is no decision and writes no first row. Neither does a pull request without consent. When the gate finds either of them and an older row stands at that head, it replaces the row, so that the older answer is not read as the current one. A row about a stored fix stays while the loop goes on.

`hail decisions` prints the list: one line per pull request, newest first, with what is due for a pull request whose current head has no decision yet. While agents are paused, for example because the global budget is used up, a line names each pause and its end, and the pull requests that wait for it say so. It reads the database only and changes nothing.

```console
$ hail decisions --repo octo-org/widgets --since 7d
octo-org/widgets#12  3f2a91c0b7de  pushed head              would-merge                 2031-03-04 07:50 UTC
octo-org/widgets#11  91bc03aa417f  pushed head              would-not-merge             hold, secrets-clean: secrets-found  2031-03-04 07:12 UTC
octo-org/widgets#10  c07d5518e2ab  stored fix 66ab09d1f3c4  would-merge-if (not a yes)  open: checks-green: not-available-for-an-unpushed-commit  2031-03-04 07:05 UTC
octo-org/widgets#9   5d04e7721cc8  -                        no decision yet             waits: external-pending, until 2031-03-05 07:00 UTC
octo-org/widgets#8   e19a6b30f7d2  -                        outdated                    next is run.internal-review, due 2031-03-04 06:58 UTC; would-merge was for 0b8f4c2d91aa (pushed head)  2031-03-04 06:31 UTC
5 pull request(s), 1 would-merge, 1 would-merge-if (not a yes), 1 would-not-merge, 0 undecided, 1 outdated, 0 with an unknown head, 1 without a decision, 0 stuck
```

- **An outcome is always about the current head.** The third column says what was judged there: the `pushed head`, or a `stored fix` that Hail made on top of it and did not push. Nobody can see a stored fix on the code host, so there is nothing to compare it with at that commit.
- **`would-merge-if` is not a yes.** What follows `open:` is not answered. One case reads `would-merge-if (a person merges)`: everything passed, and `merge.mode: manual` leaves the merge to you. On a code host whose rules about a merge Hail cannot read (every one but GitHub, Gitea and Forgejo) `host-rules: unchecked-on-this-forge` is always open: live, the code host itself refuses a merge against them; in shadow mode nobody asked it.
- **A row is about the configuration of its time.** Nothing marks a row that was made before you changed the configuration. Comment `bot:retry` on the pull request to have it decided again.
- **`outdated`** is a pull request whose only decisions are about earlier heads. It is counted apart, and `--outcome` never finds it. The same holds for `head unknown`: Hail has a decision, but no current head on record to compare it with.
- `--outcome <outcome>` shows one outcome; `--missing` shows only pull requests whose current head has no decision, those that are `outdated` or `head unknown` included. The two cannot be combined.
- `--since` takes days, hours or a UTC date, and counts from the decision or from the last change Hail stored about the pull request. Omitted, it is 30 days, so look further back for one that got stuck long ago. All times are UTC.
- `--limit` is the most lines to show, 100 when omitted. When lines were left out, one line says how many. The last line counts all pull requests of that repository and time, also with `--outcome` and `--missing`, and then says how many the filter found.
- **`NOTHING IS DUE` is a fault:** no job, no wait and no decision, so nobody goes on with that pull request. Please report it. `WAIT IS OVER` means that a wait has ended and nobody has taken the pull request up yet. For a moment that is normal; when it stays, no worker and no `hail tick` is running. The last line counts both as `stuck`.
- `NO SIGN OF LIFE` means that a worker took the step and was then probably killed. Nothing is lost: another worker, or the same one after a restart, takes the step again when `jobs.lease` is over, 5 minutes unless you configured it.
- `left` is not a fault: the pull request was closed or is no longer opted in. A listed bot whose pull request carries a commit of another account, or of none the code host knows, or a change of the branch that the opt-in does not allow, is named in that cell: putting the opt-in label back does not start Hail while that stands.
- `closed` and a time at the end of a line: since when the pull request has been closed, as Hail last read it (`closedAt` in `--json`). Hail does not record whether it was merged or only closed, so look at the pull request for that.
- `--json` prints an array with every field of the row. `judged` is `pushed-head` or `stored-fix`. `outcome` and `judged` are null when the current head has no decision; an earlier one is then in `outdated`, and `due` has the `kind` `job`, `running`, `wait`, `overdue`, `ended` or `nothing`. When the pull request left because consent is absent and the last job stored a consent reason, that code is in `due.detail`. The line about `--limit` goes to standard error, and the counts are not printed.
- The command ends with 0 whatever it finds, and not with 0 only when the database cannot be read or an option is wrong.

**One pull request in full:** `hail decisions show octo-org/widgets#10` prints, for the current commit, the decision in plain words, each review with all its findings, each fix with its files, and the whole text of every comment Hail would have posted. One line names what else it would have done, such as a push or a merge.

- `--json` prints the same as one JSON document, for a script that compares Hail with something else. It always holds every commit on the code host that Hail worked on, the current one first.
  - `version` is 1. It goes up when a field goes or changes its meaning, not when one is added. `closedAt` and `due` are as in `hail decisions --json`.
  - Each of `heads` has `head`, `current`, `decision` (as in `hail decisions --json`), `reviews` with `findings`, `fixes` with `commit`, `files` and `fileCount`, `comments` with `kind`, `at` and `text`, `writes`, and `keptWork` with `id`, `commit`, `bytes`, `at` and `settledConflict`.
  - **`writes` is what Hail would have done on the code host besides posting a comment,** in the order of time, each with `kind`, `at` and `target`. `push` has the commit as its `target`, and `ask-reviewer` the configured name of the reviewer. For `answer-thread`, `resolve-thread`, `merge`, `enqueue` and `dequeue` (the merge queue) and `delete-branch` the `target` is null. The text of an `answer-thread`, and of a request that is a comment, is in `comments` too.
  - Hail sets no label and no check itself, so there is no kind for them. Taking its own entry out of the merge queue after a stop is not in the list, because Hail [really does that](decisions/0010-leaving-the-merge-queue-after-a-stop.md) in shadow mode too.
  - Each write stands once, in the entry of its commit, with the time when it was first due. A `merge` stays in the list when a later decision about the same commit is another one. `bot:retry` clears some of them for the current commit, so that they can be due again.
  - A few comments name no commit, such as the refusal of a command. They are shown with the current commit, although they may be older than it.
  - **Texts of agents and of people are values, whole and unchanged.** Treat them as untrusted in your script.
  - The patch is not in it. `patchCommand` names the command that writes it.
  - A comment that a version before the stored texts held back is missing, so do not count comments across that change.
- `--fix <file>` writes the stored fix to a new file, as a patch against the pushed commit. It holds every fix since then. It never touches an existing file, follows no link and applies nothing. The patch is written as it is; when the secret scan finds something in it, that is said first.
- **Work that became no fix is named too,** with its id, for example when a check failed and Hail stopped. [`hail patch export <id>`](cleanup.md#patches-of-interrupted-runs) writes it to a file. Hail did not accept it as a fix, so `--fix` does not write it.
- **How an agent settled a conflict with the base branch is named in the same way.** That patch shows only what the agent made of both sides: it starts from git's own merge, with both sides between the conflict markers. It is to read and compare, and applies to no commit.
- `--all` also shows the earlier commits of the pull request.
- Text of an agent and of comments stands behind ` |`, and characters nobody can see are shown as codes such as `\u202e`. No line of Hail itself begins with that mark.
- When there is nothing to show, it says why and what to do.
- [How long the texts and the patch are kept](cleanup.md#commits-of-shadow-mode).

### Comparing Hail with another bot

Put the lines beside what the other bot, or a person, did with the same pull request **at the same commit**. An invented example:

| Pull request | Hail in shadow mode                        | The other bot   |
| ------------ | ------------------------------------------ | --------------- |
| `#12`        | `would-merge` at `3f2a91c0b7de`            | merged it there |
| `#11`        | `would-not-merge`: `hold`, `secrets-found` | merged it       |

`#12` agrees. For `#11`, look at these in order:

1. **The commit.** A decision holds for the head it names. If the other bot merged a later one, there is nothing to compare.
2. **The time.** Hail reads the pull request when it decides. A hold that a person lifted afterwards explains the difference.
3. **`because` and `notice`** in `--json`: is each reason true? A true reason means that the other bot let something through; a false one is a fault of Hail or of its configuration.
4. **`onlyIf`.** `would-merge-if` is neither a yes nor a no. After a fix that shadow mode stored it names the checks and the external review, when the repository requires them, because nobody could run them for that commit.

Shadow mode asks no reviewer: a request to one is a write, so it is held back. Hail uses an answer that somebody else asked for; without one, a required external review stays open.

### The loop after a fix in shadow mode

A fix in shadow mode is not pushed, so the code host never shows it. Hail keeps the commit in its database ([how long](cleanup.md#commits-of-shadow-mode)) and goes on from there: the internal review reads the stored commit, the next fix starts from it, and so on.

- The verdict is recorded under a source of its own, `internal-unpushed`. No rule that lets a pull request go on reads that source: not the merge gate, not after the repository goes live, and not when the same commit is later pushed by somebody.
- Nothing is posted about it, and no `effect.would` comment is logged, because nobody can see the commit. What the fixer said is kept in the database ([how long](cleanup.md#commits-of-shadow-mode)).
- Every round counts against the same limits as in a live repository: rounds, no progress, size, time and budget. A limit that is reached ends the loop in one notice, which shadow mode records and does not post. An extension (`extend`) may allow fewer rounds here than it would live, so do not use it while you compare.
- If the pull request gets a new head, or the repository leaves shadow mode, the stored commit is left behind and the pull request itself is reviewed.
- When the review asks for nothing more, the merge gate decides at the stored commit, and the decision is the row of the pull request in the table above: `commit_sha` names the stored commit, `head_sha` the pushed head it was built on. Nothing follows it.
  - **What cannot be known is named, never passed.** `onlyIf` lists the required checks and the external review as `not-available-for-an-unpushed-commit`, with the reviewers a live run would ask. So such a decision is `would-merge` only where the repository requires neither checks nor an external review, and everything else has been looked at. Shadow mode asks no external reviewer about a stored commit, and a verdict about the pushed head is not carried over.
  - **At the stored commit:** the internal review, and the secret scan of its whole change. The scan reads the change as one, not each commit of it. A credential found in the pushed commits counts as well.
  - **The vulnerability check** runs on Hail's own host, so it has a result for a stored commit too ([how](security-gate.md#a-fix-that-shadow-mode-stored)). `vulnerabilities` in the decision names the commit that was really checked and the result. When the check did not complete, `onlyIf` has it as `vulnerability-check-failed`.
  - **Read from the pull request at that time:** consent, holds, people's reviews, threads, budgets, an instruction that waits, the kill switch. Conflicts and a base that moved are those of the pushed head.
  - **Threads:** one that a live run would have answered and resolved itself is counted in `resolvedByFix` and does not stand in the way. Any other open thread that [counts](merging.md#whose-comment-thread-blocks) does.
  - A merge window or a merge queue is not looked at for a stored commit.
- A stored commit that is gone or damaged ends the loop in one notice. No fix is repeated. A finished round whose commit is not on record is `undecided` in the table above, too.

## Moving a repository to Hail

1. **Name the old system.** Add its accounts to `foreign_bots`. Give Hail its own consent label and command words.
2. **Shadow.** List the repository with `mode: shadow`. Leave the old system in charge. Compare Hail's `effect.would` events with what the old system actually did on the same pull requests: the same verdicts at the same commits, the same merges, no notice the old system would not have posted.
3. **Drain.** Stop the old system from starting new work on the repository and let what it has in flight finish. Two systems must never both be live on one pull request; there is no lease between Hail and a foreign bot, so this step is the operator's.
4. **Go live.** Remove the repository from the old system's configuration, then set `mode: live` and [go live in steps](deployment.md#going-live-in-steps). Hail starts from the pull requests' current state on the forge; it does not import the old system's history. **Every open pull request that is opted in is reviewed again, and that costs tokens:** what shadow mode reviewed or finished does not count for a live run. Hail begins with at most 10 of them an hour per repository, those with the latest activity first, unless an event starts one sooner. To spend less, take the opt-in label off the pull requests that can wait before you go live.
5. **Back out** by setting `mode: shadow` or `off` again, [in the file of every worker](deployment.md#stopping-hail-for-a-repository). `off` refuses writes outright.

Moving a repository from one Hail instance to another is the same shape with the lease doing step 3: take the repository out of the old instance's `owned_repos`, in the file of every worker, and then stop or restart **all** of its workers. They share the lease, and it ends with the last one; that of a killed worker runs out by itself. The new instance takes the lease when its worker next renews its leases, at the latest after a third of `routing.lease_ttl`. That is the worker's own doing; `hail tick` has no part in it.
