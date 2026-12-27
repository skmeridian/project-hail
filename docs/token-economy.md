# Token economy

Project Hail treats model tokens as a cost to justify. This page explains the philosophy, the rules that skip a model call, how context is prepared when a call is made, and every setting involved. Limits and what happens when one is reached are in [budgets.md](budgets.md).

> **Status (pre-alpha).** The decision tables and the context budgeter described here are implemented and unit-tested as pure functions in `src/pipeline/aiSkip.ts`, `src/pipeline/contextBudget.ts` and `src/pipeline/stepBudget.ts`. They are **not yet wired** into job handlers or the configuration file; setting names below show the intended shape.

## Philosophy

1. **The process is coded.** Routing, consent checks, base merges, lockfile regeneration, running the repository's checks, posting, labels, merges, retries and notices are done by the host. None of that needs a model.
2. **A model is called only for judgment:** reviewing a diff, writing a fix, resolving a real content conflict.
3. **A rule that can decide, decides.** Before every model call, a pure function asks whether the host already knows the answer. If it does, the call is skipped and the skip is logged.
4. **When a model is called, it is handed its context.** The host computes the diff, the findings and the failing output and passes exactly that, so the agent does not spend tokens rediscovering it.
5. **Nothing is cut silently.** If context is trimmed, the text says what is missing.
6. **Everything is measured.** Each run is recorded in the usage ledger, so savings and costs are visible rather than assumed.

## Rules that skip a model call

Each decision returns either "run" or "skip" with a reason. A skip is logged as `ai.skipped` with the role, the reason and the thread.

**Fail direction.** A fact the host could not read never causes a skip. Skipping a review that was needed is worse than paying for one that was not, so these decisions fail open. (Consent, holds and review threads fail closed; they are decided elsewhere.)

### Review (`shouldReview`)

| Order | Rule                                                                                                                                       | Reason                     |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------- |
| 1     | A verdict is already recorded for this exact head commit. Holds even when a review is explicitly requested.                                | `review-recorded-for-head` |
| 2     | A verdict or a path-class skip is already recorded for this exact tree (the same content under another commit id).                         | `review-recorded-for-tree` |
| 3     | The pull request changes no files.                                                                                                         | `empty-diff`               |
| 4     | A trusted author explicitly asked for a review: run, skipping rules 5 and 6.                                                               | (runs)                     |
| 5     | The approval provably carries: the head is a clean two-parent merge of the base and the base's files are disjoint from the pull request's. | `approval-carried`         |
| 6     | Every changed file falls in one path class configured with `review: skip`, and no changed file matches a security-relevant path.           | `path-class-<name>`        |

Rule 6 never applies by default. There is no built-in path class: nothing is skipped by path unless an operator configured it, and a change that touches a security-relevant path (CI and gate configuration, authentication code, dependency manifests, whatever the installation lists) is always reviewed.

### Fix (`shouldFix`)

| Order | Rule                                                                                                                                               | Reason                     |
| ----- | -------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------- |
| 1     | The fixer already ran with exactly this context (same head, findings and failures).                                                                | `no-new-information`       |
| 2     | Checks are failing for a reason the host cannot explain, or an unanswered finding at or above the severity threshold exists: run.                  | (runs)                     |
| 3     | Checks are red for a reason the host can state: the base branch fails the same check, the check did not run, or a required check has not reported. | `checks-<cause>`           |
| 4     | There are no findings.                                                                                                                             | `no-findings`              |
| 5     | Every finding already has a recorded answer.                                                                                                       | `all-findings-answered`    |
| 6     | Every unanswered finding is below the severity threshold.                                                                                          | `findings-below-threshold` |

Rule 1 is what prevents a loop from paying twice for the same question: a retry must carry new information.

### Conflict resolution (`shouldResolveWithAgent`)

| Rule                                                                                 | Reason           |
| ------------------------------------------------------------------------------------ | ---------------- |
| The host's own trial merge of the base is clean. The host commits it.                | `merges-cleanly` |
| Only lockfiles conflict. The host regenerates them; lockfiles are never text-merged. | `lockfile-only`  |
| Anything else is a real content conflict.                                            | (runs)           |

## Preparing context

### Incremental or full review (`chooseReviewMode`)

