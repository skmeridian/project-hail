# Size limits and loop bounds

Hail's loop of review and fix rounds always ends. This page lists every limit that ends it, what each one does when reached, and what a person can do then. Token and cost budgets are a separate mechanism, described in [budgets.md](budgets.md).

> **Status (pre-alpha).** The decisions on this page are implemented and unit-tested as pure functions in `src/pipeline/limits/` (`measureChange`, `evaluateSizeLimits`, `detectNoProgress`, `decideLoop`), `storeGovernor` answers from the stores, and the `limits` section loads from the configuration file. `composeLoopGovernor` in `src/cli/compose/` joins them to the Postgres stores and to real checkouts, and is tested that way. `hail worker` composes it, so the limits apply before every review it starts. The `extend` command records a grant, and `storeGovernor` spends it.
>
> What the size limits have to go on:
>
> - **`pr.max_changed_lines`, `pr.max_files`, `file.max_lines`:** `measurePullRequest` measures them from the code host's file list and the host's own checkout. `hail worker` calls it on a worker that takes agent jobs. Tested with real `git` and a fake code host.
> - **`fix.max_changed_lines_per_round`, `fix.max_growth`:** the host measures the commit a fix made, and the pull request with it, before it is pushed or, in shadow mode, stored. Tested with real `git` and with the real fix handler; no fix was ever pushed to a real code host.

## Principles

