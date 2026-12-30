# Checks

Project Hail (HAIL: Human AI Loop) treats the checks on a pull request as a typed model, not as a single "CI is green" flag. This page describes that model and the rules Hail applies to it. Hail is pre-alpha: what is described here is the pure decision logic in [`src/pipeline/checks`](../src/pipeline/checks). The merge gate of `hail worker` applies it to the checks it reads from the code host.

Everything on this page is decided by rule. No model is asked whether checks passed, whether to wait, or what kind of failure something is.

## What a check is

A check is one named result at one commit: a check run, a commit status, a pipeline job or a build policy, depending on the code host. Each adapter reports them in one shape, and Hail normalises every result to one of ten states:

| State       | Meaning                                                                      |
| ----------- | ---------------------------------------------------------------------------- |
| `pending`   | Queued; not started.                                                         |
| `running`   | In progress.                                                                 |
| `success`   | Completed and passed.                                                        |
| `failure`   | Completed and failed. Also used when the result is unusable (see below).     |
| `cancelled` | Stopped before it finished.                                                  |
| `timed-out` | Ran out of time.                                                             |
| `skipped`   | The CI system decided not to run it.                                         |
| `neutral`   | Completed without a pass or fail opinion.                                    |
| `stale`     | A result exists, but for a different commit than the pull request's head.    |
| `missing`   | The check is required and nothing has reported under its name for this head. |

Rules of normalisation:

- **A result binds to a commit.** A result that names another commit is `stale`, whatever it says. The comparison is exact.
- **Unusable is not success.** A completed result with no conclusion, or one the adapter could not interpret, is a `failure` marked `unknown-conclusion`. A result waiting for a person (for example a run that needs approval) is a `failure` marked `action-required`.
- **One result per identity.** A check's identity is its name plus the stable id of the producer (the app or integration id the code host reports), not the display name of the source, which whoever posts a result can choose. A result with no producer id has no identity: such results are never merged with each other and satisfy no requirement. A result that names no commit is stale. When several results share an identity:
  1. a higher run attempt replaces a lower one, whatever either says, so an old attempt's success does not outlive a newer attempt's failure at the same commit;
  2. otherwise an unfinished result beats a finished one (a re-run is under way);
  3. otherwise the latest completed result wins;
  4. where no order can be established, the worse state wins.
- Results from different producers never replace each other.

## Which checks are required

The required set for a head is:

> the checks the code host requires for the base branch (when the adapter can read them) ∪ (`checks.required` − `checks.ignore`)