An incremental review is a **focused** review, not a smaller one. The reviewer is handed three things, in this priority order when context has to be trimmed: the fix delta (the diff since the last reviewed head), the prior findings to re-check, and the whole pull request diff as reference. The delta alone would hide how a fix interacts with the rest of the change. The saving is that the reviewer is told where to look.

A full review is chosen instead when:

| Condition                                                                                           | Reason                 |
| --------------------------------------------------------------------------------------------------- | ---------------------- |
| It is the final review before a merge. This one is never incremental.                               | `final-review`         |
| There is no earlier review.                                                                         | `first-review`         |
| The last reviewed head is not an ancestor of the current head, or that is unknown.                  | `history-not-linear`   |
| The base branch was merged in and its changes overlap the pull request's files, or that is unknown. | `base-merge-overlaps`  |
| No fix delta is available.                                                                          | `no-fix-delta`         |
| The delta is not smaller than the full diff.                                                        | `delta-not-smaller`    |
| The configured number of incremental reviews in a row has been reached.                             | `periodic-full-review` |

A pass over a partial picture is not a pass: when context was trimmed, `passAllowedWithContext` accepts a `pass` verdict only if the reviewer itself read every file that was cut or left out.

### Trimming to a token budget

- **Diffs (`trimDiff`).** Small files are kept whole first, because many complete small patches tell a reviewer more than one huge partial one. A file that does not fit is cut at a per-file cap; files that still do not fit are left out. The original file order is kept, and a note lists the cut and omitted paths so the agent can read them in the workspace instead of guessing.
- **Check output (`trimCheckOutput`).** The repository's checks run on the host and only failures are passed on. Long output is cut to the failing part: a few lines before the first line that looks like a failure, as much as fits from there, and always the tail, where summaries are.
- **Any text (`trimText`).** Cut at line boundaries, keeping the head, the tail or both.

Every cut inserts a line such as `[... 295 leading lines omitted by Hail to fit the context budget ...]`. Token counts are estimated at three characters per token, which errs high on purpose. Both `\n` and `\r\n` input are accepted.

## Settings

| Setting                                     | Purpose                                                                                                                                                        |
| ------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| path classes (`name`, `patterns`, `review`) | Groups of paths, by glob (`*`, `**`, `?`). `review: skip` skips AI review for a change confined to the class. The first class covering all changed files wins. |
| fix severity threshold                      | Findings below it (`BLOCKER`, `MAJOR`, `MINOR`) do not trigger the fixer.                                                                                      |
| lockfile patterns                           | Files the host regenerates instead of merging.                                                                                                                 |
| review context budget                       | Token budget for the diff handed to a reviewer, and the per-file cap within it.                                                                                |
| check output budget                         | Token budget for failing check output, and the lines of context kept before the first failure.                                                                 |
| maximum incremental streak                  | Incremental reviews allowed in a row before a full one; `0` disables the periodic full review.                                                                 |
| per-role model and effort                   | A cheap tier for classification and review rounds, a strong tier for fixes. See the runner configuration.                                                      |
| budgets                                     | Limits per run, pull request, repository, runner and installation. See [budgets.md](budgets.md).                                                               |

## Brakes against loops

Loops that do not converge are the costliest failure, so two brakes hold the loop back. Neither counts jobs:

- **Retry brake (`decideRetry` in `src/pipeline/stepBudget.ts`), counted per thread, head commit and step.** A step that produced no usable result is retried automatically once at the same head. After that the thread stops with one notice. A new head commit starts a fresh count, and so does `bot:retry` by a trusted person, for the review and the fixer at that commit; the round limits stay. Re-queues that spend nothing (a rate limit, a paused runner) are not attempts.
- **Round brake (the loop governor in `src/pipeline/limits/`).** After the configured number of rounds, or when the loop does not converge, the thread stops or is parked for a human. See [limits.md](limits.md).

## Model choice

The reviewer role has a model floor. A weaker reviewer silently lowers the bar, so when a review runner runs out, Hail waits (pause) or fails over to a runner at or above the floor; it does not downgrade a review. See [budgets.md](budgets.md).

## Seeing the savings

- `ai.skipped` log events count the model calls that did not happen, by reason.
- The usage ledger records tokens in and out, reported cost, duration, model, head commit and role per run, and rolls them up per pull request and per day.
- `efficiency` turns totals into the two figures that show whether tokens bought outcomes: **tokens per merged pull request** and **tokens per finding closed**. When nothing was merged or closed the figure is empty, never zero.
