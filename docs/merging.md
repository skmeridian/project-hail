# Merging

Project Hail (HAIL: Human AI Loop) treats the merge as its most guarded side effect. This page describes how a merge is decided, planned, carried out and verified. Hail is pre-alpha: the decisions described here are pure functions in [`src/pipeline/merge`](../src/pipeline/merge), and the handler that performs the writes is [`src/pipeline/handlers/merge.ts`](../src/pipeline/handlers/merge.ts). `hail worker` runs it: in shadow mode it says what it would merge, in live mode it merges. A worker has merged in tests alone, against an invented server. The merge call itself was tried by a developer script on a private repository made for that.

Agents never merge. The host does, from facts it has just read, and only for the commit that was reviewed.

## The decision

Whether a pull request may merge is decided in exactly one place: the gate (`universalGate` in [`src/pipeline/gate`](../src/pipeline/gate)), an ordered list of pure predicates over a fresh snapshot. The merge module does not evaluate any of those conditions again. It receives the gate's result as `facts.eligibility`, computed on a snapshot read immediately before the decision, and adds only what the merge alone knows.

`planMerge(facts, config, capabilities, now)` returns one of two things:

- a **plan**: mode, strategy, the expected head commit, the commit message, and whether the branch is deleted afterwards; or
- a **refusal**: the condition that decided, a stable reason code, what the loop does instead, and, where a person is needed, exactly one notice saying what stopped, why, and what they can do.

A plan exists only when the gate passed for exactly the expected head. A blocked gate result is passed on as it is: the first blocker's predicate, reason code, stop and route. **A fact that could not be read is never a plan.** There are no defaults.

### The gate's predicates, in order

The first one that does not pass decides.