- An entry is a check name, or a glob where `*` matches any run of characters and `?` exactly one. Nothing else is special. Names the code host requires are taken literally, except where that host has patterns itself (Gitea, Forgejo).
- **What the code host requires is read from it, not guessed from what reported.** So a check that the host requires and that has not started yet is waited for, also when the configuration does not name it. GitHub, Gitea and Forgejo can be asked; for the other adapters this is a stated gap (`requiredChecks` in their capability tables).
- **Every configured entry is bound to a producer.** A requirement is satisfied only by a result from the producer id it names. A result posted under the same name by anything else neither satisfies it nor hides the real one. A requirement that names no producer is never satisfied: the verdict is `missing` with reason `required-unbound` and a merge stops with a notice asking the operator to bind it. An entry of the code host follows the host's own rule: it is met by the app it names, or by any identified producer when it names none. `checks.ignore` never removes a check the code host itself requires.
- A configured name, or a glob that matches nothing, stays in the set. That is what makes a check that never reports `missing` instead of forgotten.
- A read of the code host's list that failed for a passing reason (a rate limit, a timeout) is repeated; until then the whole set is unreadable.
- **A rule Hail reads and cannot evaluate refuses too.** On GitHub that is a required workflow (`required-workflow`) or a type of rule Hail does not know (`unknown-rule`); see [GitHub](forges/github.md#required-checks).
- **A rule Hail leaves to the code host** (a required deployment, a code scanning result) refuses with `host-rules-bypass`, unless the code host says that the bot account cannot bypass it. Approvals, signed commits, the merge method and the merge queue are checked by Hail; see [the rules of the code host](merging.md#the-rules-of-the-code-host).
- **A list Hail may not read is not an empty list.** When a permission is missing or an answer is unusable, the gate refuses with `required-unread` (the conditions `checks-green` and `host-rules` both do, and the notice says it once), and the log says once what was not read (`checks.required_unread`). The reason: the code host stops a merge only for an account that is bound by its rules, and Hail may be on a bypass list it cannot see. Only when the code host says that the account cannot bypass the rules does the gate go on with what it can see. GitHub says so only per ruleset, by an id that comes with the rules, so on GitHub every lasting failure refuses. The remedy is the read permission that the notice names. Naming the checks in `checks.required` does not lift the refusal, because nobody knows whether the list is complete. `checks.use_branch_protection: false` leaves out the checks and workflows the code host requires; then only the checks you name count. It does not switch off anything else: Hail still reads the rules, still refuses for a part it cannot read or a rule it does not know, and still holds the merge to the [rules about approvals and the merge itself](merging.md#the-rules-of-the-code-host).

## The verdict for a head

The checks verdict always names the head commit it is for and says nothing about any other commit.

| Verdict      | When                                                                                                                                                                                                   |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `unreadable` | The checks, the required set or the head could not be read. Treated as "not green": fail closed.                                                                                                       |
| `red`        | At least one required check failed, was cancelled or timed out.                                                                                                                                        |
| `pending`    | Nothing failed and at least one required check is queued or running.                                                                                                                                   |
| `missing`    | Nothing failed or is running, and at least one required check is `missing` or `stale`; or a result does not count because of [its workflow file](#a-result-with-another-version-of-the-workflow-file). |
| `green`      | Every required check passed for exactly this head.                                                                                                                                                     |

The first row that applies wins. Three points deserve attention:

- **No checks is not green.** An empty required set gives `missing` with the reason `no-checks-configured`, unless `checks.allow_no_checks` is `true`.
- **`skipped` and `neutral` are explicit decisions.** `checks.skipped_passes` and `checks.neutral_passes` say whether each counts as passed. Code hosts differ, and a required check that was skipped because its trigger did not fire is a well-known way for an unverified change to look verified. When a state does not count as passed, the check is treated as failing and needs a person.
- **A check you name is waited for.** A check in `checks.required` that has not reported at this commit counts as `pending` for the merge gate, also when the code host requires nothing and when `checks.allow_no_checks` is `true`. That setting is only for repositories that name no check. When the wait ends, the notice says that a required check has not reported; a misspelled name or a wrong producer looks like this. Checks the code host requires and checks you name both count.
- Only `green` lets a merge proceed.

## What Hail does about it

| Verdict                          | Reaction                                                                       |
| -------------------------------- | ------------------------------------------------------------------------------ |
| `green`                          | Proceed.                                                                       |
| `pending`                        | Wait until the deadline, resuming when a check event arrives. Then block.      |
| `missing`                        | Wait until the deadline (the check may still start). Then block.               |
| `missing` (no checks configured) | Block at once. Waiting cannot change it.                                       |
| `unreadable`                     | Read again until the deadline. Then block. Never proceed.                      |
| `red`                            | Classify each failing check, then re-run, hand to the fixer, or block (below). |

### Waiting is bounded

- A deadline (`checks.deadline`) belongs to one head. Evaluating the same head again never moves it, so a repeated or duplicated job cannot extend a wait. A new head starts a new deadline, and a re-run asked for by Hail gets a full waiting period of its own.
- A wait is a row in the database with an expiry, not a timer in a process. A scheduled tick sweeps expired deadlines; it is safe to run late, twice or concurrently.
- **Stuck checks.** A code host can leave a check queued or running forever. A required check that has been unfinished for longer than `checks.stuck_after` blocks with the reason `checks-stuck`, even before the deadline. A check whose age is unknown is bounded by the deadline instead.

- **A check event only wakes the gate.** Code hosts report a check for a commit, so the event goes to every pull request whose head is that commit and whose loop is under way. Many events become one look for each pull request. Nothing the event says counts: the gate reads the checks itself.

### Failures are classified by rule

| Class            | Rule                                                                                            | Reaction                                                       |
| ---------------- | ----------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| `needs-human`    | Action required, unknown conclusion, or a skipped/neutral result that does not count as passed. | Block.                                                         |
| `cancelled`      | The check's state.                                                                              | Re-run, up to `checks.max_infrastructure_reruns`.              |
| `timed-out`      | The check's state.                                                                              | Re-run, up to the same limit.                                  |
| `infrastructure` | The job log contains one of `checks.infrastructure_markers`.                                    | Re-run, up to the same limit.                                  |
| `flaky`          | The name matches `checks.flaky`.                                                                | Re-run once; a second failure is treated as real.              |
| `real`           | Everything else.                                                                                | Hand to the fixer, or block if `checks.on_failure` is `block`. |

- A failure is `real` unless a rule positively says otherwise.
- Re-runs are counted per check and per head. When the limit is used up, or the code host cannot re-run a check, the reaction is a block.
- When several checks fail, a real failure goes to the fixer first: the fix produces a new head, and every check runs again for it.
- **The fixer gets only what it needs.** For each real failure it receives the check's name, its link and the useful part of its log, and nothing about passing checks.

### The log of a failed check

Hail reads the log from the code host when it starts the fixer. It only reads, and it gives up after 30 seconds. The log then goes through these steps, in this order:

1. **Cleaned.** Terminal codes, invisible characters and the time stamps at the start of lines are removed.
2. **Redacted.** Two kinds of credential are replaced: the values this installation knows from its own configuration, and text with the shape of a credential. Both are also found where colour codes or line breaks split them.
3. **Trimmed.** The lines around the first failure and the end of the log are kept.
4. **Cut** to `checks.failure_log_limit`, which all failing checks of one round share. The logs also take at most a quarter of the fixer's prompt.

Every cut leaves a note such as `[... 212 lines omitted ...]`, so a trimmed log never reads as a complete one.

**Redaction can miss a credential.** Hail does not know the secrets of your CI system. One without a known shape, such as a plain password that a script prints, stays in the text and reaches the agent and its model provider. Keep secrets out of your logs, and use your CI system's own masking. A credential that a tool wraps over many lines can be missed too. Hail reads only the end of a long log. Where that cuts a private key in two, the rest of the key is recognised by its form.

**A log is untrusted text,** whoever opened the pull request, because anything that runs in a check can write to it. It enters the prompt only inside a quoted data block. Hail never runs the fixer for a pull request from a fork, so it does not read those logs.

**When there is no log,** the fixer works from the name and the link, and the prompt says "log not available". This happens when the code host has no such call, when the token may not read logs (GitHub: the Actions read permission), when the log has expired, when another App reported the check, or when the time is up. The event `fix.check-log-unavailable` gives the reason.

### Blocks

Every block has a stable reason code and says what a person can do. The notice is posted once per reason and head.

| Reason                     | Meaning                                                                           |
| -------------------------- | --------------------------------------------------------------------------------- |
| `checks-failed`            | Real failures, and automatic fixing of check failures is turned off.              |
| `checks-need-human`        | A required check ended in a state only a person can settle.                       |
| `checks-rerun-exhausted`   | Cancelled, timed-out or infrastructure failures, and the re-run limit is used up. |
| `checks-rerun-unavailable` | The same, on a code host that offers no automatic re-run.                         |
| `checks-timeout`           | Required checks did not finish before the deadline.                               |
| `checks-stuck`             | A required check has been queued or running for too long.                         |
| `checks-missing`           | Required checks never reported for this commit.                                   |
| `checks-other-workflow`    | The branch holds another version of a required check's workflow file.             |
| `no-checks-configured`     | Nothing is required and merging without checks is not allowed.                    |
| `checks-unreadable`        | The checks could not be read before the deadline.                                 |
| `checks-head-mismatch`     | The verdict and the waiting period are for different commits.                     |

## What the checks prove about a build

Before Hail opens a pull request for an issue, it runs the repository's own commands on the change. Three things can stay open then, and the merge waits until they are settled:

| What is open                                         | What settles it                  |
| ---------------------------------------------------- | -------------------------------- |
| A check failed, and it fails without the change too  | The required checks, or a person |
| Tests failed that fail without the change too        | The required checks, or a person |
| No test could be shown that fails without the change | A person                         |

The required checks settle it when at least one is required, every one of them succeeded on the current head, and that head contains the newest commit of its base or the base branch uses a merge queue. A skipped or neutral check proves nothing here, also when `checks.skipped_passes` lets it pass as green. The one exception is a check that you name in `checks.queue_only` because it runs only in the queue; it counts when the base branch uses one.

A person settles it by approving the current head on the code host. It has to be somebody who may approve merges. Hail asks for this with one comment, and only when nothing else is missing. The approval counts for that commit only.

If the branch often lacks the newest commit of its base and you use no merge queue, `merge.require_up_to_date` lets Hail bring it in, so that nobody has to be asked.

## A result with another version of the workflow file

A pull request can change a workflow and with it its own checks. A result counts only when the branch holds the same version of that file as the default branch has now. For a pull request into a branch listed in `merge.base_branches` it is that base branch instead; see [GitHub](forges/github.md#check-identity). Otherwise the check looks green on the pull request and still counts for nothing. No waiting changes that, so the gate does not wait: it refuses at once, also while other checks run, and says which file it is. A passing check of the same name from another workflow does not stand in for it.

| Reason                     | What is known                                                                                                            | What helps                                                                                               |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------- |
| `checks-workflow-outdated` | The pull request does not change the file. Only its base branch has moved on, and that is the branch Hail compares with. | Bring the branch up to date: merge the base into it and push. The checks then run with the current file. |
| `checks-workflow-changed`  | The pull request changes the file (or adds it).                                                                          | A person has to look at that change and merge. The pull request's own checks cannot vouch for it.        |
| `checks-workflow-differs`  | Neither is known, or the pull request goes into a branch that is neither the default one nor listed.                     | Compare the two versions. Bring the one Hail compares with into this branch, or let a person merge.      |

- **Hail does not update the branch for this.** It updates a branch only where [`sync`](configuration.md#sync) asks for one that contains the tip of its base.
- **A check that has not started is something else.** It is waited for (`checks-pending`), with one waiting time for all checks.
- In shadow mode the decision is `would-not-merge` with one of these reasons, also for a stored fix: Hail asks for no permission to push a workflow file, so its commit would run the same version.

## Hail's own check

Hail can publish the result of its reviews as a check on the head commit, so that a rule of the code host can require it. This is off unless `checks.publish.enabled` is `true`, and it works on GitHub with a GitHub App only: nobody else can create a check run there. On 2026-12-27 and 2026-12-28 a live worker published its own checks on github.com, on a private repository made for that. No rule was seen to accept one. The calls are also tested against stubs.

The check is named `hail/review` (`checks.publish.review`) and says one of three things about one commit:

| State   | When                                                                                                                                                  |
| ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| success | The internal review passed at exactly this commit, and the external one is clear at exactly this commit where `review.external` is `required`.        |
| failure | The internal review, or a required external one, asks for changes at this commit.                                                                     |
| pending | Anything else: a review is missing, still running, or belongs to an older commit. A review that could not be read just now leaves the check as it is. |

- **It is about reviews and nothing else.** Tests, holds, approvals, scans, open review threads and an instruction that still waits for an answer are not in it. The merge gate checks those itself, but the gate only decides what Hail merges.
- **A person can merge past a hold.** When the check is green and nothing else stands in the way on the code host, its merge button works, whatever Hail still waits for. Pair the check with the code host's own rules: your tests as required checks, required approvals where people review, and on GitHub "Require conversation resolution before merging" for open threads. No rule of the code host knows a hold of Hail; a [second check](#when-something-else-merges) can show it.
- **The gate's settings do not change what a pass means.** The internal review always counts, and the external one where `review.external` is `required`. The merge mode, waiting times, optional rules and `merge.allow_unreviewed` have no influence.
- **A pass can be taken back.** When a later review of the same commit asks for changes, the check fails, also when the gate had passed, waits for something else, or a person was told a stop. Hail looks again after a review on the code host at once, and two minutes after a comment or a check, because some reviewers answer that way. However many arrive, it looks at most once in two minutes, and it starts no agent for it. It needs the event for that: a lost event is made up for by the hourly look of a waiting gate, but not after a stop. A merge that happened before the answer stays.
- **Another base branch takes it back too.** When a pull request with a published answer is pointed at another branch and would change something else there, the check goes back to pending as soon as Hail sees the change, before the new review starts. Hail needs the event for that: until it has arrived, the code host still shows the earlier answer.
- **Fixed words only.** No text from the pull request and no model output is published in it.
- **Consent holds here too.** Nothing is published in shadow mode, or on a pull request that did not opt in or lost its consent. Two exceptions take a success back: [in a merge queue](#in-a-merge-queue), and in the check [for another merger](#when-something-else-merges).
- **Hail does not wait for its own check.** It is left out of the checks Hail requires, also when the code host or `checks.required` names it, because the gate asks for the same reviews itself. A failed one is never given to the fixer as a failed test. If it is the only required check, no check is left, and `checks.allow_no_checks` decides what that means.

To use it on GitHub:

1. Give the App the repository permission "Checks: write" and accept the change in the installation. **Without it** reviews and fixes go on as before, but nothing is published, and Hail does not merge: where it would have merged, it stops with one notice (`review-check-not-published`) that names the permission.
2. Set `review.internal: required` and `checks.publish.enabled: true`. `hail config check` refuses the setting without the first one or without an App. It cannot see which permissions the App has.
3. Let Hail publish the check once. Then require it in the branch protection or the ruleset, and **select the App as the expected source**. A rule that takes the name from any source accepts it from everybody who can write a status. GitHub offers an App as a source only when it also has the permission "Commit statuses: write" and has published a check recently; Hail itself does not use that permission.

Know this before you require it:

- **It is required for every pull request to that branch,** also for those Hail does not act on. Nobody publishes the check there, so they wait.
- **A check belongs to a commit, not to a pull request.** Two pull requests with the same head commit share it: the answer Hail published last stands for both, whatever their base branches are, and also for one that did not opt in. So a pass given to one can let somebody merge the other; give each a head commit of its own where you require the check.
- **In a merge queue** the same holds for every pull request ahead; see [below](#in-a-merge-queue).

### When something else merges

Hail can review and fix while another program or a person merges. That merger cannot see a hold of Hail. Name a second check for it:

```yaml
checks:
  publish:
    enabled: true
    clear: hail/clear
```

It is a success only when the reviews passed at exactly this commit, the pull request is opted in, and there is no hold, no `off` and no operator's stop. Otherwise it is pending, and its title begins with the reason:

| Reason         | Meaning                                                          |
| -------------- | ---------------------------------------------------------------- |
| `off`          | A person switched Hail off with a comment.                       |
| `hold`         | A hold is in force, in a comment or in the description.          |
| `stopped`      | An operator stopped all merging.                                 |
| `unreadable`   | Hail could not read whether there is a hold.                     |
| `not-reviewed` | The reviews of this commit are not finished, or ask for changes. |
| `new-head`     | The same, and an earlier commit was reviewed.                    |
| `fixing`       | A fixer is queued or at work for this commit.                    |
| `merge-test`   | The merge queue removed this commit, and a person decides.       |

- **A hold and an `off` take a success back,** also when the opt-in is gone ([ADR 0017](decisions/0017-a-check-for-another-merger.md)). A removed label alone does not.
- **The merger has to read it right.** It accepts only a check by Hail's App, by that exact name, at the exact head commit, that is completed with success. It looks again until the pull request is merged, and takes it out of its queue when the check is no success any more. Between a hold and the check lies the time until Hail hears of the hold: seconds with webhooks, up to the polling interval without them.
- **Keep a worker free for it.** A hold reaches the check when a worker takes the job. Run one worker with `--capabilities short` beside the one that runs agents, so that a long review does not delay it.
- **While a fixer is queued or at work for the commit,** the check says `fixing`. Hail takes a success back before the fixer starts, and only then takes the pull request out of a merge queue, so that the other merger does not queue it again meanwhile. When the round ends without a new commit, the check may become a success again.
- **When GitHub does not answer,** the check goes back at the second failed try, about 45 seconds after the first, and at once when GitHub names a rate limit. While GitHub refuses everything, Hail cannot change the check either.
- **It does not repeat what the code host shows.** Drafts, open review threads, a person's request for changes, tests and required approvals are not in it.
- **An operator's stop starts no look by itself.** Hail shows it at its next look at the pull request. Stop the other merger as well.
- **Set `merge.mode: manual`,** so that only one of the two merges. As long as this check is a success, Hail looks at the pull request again every 10 minutes and at every event of it, until it is merged or closed, whatever else it waits for: an approval, or a person who was told about an open thread. When the base branch has moved on and conflicts, Hail resolves that as usual (`sync.resolve_conflicts`), once for each commit of the base branch. Such a look costs some requests to the code host and no model call. One run of the scheduled work asks for at most 50 looks.
- **When that other queue throws the pull request out because a check failed on the commit it built,** Hail can hand the failure to the fixer. Those tests run only on the queue's commit, so the pull request's own checks stay green. Hail looks again while a check there is still running, for up to half an hour. A failure in a file this pull request changed, or a check that passed on the commit before, is this pull request's. A failure that also failed on that earlier commit, or a failure outside the code, is left to the other program, with no notice. When Hail cannot tell, it asks a person once. With `sync.policy: merge-base` the host first merges the newest base branch into the fixer's working copy, because a test can fail only together with newer changes of that branch. It pushes that merge and the fix together, so the pull request moves once and is reviewed once, and it never pushes the merge alone. When the queue had built on a commit the base branch does not have, such as one of a pull request ahead in the queue, the fixer waits for it for up to half an hour after the removal. The fixer runs the failing test first. When the test passes in the working copy, the fixer changes nothing. When its round ends without a change, or no fixer could work on the failure, a person is told as well, with the queue's commit, the commit it was built on and what Hail tried. The fixer works on such failures at two commits of a pull request at most (`fix.max_queue_repairs`), then a person is told at once. With another `sync.policy` the fixer works at the pull request's own head, and the person may have to merge the base branch. While the fixer is working, this check stays pending with the reason `fixing`. After a person was told it stays pending with the reason `merge-test`, until a new commit or a `retry` by somebody Hail trusts ([ADR 0018](decisions/0018-a-failed-merge-test-holds-the-check-back.md)). It stays a success only when the failure is known not to be this pull request's. "The commit before" is the first parent of the queue's commit. A queue that rebases a pull request of several commits puts that pull request's own previous commit there, so let the queue squash or make merge commits.
- **A used-up budget does not hold a finished pull request back here.** With `merge.mode: manual` and this check, Hail posts no notice about the budget while nothing else is missing: there is nothing left to pay for, and the other program merges. A wait that ends by itself, such as a scan that is still running, stays quiet too. As soon as something is missing that a person must see to, such as an answer to a new thread, the notice comes and names that.
- **When the merger also asks the external reviewer,** set `review.external: advisory`, `external_review.advisory_findings: fix` and `auto_reviews_on_push: true` for that reviewer. Hail then asks nobody, shows the pass of its own review before it waits for the answer, and has the fixer answer the findings. With `required` both would wait for each other: Hail's check for the reviewer, and the merger for the check.

### In a merge queue

A merge queue tests a commit of its own. It holds the base, the pull request and every pull request ahead of it, and nobody reviewed that commit as such. When the queue has built one, Hail publishes the check there too, for the entries it follows: its own, and those a person made for a pull request that opted in. The text names the pull request and the reviewed head, and says that the commit of the queue itself was not reviewed.

- **It succeeds only for everything in the commit.** The reviews of this pull request must pass, and Hail's own check must be a success at the head of this pull request, and for each one ahead at its head and at the commit the queue built for it. The entry at the front is decided first, and those behind it follow one after the other. GitHub may merge a whole group on the last green commit, so an answer about one of them would not be enough. Right before the write Hail reads the reviews and the entries again; when anything changed, it publishes nothing and looks again.
- **It also needs that nothing is in the way.** For this pull request the author must be trusted, the opt-in given, no hold in force, no `off` in a comment, no standing request for changes by a person who may make one, every review thread that counts resolved and answered, and the kill switch off. These are the gate's own conditions, and what cannot be read counts as in the way. A command in a comment that Hail has not handled yet delays the success by some seconds. The check on the pull request's own head stays about the reviews only.
- **What stops a pull request ahead reaches those behind it through its check.** When a hold, an `off`, a request for changes or an open thread takes the success of an entry back, Hail looks at the entries behind it at once and takes back their success too, because their commits hold its changes. That goes for an entry behind it that lost its own opt-in as well. Hail takes its own entries out of the queue when they are put on hold; one that a person queued has to be taken out by a person.
- **One pull request without a success holds those behind it.** A pull request that did not opt in, or that Hail does not watch for another reason, never gets the check, so the ones behind it wait until it leaves the queue. The same goes for one whose reviews ask for changes.
- **A long queue may have to shrink first.** Hail reads up to 100 entries at once. When the code host says that there are more, it does not know what is ahead and publishes no success.
- **Required: "Only merge non-failing pull requests"** in the merge queue rule of the code host. Without it GitHub may merge a whole group when its last commit is green, although a check on an earlier entry of the group is not. `hail config check --online` reads the rule of the default branch and warns when the setting is off.
- **The queue waits for Hail's check only if a rule names Hail's App as its source.** Require the check for the target branch and select the App as the expected source (step 3 above). With "any source" everybody who can write a status can let the queue merge.
- **Every opted-in pull request in the queue is looked at,** also one that a person queued while Hail's own gate still waits or has refused, for example for an approval. The check is about the reviews, so it can succeed there. The gate's wait and its notice stay as they are. Hail starts to look when the event of the queue arrives, also after a stop that a person was told.
- **When the code host refuses the check,** that is no answer: one notice (`review-check-not-published`) names the missing permission, and Hail tries again every minute.
- **It takes up to a minute,** because Hail looks every minute while the commit has no answer, and every five minutes after that. Set the time limit of the queue's checks accordingly.
- **A success goes back to pending** when the reviews no longer pass, when one ahead lost its own at its head or at its commit in the queue, or when a hold, an `off` in a comment, a person's request for changes, an open thread or the kill switch is in the way. A hold and an `off` count as soon as Hail reads the comment, also when its event got lost. An approval by the same person lifts the request, and so does somebody who may lift a hold and clears or dismisses it. A plain comment does not. After a hold or the kill switch Hail looks at once, after a comment or a review within about two minutes, otherwise within five. The check says what is in the way and what lifts it, and one notice on the pull request says it too: the usual one for a hold, one of its own for a request for changes or an open thread, none under the kill switch or after an `off`. When nothing is in the way any more, the same commit gets its success again. A merge that happened before stays, and so does a success from before a switch to shadow mode, where Hail writes no check.
- **A removed label takes nothing back.** It says that Hail must not drive the pull request, not that it must not merge. Hail then publishes nothing new, on this or a later commit of the queue. A hold, an `off`, a request for changes, an open thread and the kill switch still take the success back ([ADR 0011](decisions/0011-taking-back-the-check-on-a-queue-commit.md)).
- **A waiting entry leaves the queue in the end.** GitHub waits for the checks of a queue only for the time set as "Status check timeout", and then takes them as failed. The pull request is removed, and the commits of those behind it are built again.
- **The queue builds a new commit whenever its order changes.** Each is decided anew.

This too was tested against stubs and in-memory fakes only, never in a real merge queue.

## Configuration keys

These are the keys the logic expects. [configuration.md](configuration.md) is the reference: it has the defaults and marks each key that has no effect yet.

| Key                                | Meaning                                                            |
| ---------------------------------- | ------------------------------------------------------------------ |
| `checks.required`                  | Names or globs, each bound to a producer id.                       |
| `checks.ignore`                    | Names or globs removed from the configured required set.           |
| `checks.allow_no_checks`           | Whether an empty required set is green. Keep it `false`.           |
| `checks.skipped_passes`            | Whether `skipped` counts as passed.                                |
| `checks.queue_only`                | Required checks that run only in the merge queue.                  |
| `checks.neutral_passes`            | Whether `neutral` counts as passed.                                |
| `checks.deadline`                  | How long a head may wait for its checks.                           |
| `checks.stuck_after`               | How long one check may stay unfinished.                            |
| `checks.on_failure`                | `fix` or `block`.                                                  |
| `checks.max_infrastructure_reruns` | Automatic re-runs per check and head.                              |
| `checks.flaky`                     | Names or globs of checks re-run once before a failure is believed. |
| `checks.infrastructure_markers`    | Substrings that mark a job log as an infrastructure failure.       |

See also [merging](merging.md) for how the checks verdict is used at the merge point.