- **The host computes, no model judges.** Changed lines, files, file lengths and round counts come from the diff and from recorded rounds.
- **Every limit has a default and a hard ceiling.** No value means "unbounded". Zero, and anything above the ceiling, is refused when the configuration loads.
- **Past a hard ceiling the answer is always stop,** whatever limit and action are configured and whatever was granted. Not a warning, and not a wait for an extension that could never be granted. The one figure this does not apply to is a file that was already too long and that the pull request did not make longer: that is advice only.
- **A size finding is never given to a fixer.** A fixer cannot make a pull request smaller, so a size limit stops, parks or warns; it never starts a fix round.
- **One notice per stop.** It says what stopped, why, and what a person can do. It can also mention the people who should answer: see [`mentions`](configuration.md#mentions).

## Actions

| Action | What happens                                                                                              | Allowed for      |
| ------ | --------------------------------------------------------------------------------------------------------- | ---------------- |
| `stop` | The loop ends with one notice (`limit-reached`). What can start it again depends on the limit; see below. | every limit      |
| `park` | One notice (`limit-parked`), then the pull request waits for a command, for at most `park_timeout`.       | every limit      |
| `warn` | The loop continues, and one notice per commit (`limit-warning`) names every limit that was passed.        | size limits only |

A loop bound cannot be set to `warn`: a bound that only warned would bound nothing.

**A new commit does not get past every stop.** It gives the counts per commit a fresh start, and it can make the pull request smaller. The counts per pull request (`max_rounds_per_pr`) never go back: after such a stop only the `extend` command, or finishing the change by hand, goes further.

## A fix and its review are one unit

A fix that nobody checks is wasted, so before a fix starts, Hail also makes sure that a review round is left to check it: an internal review unless that stage is off, and an external review where that stage is required. If none is left, the loop stops or parks before the fix, at `review.max_rounds_per_pr` or `external.max_rounds_per_pr`. With the defaults, a pull request whose external review is required can therefore get at most seven fixes in answer to external findings: the eighth external round is the one that checks the seventh fix. All eight fixes are possible when some of them answer the internal review.

## Every limit

All keys are under `limits`, per repository (`defaults.limits` or `repos.<slug>.limits`). A limit is written as `{ max: <number>, action: <action> }` unless the table says otherwise.

| Limit                               | Default | Ceiling | Default action | What it bounds                                                                                                                                                                                                                                                                           | What a person can do at the stop                                                                                                  |
| ----------------------------------- | ------- | ------- | -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `pr.max_changed_lines`              | 600     | 20000   | `stop`         | Added plus removed lines of the pull request, excluded files left out.                                                                                                                                                                                                                   | Split the change. List generated paths in `excluded_paths`. Extend once.                                                          |
| `pr.max_files`                      | 60      | 1000    | `stop`         | Files changed by the pull request, excluded files left out.                                                                                                                                                                                                                              | Split the change. Extend once.                                                                                                    |
| `file.max_lines`                    | 1000    | 20000   | `warn`         | Length of a file the pull request touches, when the pull request took it over the limit or made it longer.                                                                                                                                                                               | Split the file. A file that was already too long and did not grow never stops the loop and posts nothing.                         |
| `fix.max_changed_lines_per_round`   | 300     | 5000    | `stop`         | Lines one fixer round may change. Judged before the host pushes. An extension holds for later rounds too.                                                                                                                                                                                | Look at what the fixer wrote; fix by hand; extend once.                                                                           |
| `fix.max_growth.percent`            | 50      | 500     | `stop`         | Lines all fixer pushes together may change, as a percentage of the pull request's size before the first fix. See "How the growth is counted".                                                                                                                                            | Review the fixes; fix by hand; extend once.                                                                                       |
| `fix.max_growth.floor_lines`        | 200     | 5000    | (same limit)   | The growth always allowed, so a small pull request is not held to a few lines. Written beside `percent`.                                                                                                                                                                                 | As above.                                                                                                                         |
| `fix.max_growth.max_lines`          | 500     | 20000   | (same limit)   | The most lines all fixer pushes together may change, whatever `percent` and `floor_lines` allow. With the default of 50 percent it matters for pull requests above 1000 lines. Written beside `percent`.                                                                                 | As above.                                                                                                                         |
| `fix.max_rounds_per_head`           | 4       | 10      | `stop`         | Fixer rounds at one commit.                                                                                                                                                                                                                                                              | Push a commit (a new commit has its own count). Extend once.                                                                      |
| `fix.max_rounds_per_pr`             | 8       | 30      | `park`         | Fixer rounds over the life of the pull request. A new commit does not reset it.                                                                                                                                                                                                          | Finish by hand, or open a smaller pull request. Extend once.                                                                      |
| `review.max_rounds_per_head`        | 2       | 10      | `stop`         | Internal review runs at one commit, those with an unusable answer included.                                                                                                                                                                                                              | Push a commit. Extend once.                                                                                                       |
| `review.max_rounds_per_pr`          | 10      | 40      | `park`         | Internal review rounds over the life of the pull request.                                                                                                                                                                                                                                | Finish by hand. Extend once.                                                                                                      |
| `external.max_rounds_per_head`      | 3       | 10      | `stop`         | External review rounds at one commit.                                                                                                                                                                                                                                                    | Ask the reviewer directly. Push a commit. Extend once.                                                                            |
| `external.max_rounds_per_pr`        | 8       | 30      | `park`         | External review rounds over the life of the pull request.                                                                                                                                                                                                                                | Finish by hand. Extend once.                                                                                                      |
| `external.max_unanswered_per_head`  | 3       | 10      | `stop`         | Requests to external reviewers at one commit that ended without a verdict: a refusal, silence, or the reviewer's own allowance used up. They are not rounds.                                                                                                                             | Check the reviewer. Push a commit. Extend once.                                                                                   |
| `external.max_unanswered_per_pr`    | 12      | 40      | `park`         | The same over the life of the pull request, because every new commit starts the count above again.                                                                                                                                                                                       | Check the reviewer. Extend once.                                                                                                  |
| `update.max_attempts_per_file`      | 2       | 5       | `stop`         | Attempts of a model to resolve a conflict in one file of the pull request, since the last one on that file that is confirmed to have reached the code host. See "Conflicts in the same file".                                                                                            | Resolve the conflict by hand. Merge the pull requests that change the file one after the other. Extend once.                      |
| `update.max_rounds_per_pr`          | 5       | 30      | `park`         | Conflict resolutions by a model over the life of the pull request, plus the updates from the base branch that led to a new review. Other clean updates are not counted.                                                                                                                  | Merge the pull request that keeps changing the same files first, or update by hand. Extend once. A merge queue avoids this limit. |
| `max_elapsed`                       | 12h     | 30d     | `park`         | Running time over the life of the pull request: the time in which its jobs were running since its first opt-in. Waiting and queueing are not counted (see below). `max` is a duration.                                                                                                   | Check why it took so much work (repeated rounds, very long runs). Extend once.                                                    |
| `no_progress.max_repeated_findings` | 3       | 5       | `park`         | Times one finding may come back after a fix round, however the fixer answered it: fixed (also when no test proves it), declined, deferred, left unchanged, or not at all. A fix the host could not test because of a passing fault is not counted. A plain number; `no_progress.action`. | Read the finding; fix or dismiss it by hand. Extend once for one more round.                                                      |
| `no_progress.stalled_rounds`        | 3       | 10      | `park`         | Rounds in a row in which the number of findings did not go down, or in which the reviewer asked for changes without one finding of a severity in `review.blocking_severities`. A plain number.                                                                                           | As above.                                                                                                                         |
| `no_progress.flip_flop_rounds`      | 3       | 10      | `park`         | Rounds in a row in which a reviewer raised a new, different finding on the same lines. A plain number.                                                                                                                                                                                   | As above; consider another reviewer.                                                                                              |
| `park_timeout`                      | 7d      | 30d     | (none)         | How long a parked pull request waits for a command. A plain duration. When it passes, the wait ends. A person was told when it began, so no second notice follows.                                                                                                                       | Send the command, or let it end.                                                                                                  |

A **budget** can stop a pull request before a round limit does. `budgets.limits` counts agent runs, tokens or money, not rounds: eight fixes and the nine reviews around them are 17 agent runs, so a budget of 12 runs for each pull request ends the loop first. See [configuration.md](configuration.md).

One more condition ends the loop as "not converging", with `no_progress.action`, and has no number to configure: **oscillation**. A fix brings back a finding that an earlier fix removed, or the head's file tree is identical to an earlier head's with a different tree in between.

## What is left out of the size limits

A file is left out of every size figure only when one of these holds. None of them can be arranged by the author of a pull request through a file name alone.

- **It is a known lockfile next to its manifest**, for example `yarn.lock` beside `package.json` or `go.sum` beside `go.mod`. The manifest must be in the base branch as well as in the pull request. A file merely named like a lockfile, or one whose manifest the pull request itself adds, counts in full. `limits.lockfiles` replaces the built-in list; each entry is `{ lockfile: <file name>, manifests: [<file name>, ...] }`.
- **The operator lists its path** in `limits.excluded_paths` (patterns with `*`, `**` and `?`). The list is empty by default: there is no built-in `vendor/**` or `*.generated.*`.
- **The base branch marks it generated** (`linguist-generated` in the base branch's `.gitattributes`). Attributes from the pull request itself are not read.

What was left out is reported beside the counted figures.

## What counts as a round

Every run of an agent counts, whatever caused it and whatever became of its answer:

- A review or a fix counts as one round as soon as the agent has given a final answer. An answer that cannot be used, a fix that is refused and a fix that pushes nothing count too, because their tokens are spent. The one repair question about a malformed answer belongs to the same round.
- A fix whose commit the host could not check counts for the pull request and for the budget, but not at its commit: a command of `checks.commands` that could not start or ran out of time says nothing about the fix. So a repaired host does not need an `extend`. At most two rounds at one commit are left out like this, whatever happens to the host.
- A run without a final answer (a crash, a timeout, a run stopped because it was idle) is not a round. It is tried again automatically once per commit and step; after that the loop stops with one notice. A malformed answer uses this retry as well.
- An external review counts when it ends in a verdict. A request that ends without one uses `external.max_unanswered_per_head` and `external.max_unanswered_per_pr` instead, so asking again and again ends too.
- A conflict resolution that calls a model counts under `update` right before the model starts, once for the pull request and once for every file that conflicts. An update from the base branch that the host makes by itself, with no conflict and no model call, costs nothing and is not counted, unless the commit it makes is then reviewed: such an update counts once towards `update.max_rounds_per_pr`. A busy base branch alone therefore uses nothing up, and two loops end that spend no fix round: the base branch moves, the pull request is updated and reviewed again, and the base branch has moved once more; and two pull requests that conflict with each other again after every merge.

A pull request that stays open for long in a busy repository can reach `update.max_rounds_per_pr` through no fault of its own, so that limit parks and does not stop. A merge queue avoids it: the queue tests each pull request together with what merges before it, so the branch itself need not be updated again and again.

### Conflicts in the same file

A file that conflicts again and again is the sign of two pull requests that change the same lines. Resolving it once more costs a run and a new review and solves nothing, so `update.max_attempts_per_file` counts for each file:

- **The count goes up before the model starts,** for every file that conflicts, and is stored first. A crash, a failed run, a refused push and an unknown outcome stay counted. Only when it is certain that the model never started (a usage limit, an overload) does the attempt go back to its files. It still counts for the pull request, so this cannot repeat without end.
- **Only a confirmed success clears it,** and only for the files that conflicted then: Hail has read back from the code host that the merge of exactly that commit and that commit of the base branch arrived. A new commit, a push by Hail and a base branch that moved clear nothing.
- **One file at its limit stops the whole resolution.** Files that conflict for the first time start at zero, but they do not rescue one that is used up. The notice names the file, the other pull request where it is known, and the advice to merge one after the other.
- **A renamed file keeps its count** where git reports the rename. Where git does not, `update.max_rounds_per_pr` is the backstop. That count is never cleared, not by a success either.
- **Lockfiles are not counted.** They are regenerated by a command, without a model, or a person is asked. When only lockfiles conflict, no attempt is used.

**How the other pull request is found:** git names the newest commit on the base branch that touched the file, and the code host says which merged pull request brought that commit in. Hail shows its number, never its title or branch. The search has limits (500 commits, 50 files, 20 seconds; 10 questions to the code host in 10 seconds). Past one of them, or when an answer cannot be read, the number is left out and nothing waits for it.

From the second conflict in the same file on, the normal status text of the pull request says so and names the other pull request. That stops nothing and is no comment of its own.

When both limits are reached, one `extend` command allows the one attempt.

> **Partly wired.** The handler of `run.update-branch` asks before every push and records `update-clean` at the commit it makes. In shadow mode nothing is pushed, so nothing is counted either. The handler of `run.resolve-conflict` runs an agent in shadow mode too, so its attempts are counted. There a merge that passed every check up to the push counts as a success and clears the attempts of its files, although nothing arrives at the code host. The status text does not name a repeated conflict yet; only the notice of an attempt that failed does.

## Room for a fix

A fix that a size limit stops after its run has used its tokens for nothing. So before a fix starts, Hail checks that it could change at least one more line under `pr.max_changed_lines`, and under `fix.max_growth` where the growth is known. If not, the loop stops or parks at that limit without starting the fixer, although the change itself is still within the limit. A review of the same change still runs.

When there is room, the governor also says how many lines the fix may change: the smallest of `fix.max_changed_lines_per_round` and the room under those limits. A limit set to `warn` leaves room up to its ceiling. The fixer is told this number in its brief (`maxChangedLines`). What the fix really changes is judged before the push, by the same limits.

**A pull request that starts near the limit has little room.** One that starts at 550 lines is reviewed like any other. With the default of 600 lines, its fixes may make it 50 lines larger, all together:

- The fixer is told 50, or what is left of it after earlier fixes.
- When nothing is left, no fix starts. The loop stops with one notice at `pr.max_changed_lines`, with the findings still open.
- A fix that would take the pull request over 600 lines is not pushed. Its work is kept, and the same notice says so.

A person can then split the pull request, finish by hand, or raise the limit once with the `extend` command. So plan a split at about 450 lines, not at the limit: fixes add lines, and tests are part of a fix.

## How a fix is judged before the push

When the fixer has finished and its checks have passed, the host counts the lines of its commit, with the same files left out as everywhere else. It then asks whether the commit may be pushed:

- `fix.max_changed_lines_per_round` for the lines of this round, and `fix.max_growth` for the lines of all fixes together.
- `pr.max_changed_lines`, `pr.max_files` and `file.max_lines` for the whole pull request as it would be with this commit, measured as before a review. The next step would stop at the same figure, but with the commit already pushed.
- Each follows its configured `action`. `stop` and `park` push nothing, keep the work and post one notice. `warn` pushes; the limit is named in the one warning of a commit.
- What counts is the result, not the number the fixer was told. A fix that replaces lines the pull request had already changed can change more lines than it was told and still fit.
- One `extend` command raises one of these limits by its own amount again, never past the hard ceiling, and the raise holds for the rest of the pull request. When a fix is over several, it takes one command for each.
- After an extension the fixer runs again. It is still told the smaller number until the extension has been used.
- Past the hard ceiling of `fix.max_changed_lines_per_round` (5000 lines) the push policy refuses as well, whatever was configured or granted.

Shadow mode asks the same question about the commit it would store.

### How the growth is counted

- **Only the fixer's commits count.** What people push does not count, and neither does a merge of the base branch or a conflict that a model resolved.
- **"Before" is the size when the first fix was pushed.** It never changes afterwards, so a commit by a person does not give the fixer more room either.
- **A round counts once its commit is on the code host.** A fix that was refused, held or overtaken by another commit counts nothing. When a push ended without an answer, Hail looks for the commit in the pull request before the next fix starts.
- **When a figure is missing, only the floor is allowed.** Figures are stored with the pull request, and neither a `retry` nor a renamed repository removes them. They stay as long as the pull request is open, however old they are, and go only when it has been closed for longer than the retention of the effect ledger (180 days). They are missing for fixes made before Hail kept them. Hail then does not start anew: from then on all fixes it still knows of may change `floor_lines` together, and the notice says why.

## What counts as working time

`max_elapsed` adds up the time in which a job of the pull request was running since the pull request opted in for the first time: agent runs, and also the short jobs around them. Runs that fail and are retried count.

**It counts over the life of the pull request.** A new commit, closing and reopening the pull request, or taking the opt-in back and giving it again does not start it anew. Only `extend` adds time. Shadow mode has a first opt-in of its own, so a repository that goes live starts without the time shadow mode used.

The same holds after a cleanup: when the details of a long-closed pull request are deleted (`retention.effects`), the working time stays as a sum and the conflict attempts stay as a count, see [cleanup.md](cleanup.md#database-retention). A token or cost budget is different: it adds up the rows of `usage_ledger`, which go after `retention.usage` (400 days) unless the pull request is open. A pull request that was closed for longer than that and is opened again starts its token budget anew.

Nothing else counts: not the time in the queue, behind a limit on parallel jobs or behind another pull request, and not the time in which the pull request waits for checks, a merge queue, a reviewer, a command or a person. So a pull request is never stopped because the host was busy or because a person took a week to answer.

## The wait for approvals

When the code host's rules ask for approvals that the current commit does not have, the gate waits **14 days** (`approvals-missing`, counted from when it first missed them at that commit). The value is fixed; there is no setting for it. An approval, a new commit or a command wakes the gate earlier. See [the rules of the code host](merging.md#the-rules-of-the-code-host).

The rules [`human-approvals` and `dependency-added-needs-approval`](rules.md#notes-on-single-rules) and [risky changes](security-gate.md#risky-change-rules) that need an approval wait equally long, each from when it was first missed at that commit.

## When the size is measured

Measuring needs a checkout, and planning the next step does not. So the size is measured by the job that runs a review or a fix, before it starts a model, and stored for that commit and that state of the base branch. The jobs that only plan use the stored size. When there is none yet they plan the step, and a change that is too large is refused by the job itself: no model has been called by then.

A request to an external reviewer uses the size stored by the internal review of the same commit. If the internal review is switched off, Hail measures the change in a step of its own first (`run.measure`), unless the size is already stored for this commit and base state. That step runs no model, but it needs `git` and a workspace. **So a repository with only an external review needs one worker with `git`** (`--capabilities agent`); with short workers alone the step waits in the queue and no reviewer is asked.

## When a change cannot be measured

The code host may refuse to list every file of a very large pull request, or a checkout may fail. Such a change is **unmeasured**, and an unmeasured change is never taken for a small one:

- When the code host's own totals are past a hard ceiling (20000 changed lines or 1000 files), the loop stops with one notice, whatever limits and actions are configured. Nothing is left out of these totals, lockfiles and generated files included, because there is no file list to judge them by.
- When the code host lists only part of the files, the loop stops with one notice at once. Trying again would get the same list, so only a smaller change helps. The same holds when the code host lists changed files that the branch itself does not show as changed: then the notice asks for a merge of the base branch.
- Otherwise (the code host or the checkout failed) no round starts. The job is retried, and if the change still cannot be measured it ends with one failure notice.

A file that git takes for binary counts as one file with no lines, here as on the code hosts.

## Extending a limit for one pull request

After a stop or park at a limit, a maintainer can raise that limit once for that pull request with the `extend` command (`commands.extend`, default `bot:extend`). It needs the `extend` permission, which is `maintainer` by default and cannot be set lower; see [authorization.md](authorization.md).

One command buys exactly this, and nothing more:

| Stopped at                                             | One `extend` gives                                                                                                            | With the defaults                          |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| a round limit for the whole pull request, before a fix | one complete round: 1 fix, 1 internal review, and 1 external review where that stage is required                              | 8 fixes become 9, and 10 reviews become 11 |
| `fix.max_rounds_per_head`, before a fix                | 1 more fix at this commit; no count of the whole pull request changes                                                         | 4 fixes at the commit become 5             |
| `review.max_rounds_*`, before a review                 | 1 internal review, counted at the limit that stopped it                                                                       | 10 reviews become 11                       |
| `external.max_rounds_*`, before an external review     | 1 external review, counted at the limit that stopped it                                                                       | 8 become 9                                 |
| `external.max_unanswered_*`                            | 1 more request, counted at the limit that stopped it                                                                          | 3 become 4, or 12 become 13                |
| `update.max_attempts_per_file`                         | 1 more attempt, for all files that conflict then; it is used up when the attempt starts, and 5 attempts at a file are the end | 2 become 3                                 |
| `update.max_rounds_per_pr`                             | 1 more update or conflict resolution, counted at the limit that stopped it                                                    | 5 become 6                                 |
| a size limit                                           | the configured value of that one limit, added once                                                                            | 600 lines become 1200; 60 files become 120 |
| `max_elapsed`                                          | the configured time again, counted as working time from the moment of the command                                             | 12 more hours of work                      |
| "not converging"                                       | 1 more lap, until the next review is recorded                                                                                 | 1 fix and its review                       |

The reviews of a complete round belong to the commit that the fix pushes. A review of any other commit, for example one somebody pushed on top of the fix, cannot use them. If such a commit needs another review, the loop stops again and needs another command.

The other limits still hold for the review of an extended fix: a change that has become too large, a loop that has run too long or one that is not converging stops before that review. The fix then stays on the branch without a review, and the pull request cannot be merged by Hail.

**Without check commands no fix can be confirmed.** When a repository has no `checks.commands`, the host cannot test a claimed fix. If a finding then keeps coming back, the notice says that the checks are not configured (`checks-not-configured`), not that the loop fails to converge. Configure the commands, then extend.

Every notice about a limit names what lifts it:

- **A limit per commit, or a size limit:** a push helps, of any commit or of a smaller change. So does the command.
- **The fixes and the updates of the whole pull request, and the attempts at one file:** the command helps, and so does doing the work by hand. A fix that a person pushes is reviewed as long as a review round is left. Once the branch is up to date, no update is needed.
- **Every other limit of the whole pull request** (reviews, external reviews, requests without an answer, time, not converging): only the command resumes the loop. A new commit does not, because these counts go on with the pull request.

No other notice recommends `retry` at a commit where a limit would stop the retry at once. It then says which limit that is and what lifts it. `extend` also tries again, so one command is enough.

Time alone lifts no limit. When `park_timeout` has passed, the wait ends, and the limit is still reached.

A command does **not** raise a limit to its ceiling, and it does not remove a limit. A second command is needed for a second step.

- The command names no limit. It extends the limit that stopped the loop; when two unrelated limits are reached, it takes two commands.
- It is given at one commit. It must be needed at that commit, within `park_timeout`, or it is void. Once used, it stays in force for what it bought; an extension of a per-commit limit applies to that commit only.
- An extension that is not enough is not used up: it waits for a second one.
- **No extension lifts a limit past its hard ceiling.** At the ceiling the notice says that the limit cannot be extended, and either that a push helps or that nothing resumes the loop on this pull request.

## Older keys

Three keys from before the `limits` section still load. When one is set, the **lower** of it and its counterpart applies, so an old file is never made looser by a new default.

| Older key                      | Counterpart                                  |
| ------------------------------ | -------------------------------------------- |
| `review.max_rounds`            | `limits.review.max_rounds_per_pr.max`        |
| `review.max_repeated_findings` | `limits.no_progress.max_repeated_findings`   |
| `fix.max_changed_lines`        | `limits.fix.max_changed_lines_per_round.max` |

`review.max_diff_size` is not a limit of this kind: it caps how much of the diff is put into the reviewer's prompt.

## Example

```yaml
defaults:
  limits:
    excluded_paths: ["gen/**"]
    pr:
      max_changed_lines: { max: 500, action: park }
    fix:
      max_rounds_per_pr: { max: 4 }
    max_elapsed: { max: 12h, action: stop }
```