| #   | Predicate             | Passes when                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Otherwise                                                                                                                                                     |
| --- | --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | `trusted-author`      | The author is on the allowlist, or a listed bot a person opted in.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Stop silently.                                                                                                                                                |
| 2   | `consent`             | The pull request is opted in.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Stop silently. Unreadable consent waits and never counts as consent.                                                                                          |
| 3   | `open`                | It is open and not a draft.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Stop silently (closed, merged); park (draft).                                                                                                                 |
| 4   | `hold`                | No hold marker is in force.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Refuse.                                                                                                                                                       |
| 5   | `human-review`        | No review by a person that requests changes and [blocks](#whose-request-blocks) [still stands](#when-a-person-requests-changes).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Refuse.                                                                                                                                                       |
| 6   | `budget`              | No budget stop is in force.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Refuse.                                                                                                                                                       |
| 7   | `review-policy`       | At least one review stage is `required`, or `merge.allow_unreviewed` is set, or a person merges (`manual`, `dry-run`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Refuse.                                                                                                                                                       |
| 8   | `approval-at-head`    | The internal review is not `required` by configuration, or a passing review is recorded for exactly this head.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Route to a review (none, or another head) or to the fixer (changes).                                                                                          |
| 9   | `pending-instruction` | No trusted instruction is newer than the review: no fix is queued, and [no comment waits to be handled](#comments-that-hail-has-not-handled-yet).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Route to the fixer, or wait (a comment that was not handled yet).                                                                                             |
| 10  | `external-review`     | The external review is not `required` by configuration, or the chain approved exactly this head.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Route to the external review (no verdict, another head) or the fixer (changes), park (pending), refuse (stalled).                                             |
| 11  | `threads-resolved`    | Every review thread that [counts](#whose-comment-thread-blocks) is resolved, and every thread that is not outdated has a published reply from a trusted account or a canonical one from Hail (matched by account id): `Fixed in <sha>` naming a test and a commit whose fix was verified for this thread on this head (or on an earlier one that this head contains, when a review is `required`), or a decline (`Declined. Spec: ...`) or deferral (`Deferred to #<n>`) that Hail recorded when it posted that very reply (on this head, or on an earlier one under the same condition). The words of a decline or deferral do not count, because others can edit them. [A later comment](reviewers.md#a-comment-after-hails-answer) by a trusted person or the external reviewer can end the answer. | Refuse.                                                                                                                                                       |
| 12  | `secrets-clean`       | The secret scan of this head is clean.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Refuse (a finding); wait when the scan did not complete; retry when it is for another head.                                                                   |
| 13  | `vulns-within-policy` | The vulnerability check of this head is within policy.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Refuse, likewise.                                                                                                                                             |
| 14  | `lost-base-changes`   | No merge of the base that is in this pull request plainly left out a change of the base, and no lasting failure to compare one is still open. A guess does not count. With `merge.lost_base_changes: report` this passes. See [changes of the base a merge left out](#changes-of-the-base-a-merge-left-out).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Refuse (a plain loss, or a comparison that will not succeed again); wait (the comparison is not done, or it stopped early); retry (it is for another head).   |
| 15  | `checks-green`        | The [checks verdict](checks.md) is `green` and is for this head.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Park (pending, missing), route to the fixer or refuse (red, or a required check with no producer), wait (unknown), retry (another head, a transient failure). |
| 16  | `base-branch`         | The pull request points at the default branch or at one listed in `merge.base_branches`. See [stacked pull requests](#stacked-pull-requests).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| 17  | `host-rules`          | What the code host's rules ask of the merge beyond the checks is met: approvals of this head, signed commits, merge method, merge queue. See [the rules of the code host](#the-rules-of-the-code-host).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Park (approvals missing), wait (the last pusher is unknown), or refuse (unsigned commits, the wrong method or mode, a rule Hail cannot check).                |
| 18  | `mergeable`           | No conflict, and the head contains the base where that is required.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Route to conflict resolution or a branch update, wait (unknown), or refuse.                                                                                   |

An input the gate could not read is a wait, never a pass; a read that failed for a passing reason (a timeout, a server error) is a quiet retry, which the worker bounds. A rate-limited read is a wait until the time the code host named (`retryAt`); it has no expiry and never becomes a refusal.

**Review stages are optional by configuration.** `internalReview` and `externalReview` are each `required`, `advisory` or `off`. Only `required` makes a verdict a condition: then a missing verdict routes to that stage and is never a pass. `advisory` (the stage runs and posts, but does not block) and `off` (the stage never runs) pass without the verdict being looked at. Nothing is inferred from a missing verdict. When no stage is `required` (both `off`, both `advisory`, or one of each), a merge Hail would write itself is refused unless `merge.allow_unreviewed` is set; `manual` and `dry-run` need no such switch because a person still decides. Who updates a branch that is behind its base is the configured sync policy; the gate has no implied value and by itself updates nothing.

**No quiet stop is unbounded.** Every `park` and `wait` blocker carries an `expiresAt`: the configured limit (`parkExpiryMs`, default one day; `waitExpiryMs`, default one hour) after the wait on record for that reason began. With no wait on record, a stop that awaits an event about the head (every park, and "mergeability unknown") is measured from when the head was first seen, so looking again never moves the expiry; a failed read is measured from the snapshot. A limit can be set per reason (`expiryMs`); the merge policy sets `merge.checks_wait`, the external-review wait and the mergeability wait this way. The handler registers its wait with that expiry. Evaluated at or past it, the same blocker comes back as a `refuse` with the reason `<reason>-expired`, which posts one notice. A check that never reports, a reviewer that never answers and a scan that never completes all end that way. The wait of a stacked pull request (`base-stacked`) has no such limit; it ends when the pull request it waits for is no longer open.

**The merge point re-checks the same list.** `recheckAtMerge` evaluates every predicate the gate evaluated, including ones a policy added, on a new snapshot and freshly read inputs. `createGate(config, predicates)` binds one list to both evaluations, and the merge takes its facts from `mergeFactsReader(gate, sources)`, which asks that same gate. The merge accepts only an answer `readEligibility` produced for the expected head: an eligibility object a caller assembled is refused (`eligibility-unverified`).

### Changes of the base a merge left out

A merge of the base branch into the pull request can drop a change the base had. Hail compares each such merge with the merge git would make of the same two commits. A file counts when the tip of the base still has that change and the head of the pull request still lacks it. A later commit that brings the change back clears it. Lock files named in `sync.lockfiles` are left out.

What counts as plainly gone is a first guess, to be looked at again after some use:

- Three or more distinctive added lines, and fewer than half of them found elsewhere, is a plain loss.
- Three or more, with at least half found elsewhere, is a guess.
- One or two is a plain loss unless every one of them is found elsewhere.
- A distinctive removed line that stands among lines the pull request adds is a plain loss even when the added lines were found.
- A file that was deleted or moved, and a change settled by hand, are guesses. A removed path needs a look by a person.

A guess is only a remark. It never blocks, in either setting below.

With `merge.lost_base_changes: block` (the default) a plain loss refuses the merge, and so does a comparison that will not succeed on another try. One notice names the merge and the paths. With `report` the same words are a remark: Hail says "This stops nothing." once, and the merge goes on.

When Hail found plain losses but cannot name every one, the notice says the merge left out N changes that cannot all be named. The paths it could name are listed. The number is the rest: a path that cannot be stored, or more losses than the list can hold. That refuses the merge. The word `all` does not accept it, and accepting the named paths does not clear it. Repair the merge, or change the setting. `report` says the same and does not block.

A run that stopped early is asked again. It never passes on its own. When the stored list was cut off and a plain loss or a lasting failure can be among what was left out, the merge is refused until that merge is repaired or the setting is changed. Nothing accepts the cut-off.

Two ways out of a block:

- Merge the base again and keep its side, or put the lines back.
- Accept the named paths of that one merge: `bot:accept-base-loss <merge commit> <path> ... -- <reason>`. Replace the words `the reason in words`. A path is a JSON string, so a space stays in the path. The comment Hail offers writes any other unusual character as `\u` and four hex digits, so the path still matches after the comment is posted. The bare word `all` accepts only a merge that lastingly cannot be compared. It does not accept one that left out changes that cannot all be named. A file named `all` is written as `"all"`.

An acceptance cannot be taken back. Deleting the comment changes nothing. Use a hold instead.

A person who puts the pull request into the merge queue by hand passes this stop. Hail's check in the queue is only about the reviews, so the queue can merge the pull request while this notice still stands. Take that entry out by hand.

Write access on the repository counts as the role `contributor` and nothing higher. A repository that sets a higher role for `accept-base-loss` is obeyed. The acceptance stays when the head moves, while that merge is still in the pull request. With `merge.lost_base_changes_second_person` the person is somebody other than the author of the pull request and other than an author or committer of the merge. When those accounts cannot be read, the command does not count.

When the merge has left the pull request, the condition is clean.

### Comments that Hail has not handled yet

A command can be written while the merge is under way, and its event can be late or get lost. So Hail lists the comments again at the gate, at the check right before the merge, and at each of its own looks at the merge queue.

- **A command that counts and that Hail has not handled yet makes the merge wait** (`new-comments`, "Hail is reading new comments"). Hail queues the job for it if its event did not arrive, under the same key, so a late event does nothing twice. It looks again after 10 seconds. A command counts by [the same rules](authorization.md#when-a-comment-counts-as-a-command) as always, so nobody without the role can hold a merge up this way.
- **A hold** found this way is recorded, as described above, and refuses the merge.
- **When the role of the author cannot be read,** an `off` and a hold count, and Hail reads the role again at the next look (`command-role-unread`). After an hour a notice says that a role could not be read, and what to do. The other commands do not, an `on` neither: they allow more or ask for work, and the merge that is due does not need them.
- **An `off` also takes the pull request out of the merge queue** if Hail put it there. Whoever put it there, an `off` and a hold take back the success of [Hail's own check on the queue's commit](checks.md#in-a-merge-queue), and another command delays it until its job ran.
- **An event of a comment or of a changed description that is still queued** makes the merge wait too, unless Hail has just read that comment. After 10 minutes at one commit such events no longer count, so that a stream of comments cannot hold a merge for ever. A command that counts does, and after an hour (`waitExpiryMs`) a notice says so. A command that is new starts that time again.
- **When the comments cannot be read,** nothing is merged.

### Stacked pull requests

Hail merges only into the default branch, and into the branches listed in `merge.base_branches` (exact names, none by default). A pull request on any other branch is reviewed and fixed like every other one, and never merged. This holds in every merge mode, so in `manual` mode Hail does not call such a pull request ready either.

- **Its base is the branch of another open pull request** (`base-stacked`): Hail says so once at that commit, names the branch and the pull request, and waits. The wait lasts as long as that pull request is open. Until then Hail asks nobody for an approval that the code host requires. A changed base wakes it at once; without an event Hail looks every hour. When such a look falls between the merge of the lower pull request and the change of the base, Hail stops with the notice of the next point, and the changed base lifts that too.
- **Nobody has an open pull request for the base** (`base-not-allowed`), for example because that one was closed or merged: Hail stops with one notice. It never waits for something that is gone. Point the pull request at a branch Hail merges into, and Hail goes on by itself. When the operator lists the branch instead, comment `bot:retry` or push a new commit after that.
- **The base is read again right before the merge.** When it cannot be read, or it changed in between, nothing is merged. The code host's merge request names the expected head but not the expected base, so a change in the instant between that read and the request is not caught.
- **A fork's branch of the same name** is not the base branch.
- **Shadow mode** decides the same. `hail decisions` names the base and the pull request that has to be merged first.

Hail does not change the base of a pull request itself.

### The rules of the code host

Hail reads what the code host's rules ask of a merge and checks it before it merges, also in shadow mode. GitHub, Gitea and Forgejo are asked today; for the other adapters nothing is known, only the code host stops a merge there, and `hail config check` says so. In shadow mode, where no merge is tried, the answer there is never `would-merge`: `host-rules: unchecked-on-this-forge` stays open. `checks.use_branch_protection: false` does not switch these rules off; it is about checks.

- **When the code host says that the bot account cannot bypass the rules,** its own verdict on the approvals is the proof. Hail waits until it says "approved".
- **In every other case** Hail needs that verdict and counts the approvals itself. An approval counts when it is the latest word of a person who may approve there and names exactly the current head.
- **These never count:** an approval by Hail, by another bot, by the author, by whoever pushed last, and one given for an earlier commit. Some teams let a bot approve on purpose. That works only where the code host confirms that Hail cannot bypass the rule.
- **After Hail pushes a fix, people have to approve again.** Hail then is the last pusher, and the earlier approvals are for another commit. It says so once at that commit (`approvals-missing`) and waits up to 14 days. An approval wakes it; no new review or fix round starts. When the wait ends, no second notice follows; a retry or a new commit starts again.
- **After the base branch changed, people have to approve again,** also when the pull request would change the same on the new branch. The code host keeps the old approval, but Hail does not count it: only one given after Hail saw the change counts. One given between the change and that moment has to be given again, because the code host does not tell Hail when the base changed. The notice names both branches. A request for changes stays. Where the code host's own verdict is the proof, everybody whose old approval still stands there has to approve again, or somebody dismisses that approval.
- **Avoid "branches must be up to date before merging" together with required approvals.** Every move of the base needs a branch update, the update is a push by Hail, and the push asks for new approvals. On a busy base that has no end. A merge queue does not have this problem.
- **A merge queue** needs `merge.mode: queue` (`merge-queue-required`), and `merge.strategy` must be a method the rules allow (`merge-method-not-allowed`); linear history allows `squash` and `rebase`. Neither is looked at when a person merges (`manual`, `dry-run`).
- **Signed commits:** the code host must call every commit of the pull request verified, also for a squash merge (`commits-not-signed`). Hail looks at them for a bound account too, because shadow mode tries no merge that the code host could refuse. Hail does not sign its own commits, so a pull request it has fixed needs a person on such a branch. Hail is stricter than GitHub in one case: it refuses a commit that GitHub shows as partially verified.
- **Signed commits and `merge.strategy: rebase` do not go together** (`rebase-loses-signatures`), for a bound account too. GitHub writes the commits of a rebase merge anew and cannot sign them; see [signature verification for rebase and merge](https://docs.github.com/en/authentication/managing-commit-signature-verification/about-commit-signature-verification#signature-verification-for-rebase-and-merge), checked on 2026-12-25. Use `squash` or `merge`. A merge queue uses its own method, which Hail does not check.
- **Resolved conversations** need no check of their own: `threads-resolved` asks for more than the code host does. Where this rule is on, or Hail cannot read whether it is, every thread counts, [whoever opened it](#whose-comment-thread-blocks).
- **What Hail cannot check refuses** (`host-rules-bypass`), unless the account is bound: code owner review, required deployments, reviews by a named team, and restricted pushes among others. For a head in a fork the last pusher is not visible, so required approvals refuse there.
- **Whether Hail may push to the branch can be unknown** (`push-permission-unknown`): on GitHub with classic protection, when nothing shows that Hail's credential may write contents. The code host then says that Hail may not push, whatever the rules are. In live mode this refuses until the account may write contents. In shadow mode, where a credential that only reads is the right one, it stays an open condition of the decision, so Hail says `would-merge-if` and never `would-merge`. See [the GitHub page](forges/github.md#who-may-push-to-a-branch-with-classic-protection).
- **Unknown is never a pass.** Rules that could not be read just now are waited for, and the wait has an end. Rules that Hail may not read refuse (`required-unread`), unless the code host says that the account cannot bypass them. Only a code host that has no way to tell its rules is not asked.
- **For a fix that shadow mode only stored,** nobody can have approved the commit. Where the rules ask for approvals, the record names them as an open condition (`approvals-after-push`), whoever approved the pushed head. Where they ask for signed commits, the record says that Hail would not merge, because Hail does not sign the fix. A rule that refuses still refuses there.
- **Hail never works out code owners itself.** It does not read the `CODEOWNERS` file. Where the account is bound, the code host's verdict covers them; everywhere else a rule that asks for them refuses.
- **When bots open every pull request and no person reviews,** a rule that requires approvals can never be met, and Hail does not get around it. Such a repository should not require approvals on the code host. The setup meant for it is a required status check that Hail publishes at the head after its reviews passed: see [Hail's own check](checks.md#hails-own-check). It is off by default. Do not require it before Hail has published it once, or every pull request waits for it.

### The merge's own conditions, in order

| #   | Condition         | Holds when                                                                    | Otherwise                                                             |
| --- | ----------------- | ----------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| 0   | settled           | The pull request is not already merged or closed.                             | Stop silently, before anything else is looked at.                     |
| 1   | gate              | The gate passed, and for exactly the expected head.                           | The gate's own stop; stop silently when the pass is for another head. |
| 2   | pull request      | It is still open at the expected head.                                        | Stop silently (already merged, closed, a new head).                   |
| 3   | kill switch       | The operator has not stopped all merging.                                     | Wait until it is lifted, with one notice.                             |
| 4   | window            | Now is inside a merge window and outside every freeze.                        | Wait until merging opens, with one notice.                            |
| 5   | strategy and mode | The repository allows the configured strategy and offers the configured mode. | Refuse (a configuration problem).                                     |
| 6   | queue             | In queue mode: the queue has not already rejected this head.                  | Refuse.                                                               |
| 7   | already requested | The queue entry or auto-merge this plan would create does not exist yet.      | Stop silently.                                                        |

**The kill switch.** `hail kill-switch on` stops every merge by every worker on the same database; `hail kill-switch off` allows merging again and `hail kill-switch status` says how it stands. Each change is stored with who made it and when. The switch is read from Postgres at every merge decision. While it is on, a pull request that is ready waits, with one notice; switching it off wakes the waiting merges, and each of them also looks again every 15 minutes. **Whoever can write to the database can use the switch:** the command asks for no other permission, and the name it stores is the one the person gave. A stored value that Hail does not understand counts as on, and when the switch cannot be read nothing is merged: the merge is tried again with growing pauses, and after `jobs.max_attempts` tries it ends with one notice (`kill-switch-unreadable`). It also takes out of a merge queue what Hail put there, at once. What a person queued, or armed for auto-merge, can still merge on the code host. In shadow mode the merge step asks for the switch too, so what it says it would do is held in the same way.

There is **one switch per database** (per schema, with `--schema`), and on purpose. Instances that share a database share its job queue, and any of them may own a repository a minute from now. A stop that held for one instance would end when another took over, and could not be set for an instance that has died. So neither `on` nor `off` asks who owns a repository. `off` wakes the waiting merges of every instance, and each of these jobs still checks ownership and consent before it does anything. To stop merging for some repositories only, give them a database or schema of their own, or set `merge.mode: manual` for them.

The gate comes first on purpose: without consent Hail does nothing on a pull request, and posting a notice is doing something.

A quiet stop from the gate reaches the merge with the gate's expiry and the notice due at that expiry; past it the gate's answer is already a refusal with that notice.

The gate is built with `gateForMerge(mergeConfig)`, so it knows whether this merge needs an up-to-date branch (the sync policy, or the `fast-forward` strategy) and who may update it. The gate, the merge, reconcile and re-drive all ask the same rule; none keeps conditions of its own.

### What a refusal leads to

| Stop     | Meaning                                                              | Notice                                                  |
| -------- | -------------------------------------------------------------------- | ------------------------------------------------------- |
| `skip`   | Nothing to do.                                                       | Never.                                                  |
| `route`  | Another job takes over (review, conflict resolution, branch update). | No.                                                     |
| `retry`  | A transient condition (a rate limit, a result for another head).     | No.                                                     |
| `wait`   | Look again at a stated time.                                         | For a closed merge window, a freeze or the kill switch. |
| `park`   | Wait for an event.                                                   | When a person can unblock it.                           |
| `refuse` | A person must act.                                                   | Always.                                                 |

**What wakes a parked gate.** An event it waits for: a check that reports, a review, a label, a command, a new commit, or a draft marked ready. Without any event it looks again every hour, because an event can get lost. Without webhooks nothing reports checks, so a gate that waits for them looks every `polling.checks_interval` (default 5 minutes). An event is never evidence; the gate reads every fact again. A look asks the code host for 14 things, which is about 20 to 25 requests on GitHub, so 100 parked pull requests use about 2,500 requests an hour, half of GitHub's usual limit of 5,000. The hour is fixed. Looking again does not extend the limit of the stop. A running `hail worker` starts the hourly look, within about a minute. Without webhooks, a wait for an external reviewer that answers with a check looks again after the same hour ([details](reviewers.md#2-describe-the-reviewer)).

A notice is posted once per reason and head. Notices are built from fixed text, counts and codes; pull request text (for example the reason written in a hold marker) is never repeated in them.

### Wedges: when the code host stops answering

Code hosts sometimes get stuck. Each known case has an age limit and ends in one notice instead of an endless wait or a premature refusal.

- **Mergeability unknown.** After a push a code host may report "unknown" while it computes. The gate answers "wait"; the merge bounds that wait. Hail waits quietly up to `merge.mergeability_wait`, measured from when the head was first seen. After that it tells a person once and keeps waiting for the answer; it does not refuse the merge on "unknown" alone.
- **A check queued forever** is handled by the checks model; see [checks](checks.md).
- **A stuck merge-queue entry** is reported after `merge.queue_stuck_after` (below).

### When a person requests changes

A review with "Request changes" blocks the merge when the person can write to the repository or has a role in Hail ([whose request blocks](#whose-request-blocks)). It stands until one of these happens:

- the same account approves (matched by account id);
- somebody who may use `bot:unhold` dismisses the review on the code host;
- somebody who may use `bot:unhold` comments `bot:clear-review <review id>`. The command clears that one review and never a hold. It is audited. Write one line per review to clear several. `bot:clear-review account:<account id>` clears every request that account made before the comment. A later one stands.

The person who wrote the pull request can clear a request on it too, when they may use `bot:unhold`. A hold works the same way.

When the pull request is already in the merge queue, a request takes Hail's entry out, like a hold.

New commits do not lift it. Neither does the code host when it dismisses the review by itself because of a push, nor a dismissal by anybody else. **An approval that was dismissed lifts nothing any more,** whether the code host dismissed it because of a push or a person did: the reviewer approves again, or somebody clears the request.

**Does your code host dismiss approvals after a push?** Then a request that its reviewer had lifted by approving stands again after every push, also after a push by Hail, until that reviewer approves once more. A request cleared with `bot:clear-review` stays cleared.

When Hail cannot tell who dismissed a review or what the review had said, it still stands. Hail never dismisses a review.

The notice names each such reviewer by account id (the first five) and says whether the account is trusted. It shows the command ready to copy. It never repeats what the review says.

#### Whose request blocks

| Who requested changes                                                          | Does it block?                                                            |
| ------------------------------------------------------------------------------ | ------------------------------------------------------------------------- |
| An account with write access or more on the code host                          | Yes.                                                                      |
| An account with a role in Hail ([authorization](authorization.md))             | Yes.                                                                      |
| An account whose role or access cannot be read, or not asked on this code host | Yes. The notice says so, so an outage does not stop the merge in silence. |
| Anybody else                                                                   | No. One comment for each such account tells people, before Hail merges.   |

**A fault that may pass is no answer.** After a rate limit or an error of the code host Hail reads the role again and merges nothing until it knows; nobody gets a notice about a request then. In the merge queue the entry stays during that time, [but not for long](#the-merge-queue).

On a public repository anybody can submit a review, so a stranger's request alone does not stop your merges. The comment gives the id of the account and of the review, mentions the people in [`mentions`](configuration.md#mentions), and says how to stop the merge. It never repeats the review, and the text of the review never reaches the fixer. **Hail does not wait for an answer to that comment.** If a person has to look first, use the setting below or a [merge mode](#strategy-and-mode) in which a person merges.

To let every person's request and every person's comment thread block, set this for the repository:

```yaml
approval:
  change_requests: everyone
```

If the code host itself requires reviews, clearing a review in Hail does not change its state there. Dismiss it on the code host instead.

Reviews by bot accounts, also by one listed in [`foreign_bots`](configuration.md), are judged by the [external review](reviewers.md), not here: a request for changes by a bot that is no configured reviewer blocks nothing, and Hail does not mention it. Only the GitHub adapter reports who dismissed a review; elsewhere use the command.

#### Whose comment thread blocks

The same accounts decide which comment threads on the changes block the merge. Who **opened** the thread counts, by account id:

| Who opened the thread                                                                      | Does it block until it is resolved and answered? |
| ------------------------------------------------------------------------------------------ | ------------------------------------------------ |
| An account with write access or a role in Hail, or one whose access cannot be read         | Yes.                                             |
| Hail, a configured external reviewer, and any other bot or app, such as a security scanner | Yes, whatever the bot may write.                 |
| An account without an id, or one the code host does not clearly call a person              | Yes.                                             |
| Any other person                                                                           | No, unless somebody who counts replied in it.    |

- **To make a stranger's thread count, reply in it.** The reply of a person with write access or a role, or of a configured external reviewer, is enough, whatever it says. From then on the thread has to be resolved. In the merge queue such a reply takes Hail's entry out.
- **People are told before the merge.** The one comment per account also names its open threads, with links. Threads that come later are named together, in one further comment for each look at the pull request. After the first comment at most three more name later threads; the rest are only logged, and the merge goes on.
- **The comment informs, it does not delay the merge.** Hail does not wait for an answer to it. When you want time to look, comment `bot:hold`.
- **A scanner that runs as an ordinary user account counts as a stranger,** when it has neither write access nor a role in Hail. Its threads block only when it is listed as an [external reviewer](reviewers.md) or, as a bot of somebody else, in [`foreign_bots`](coexistence.md).
- **Every thread counts** with `change_requests: everyone`, where the code host requires resolved conversations, and where Hail cannot read whether it does. Only the GitHub adapter reads that rule, so on every other code host every thread counts.

### What the fixer gets of such a request

While the request of an account that may use `bot:fix` stands, every run of the fixer gets it: the text of the review, and each open comment that the same account made in it. All of it is quoted as data, and the fixer has to answer each point. A comment is answered in its thread, the review's text in the summary of the round.

- The request alone does not start the fixer, unless the repository [switched that on](#start-the-fixer-by-itself). `bot:fix` does, and the notice says so.
- A point that a round settled goes along as context only. It is work again when the reviewer replies in that thread or changes the text, or when somebody comments `bot:fix`.
- The fixer's answer does not lift the request. Only the ways above do.
- A review by anybody else does not reach the fixer, whoever starts it, and an account whose role cannot be read counts as a stranger here. The findings of a configured [external reviewer](reviewers.md) reach it on their own way.
- In shadow mode only the first round gets the request, because the later ones work on a commit that is not on the code host.

### Start the fixer by itself

With `fix.on_change_request: true` a request for changes starts the fixer without a command. This is off by default.

- **Who:** only a person who may use `bot:fix`, by account id. A stranger, a bot, an external reviewer and an account whose role cannot be read start nothing, whatever the setting says.
- **How often:** once per review. Submitting or editing the same review again starts nothing, on this commit or a later one. A new review may start the fixer again. When a round for something else was already given the review, it starts none of its own.
- **When the run cannot finish:** a job that comes back because no checkout could be made, every runner was used up or the worker stopped goes on with the same review, inside the usual limits for retries. After an answer, usable or not, Hail does not try again by itself, and neither does it when a new commit arrived while the job waited. `bot:fix` starts another round at any time.
- **Read again:** directly before the run and once more before the push. When the review was dismissed, approved, edited or hidden by then, when its author lost the role, or when that cannot be told, nothing is run or pushed. The work of a stopped run is kept. An edit by the author counts too: comment `bot:fix` after correcting a review.
- **Never** while a hold is in force, on a pull request by an author who is not trusted, or when the head is in a fork.
- **Limits:** the round counts like any other, against the same limits and budgets.
- **Other code hosts:** it works on GitHub only, because no other adapter can tell whether a review was edited.

The request itself goes on blocking the merge until one of the ways above lifts it.

## Strategy and mode

**Strategy** is per repository: `squash`, `merge`, `rebase` or `fast-forward`. It is validated against what the repository allows. `fast-forward` is not built yet. `fast-forward` always needs an up-to-date branch.

**Mode** says who performs the merge:

| Mode         | What Hail does                                                                 |
| ------------ | ------------------------------------------------------------------------------ |
| `direct`     | Calls the code host's merge, naming the expected head commit.                  |
| `auto-merge` | Arms the code host's own auto-merge. Not built yet.                            |
| `queue`      | Adds the pull request to the code host's merge queue and tracks the entry.     |
| `manual`     | Only marks the pull request ready (status, label or comment). A person merges. |
| `dry-run`    | Writes nothing and logs the plan.                                              |

Every mode goes through the same gate and the same conditions.

### The commit message

For `squash` and `merge`, the title and body come from operator-written templates with the placeholders `{number}`, `{title}`, `{head}`, `{short_head}` and `{base}`, plus configured trailer lines.

- The message is built from trusted fields only. The pull request title is used only when its last editor is trusted; otherwise `{title}` becomes `Merge pull request #<n>`.
- Every substituted value is forced onto a single line, so no field can add a trailer or a paragraph.
- An unknown placeholder or a malformed trailer is a refusal, not text passed through.
- The body is never empty: without a template it is `Head commit: <id>`. Both parts pass the outbound guard, which removes secrets.
- Hail sends the message to GitHub. The other adapters send none yet, so the code host writes its own.
- **A merge queue takes no message.** GitHub then writes its default one. For a squash merge that is, unless the repository's settings say otherwise, the title and message of a single commit, or the pull request title and the list of commits. Text from commit messages then reaches the base branch without a check. Set the default for squash merges on GitHub to the pull request title. `hail config check` warns when templates are set together with `merge.mode: queue`.
- With `rebase` the commits themselves reach the base branch, with their own messages.

### Deleting the branch

With `merge.delete_branch`, the head branch is deleted after a confirmed merge. Directly before the deletion the pull request, the opt-in, the comments and who uses the branch are read again, and once more when the turn of the request comes: only a pull request that is merged at the expected commit loses its branch, a comment that says `off` keeps it even when no event of it arrived, and what cannot be read is kept. The branch is also kept when:

- another open pull request merges into it, or comes from it (one to `main` and one to `release/1`, for example), because deleting it would end that one;
- it is the repository's default branch;
- **one of these could not be read**;
- it belongs to a fork;
- it is the base branch, is listed in `merge.base_branches` (exact names) or matches `merge.protected_branches`;
- the code host refuses the deletion, for example because the token may not delete it or a rule protects it (`refused-…`);
- it no longer points at the merged commit, because somebody pushed after the merge. On GitHub and Azure DevOps the request itself names the commit, so a push in the last instant is safe too. On the other code hosts Hail reads the branch right before it.

Hail records the merge as done before it touches the branch, and tries the deletion once. When that goes wrong or its outcome is not known, the log says `outcome-unknown` and the branch may stay: delete it by hand. A finished merge never becomes a failed job because of its branch.

Keeping a branch never blocks the merge. The log says why it stayed (`merge.branch`, `reason`).

Hail makes no branches of its own, and it deletes none of a pull request that somebody merged without Hail. For those the code host has a setting (on GitHub "Automatically delete head branches"). Hail need not know whether it is on: a branch that is already gone is left alone.

## Base drift

Whether a head that is behind its base must be updated is one decision (`decideBaseDrift`), asked by the gate's `mergeable` predicate:

- If being up to date is not required (`merge.sync.require_up_to_date` is off and the strategy is not `fast-forward`), drift is ignored. Conflicts are checked first, by the same predicate.
- If it is required, `merge.sync.policy` decides: `merge-base` routes to a branch update, `require-human` and `never` ask a person.
- **When the base branch uses a merge queue, being behind never asks for an update,** also before the pull request is in the queue: the queue tests it on top of the latest base itself. Only a conflict asks for one.
- The question is asked only when the answer is needed. GitHub's own merge status names one reason at a time and never says that a branch is up to date, so Hail then compares the base branch with the judged head there (one request per look). GitLab says it with the mergeability. The adapters of the other code hosts do not say it yet: there the answer stays unknown.
- "Could not find out" is never read as "up to date": it is a wait with an expiry, and a refusal with a notice after it.

Two rules keep this safe:

- **A branch update is a merge of the base into the head. Never a rebase, never a force-push.** A review binds to a commit, and history that was reviewed is not rewritten.
- **A branch is updated only at the review/gate point,** never in reaction to every push to the base. A new head voids the review; updating on every base push would make busy pull requests invalidate each other without end. After an update, the approval either carries (when the update is provably a clean merge that does not touch the pull request's files) or the head is reviewed again. **Carrying is not built yet:** today every update needs a new review and a new approval, whatever `approval.carry_on_base_merge` says.

## The merge order

Two pull requests that change the same files cost more when they become ready together: the first one merges, the second one is behind or in conflict, is updated and has to be reviewed again. So they take turns. A pull request that is about to merge, or to be brought up to date for it, waits (`merge-turn`) while another one for the same base branch that changes the same file was ready first and is on its way.

- **Ready first goes first.** Everybody waits only for one that was ready earlier, so two never wait for each other. Only the one in front is brought up to date with the base; those behind it are not.
- **A person's order comes before that.** Where [`website.changes`](configuration.md) is on, a person can put a pull request next or at a position, and all in the line look again. A pull request marked "not now" is neither merged nor brought up to date by Hail (`not-now`), whatever `conflict_order` says, until somebody changes that. One that is skipped after its hour loses the place a person gave it.
- **An hour at most** (`queue.conflict_wait`), counted from when the turn of the one in front came. Then it is skipped and the next one goes ahead, one and not all. Nobody waits longer than that time for each one before it. Set it longer than your slowest checks plus one review; `hail config check` warns below 15 minutes.
- **Only one that a machine still works on keeps its place:** a running check, a review of the new commit. Whoever needs a fix or a person holds nobody back: also one whose check waits for an approval, whose external reviewer is late or paused, or whose update ended in a notice. The one in front leaves the line then, and when it is merged, closed, on hold, pointed at another base branch or no longer opted in. Those behind it look again at once, and also when it gets a new commit. It comes back at the end.
- **One that waits gets no comment.** `hail status` says it: "It waits for #12, which changes the same files (`queue.conflict_order`)." Only the one that was skipped is told so, once.
- **It is an order, not a safety rule.** It never lets anything merge that the gate would not. Files that cannot be read count as shared; when the order itself cannot be read, the merge goes ahead. When the code host only fails for a moment, the pull request keeps waiting and looks again after five minutes, up to the same hour.

It works in live mode and for `merge.mode: direct` only: a merge queue has an order of its own, and in the other modes Hail merges nothing. Only "not now" counts in every mode.

**What it costs.** Nothing at the code host for a pull request that is alone in the line. With others in front: one read of its own changed files, where no rule has read them already, one for each in front whose files are not known yet, and one read of each in front that changes the same files, until one is found that it waits for. While it waits, nothing. A waiting pull request looks again once an hour at most, and that look costs what every look of the gate costs.

A file that everybody only adds lines to makes unrelated pull requests wait for each other. Leave it out:

```yaml
defaults:
  queue:
    conflict_ignore: [CHANGELOG.md]
```

`conflict_order: serial` lets all pull requests of a base branch take turns, whatever they change; `off` none.

## Carrying out a plan

The merge is idempotent and verified.

1. **One effect per thread and head.** The effect key is `(thread, head, merge)`. The record moves from reserved to attempted (before the call) to confirmed. When the turn of the merge has come and everything was looked at once more, the attempt is marked as leaving, under the claim of the job, and then the request goes out. When the mark cannot be written, nothing is sent.
   This holds in shadow mode too: the mode can change at any moment, so the attempt is on record before the call, whatever the mode. When the mode is no longer the planned one, nothing is sent and the job plans again.
2. **The call names the expected head.** Where the code host has no such guard, the adapter re-reads the head immediately before merging.
3. **The last look.** After the merge is planned and before the call, the head, checks, review threads, people's reviews and the external verdict are read again and judged by the same predicate list. Then come the repository's owner, consent, and the holds in force, in that order. Whatever cannot be read there means no merge: the job is retried, or the gate decides again. The merge may then wait behind other writes of the same account. When its turn comes, the owner, the kill switch, consent with the full stop, the base branch, the holds, new comments and the write mode are read once more, directly before the request. **The checks, the reviews and the threads are read again beside them.** When the merge would not be planned any more, nothing is sent and the gate judges the commit again (`facts-changed`), a minute later each time. After the fifth time for one commit Hail stops with one notice that names what kept changing (`facts-changed-often`); `retry` or a new commit starts the count again. With `merge.mode: manual` the comment that the pull request is ready gets the same look when its turn comes. After a wait of more than 10 seconds plus twice the gap between two writes (`pacing.write_spacing`, doubled for a while after a secondary rate limit) nothing is sent, and the merge is planned again from the start. Its look then may take 10 seconds; the limit is measured again after it, and the owner and the job's claim are asked once more at the very end. An error before the request left sends nothing and is tried again. The gate starts again a minute later (`merge-waited`). After the fifth time for one commit Hail stops with one notice (`merge-waited-often`), and `retry` starts the count again. Each of these looks is logged as `merge.last-look` with its result and how long it took (`ms`); one that takes longer than 10 seconds sends nothing, and the job is tried again. Shadow mode sends nothing and does not make this second look.
4. **The pull request is read again after the call,** and that read decides what happened (`interpretMergeResult`):

| The call said               | The re-read shows              | Result                                                                                                                                                                    |
| --------------------------- | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| anything                    | merged at the expected head    | Merged. Confirm the effect.                                                                                                                                               |
| anything                    | merged at another head         | Not a success. A person is told.                                                                                                                                          |
| success                     | still open                     | Unconfirmed: read again later; after the last read, a person is told.                                                                                                     |
| no usable answer            | still open                     | Unconfirmed: read again later, **do not call again**.                                                                                                                     |
| no usable answer            | still open after the last read | Still unknown: keep the attempt on record, **never call again** for this head, and tell a person once. A retry command is answered with exactly that and changes nothing. |
| success or no usable answer | unreadable                     | Unconfirmed.                                                                                                                                                              |
| rejected: head mismatch     | open                           | The head moved; stop silently.                                                                                                                                            |
| rejected: conflict          | open                           | Route to conflict resolution.                                                                                                                                             |
| rejected: other             | open                           | A person is told.                                                                                                                                                         |
| rate limited                | any                            | Retry later without spending an attempt.                                                                                                                                  |

A call that errored after the request was sent has an **unknown** outcome, not a failed one. It is settled by reading. A job that finds an attempt that may have left (after a crash, a retry or a duplicate) confirms by reading and never sends a second call for the same head. When a job learns after recording the attempt, but before the request left, that it may not send any more, it takes the attempt back while the job is still its own. When it has lost the job it can write nothing; the next job sees that the attempt was never marked as leaving, takes it back and plans the merge anew. A crash between the mark and the request leaves an unknown outcome, although nothing was sent: it is settled by reading. So is an attempt from a version of Hail that wrote no mark.

For `auto-merge` and `queue`, the re-read looks for the armed flag or the queue entry instead of a merged state.

After a confirmed merge the waits of the pull request are dropped and the branch is deleted where that is safe. Hail does not revert automatically.

## The merge queue

In `queue` mode Hail also follows an entry that somebody else made. It never removes that one, and looks every five minutes whether it is still there, or every minute while the queue may wait for [Hail's own check](checks.md#in-a-merge-queue). After `merge.queue_stuck_after` one notice says that it is stuck, and Hail goes on looking. When the code host reports a merge, Hail records it. When the entry is gone without a merge, Hail posts one notice, with the reason where the code host gives one, and does not queue that commit itself: a new commit or a retry by a person does that.

Its own entry Hail tracks step by step (`nextQueueStep`):

| Observation                                          | Step                                                           |
| ---------------------------------------------------- | -------------------------------------------------------------- |
| Still queued                                         | Keep waiting.                                                  |
| A hold is in force                                   | Dequeue; back to the gate, which posts the notice of the hold. |
| The base branch changed                              | Dequeue; back to the gate, which decides on the new branch.    |
| Merged                                               | Done.                                                          |
| No longer in the queue, pull request open, same head | Evicted: record the failure, post one notice.                  |
| Marked unmergeable, or the entry is for another head | Evicted: dequeue, record the failure, post one notice.         |
| The head moved                                       | Superseded: dequeue if still queued; the new head starts over. |
| Queued longer than `merge.queue_stuck_after`         | Stuck: post one notice and keep tracking.                      |
| Unreadable                                           | Nothing changes; look again.                                   |

- **An eviction is a fact bound to the head.** Hail will not enqueue that same commit again by itself: a pull request the queue keeps rejecting is not fed back in a loop. A new head, or a person asking for a retry, clears it. That holds also when a hold, a request for changes or a stop came before Hail saw the eviction: an entry that is gone and that Hail did not take out itself counts as thrown out, and so does one whose reason is not known. On another base branch than the one it was queued for, the same commit may be queued again: what the queue did there says nothing about the new branch.
- **The notice says what failed in the queue.** The checks of a queue run on a commit the queue builds, so they do not show on the pull request. Hail reads the last removal from the code host, the failed checks at that commit, and what failed first in each: the test, or the file that did not load, with its error, file and line. The line comes from the remarks a check attaches to the code (annotations) and is named only when they belong to that failure. A queue can test several pull requests in one commit, so the notice does not say whose fault it is. What cannot be read is said to be unread. Only the GitHub adapter reads this today.
- **A failure outside the code can be run again.** It counts as one only when that is proven for every failed check: GitHub's record of the job shows that the runner went away or was shut down while no step had failed, or the only steps that failed prepare the job (the checkout, setting up a tool, installing dependencies) and show a network error. A network error in any other step, a check that names a file of the repository, one that ran out of time and everything unclear count as a real failure. Then Hail asks the code host to run the failed jobs again. It then waits, at most `checks.wait_timeout`, and posts its one notice at the end: they passed, they failed again, or there was no result in time. `checks.rerun.infrastructure` bounds the re-runs per commit, over all attempts of the queue. A re-run does not put the pull request back into the queue; a person does that with a retry. This is off by default. It needs `allow_ci_reruns: true` on a GitHub forge and a permission that Hail does not ask for otherwise; see [Re-running checks](forges/github.md#re-running-checks). Without it the notice says that it was not done.
- **A hold takes the pull request out of the queue,** whether it was placed by command or written into the description, and so do a person's [request for changes](#when-a-person-requests-changes) and a review thread that is open or in which somebody [objected to Hail's answer](reviewers.md#a-comment-after-hails-answer). Such a thread counts here when the external reviewer, any other bot or app, or somebody who can write to the repository or has a role in Hail opened it or wrote in it, and when Hail cannot tell who did or cannot read their access. A thread in which only people without such access wrote does not take a queued pull request out, nor does one that the gate itself passes over ([a stranger's comment thread](#whose-comment-thread-blocks)); people are told about a new one. Every look reads the comments too, so a hold that no job has handled counts. Hail looks as soon as the comment, the edit or the review arrives, and at every regular look. **Holds that cannot be read count as a hold:** Hail reads them again for a while (below) and then takes the pull request out, without a notice of a hold, because nobody placed one. When the hold is lifted, or the holds can be read again, the gate decides again and the same commit may be queued again. The code host may finish a merge in the moment before Hail asks; that merge stands. Hail takes out only entries it made: it does not touch one a person made.
- **A changed base branch takes it out as well.** At every look Hail compares the base branch with the one it queued the pull request for, and checks that it still merges into that branch. It does not count on the code host to drop the entry. The gate then decides again.
- **A stop takes Hail's entry out.** When consent is withdrawn, the author is no longer allowed, the repository goes to shadow mode, is switched off or taken out of the configuration, or the kill switch is switched on, Hail takes its own entry out of the queue. Besides that it writes only two things: the one answer to an `off` ([ADR 0013](decisions/0013-off-by-comment-is-a-full-stop.md)), and [its own check](checks.md#in-a-merge-queue) on the queue's commit, which it sets back to pending when a hold, an `off` in a comment, a person's request for changes, an open thread or the kill switch is in the way ([ADR 0010](decisions/0010-leaving-the-merge-queue-after-a-stop.md), [ADR 0011](decisions/0011-taking-back-the-check-on-a-queue-commit.md)). A label, a comment and the kill switch act at once, a changed configuration at the next look, within five minutes.
- **What cannot be read counts as a stop or a hold, after a while.** Hail reads again first, so that one fault does not empty the queue: twice within seconds when the code host refuses (forbidden, not found), for two minutes after any other error, and until the reset after a rate limit, five minutes at most. Then the entry comes out, and the gate queues the commit again later.
- **A request without an answer is settled first.** When the answer to Hail's own request got lost, Hail looks whether the entry is there and is its own, before it looks at stops and holds. So such an entry comes out like any other.
- **Only its own.** Before it takes an entry out, for a hold or for a stop, Hail compares the entry with its own record: the account that queued it, and the entry's id, or the commit and the time it was queued. An entry that is somebody else's, or not certain, stays. When the pull request is on hold then, one notice says that it is in the queue by somebody else's hand.
- **A held pull request that does not leave the queue** within two minutes gets one notice that says how to take it out by hand. Hail keeps trying every minute.
- **An entry that cannot be read** is looked at every five minutes. After half an hour one notice says so, and Hail keeps looking. When it can be read again, the clock starts over.
- **When the removal after a stop does not succeed** within two minutes, one notice asks a person to take the pull request out. After withdrawn consent and in shadow mode Hail posts nothing, so there only the operator sees it: the metric `hail_merge_queue_not_left_total` and the log event `merge.queue_left.warn`.
- **When a repository is switched off** or taken out of the configuration file, a running worker first takes Hail's own entries out and drops the repository then ([ADR 0012](decisions/0012-ending-what-hail-started-before-a-repository-is-dropped.md)). It logs `merge.queue_leaving` with the pull request numbers. An entry that does not come out within two minutes gets one notice on its pull request. A worker that starts only after the change does the same, when its instance held the repository last and no other instance holds it now. Otherwise it logs once, with the repository and the pull request numbers: `merge.queue_left_behind.warn` when a person must take them out, `merge.queue_left_elsewhere` when another instance holds the repository. While no worker runs, nothing takes an entry out. So when no worker runs in the loop, set `mode: shadow` first, wait until the entries are gone, then set `mode: off`.
- **Hail dequeues before it pushes.** It never pushes to a branch whose pull request sits in the queue; when it cannot tell whether it does, it does not push.

## Merge windows and freezes

- `merge.windows`: weekly periods in which merging is allowed, each with days, a start and end time, and a fixed UTC offset. A window may run past midnight. With none configured, merging is always allowed.
- `merge.freeze`: periods in which nothing merges. A freeze wins over a window.
- A window or freeze that cannot be understood closes merging rather than being ignored.
- Outside a window Hail waits, says so once, and merges when merging opens again.

Windows use a fixed UTC offset, not a named time zone, so they do not follow daylight-saving changes.

## Configuration keys

These are the keys the logic expects. [configuration.md](configuration.md) is the reference: it has the defaults and marks each key that has no effect yet.

| Key                             | Meaning                                                                      |
| ------------------------------- | ---------------------------------------------------------------------------- |
| `merge.mode`                    | `direct`, `auto-merge` (not built yet), `queue`, `manual` or `dry-run`.      |
| `merge.strategy`                | `squash`, `merge`, `rebase` or `fast-forward` (not built yet).               |
| `merge.base_branches`           | Branches merged into besides the default branch.                             |
| `merge.delete_branch`           | Delete the head branch after a merge, where safe.                            |
| `merge.protected_branches`      | Names or globs of branches never deleted or pushed to. `*` also matches `/`. |
| `merge.title_template`          | Commit title template.                                                       |
| `merge.body_template`           | Commit body template.                                                        |
| `merge.trailers`                | Trailer lines appended to the commit body.                                   |
| `merge.sync.policy`             | `merge-base`, `require-human` or `never`.                                    |
| `merge.sync.require_up_to_date` | Whether the head must contain the base before merging.                       |
| `merge.windows`                 | Weekly merge windows.                                                        |
| `merge.freeze`                  | Freeze periods.                                                              |
| `merge.mergeability_wait`       | Quiet wait on "mergeability unknown" before a person is told.                |
| `merge.queue_stuck_after`       | Age at which a queue entry is reported as stuck.                             |
