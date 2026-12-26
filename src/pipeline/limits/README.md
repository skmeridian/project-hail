# pipeline/limits

**Responsibility:** decide whether the loop may run one more round: size limits, the no-progress detector, the round and time bounds, and the governor that combines them. What each limit means to a user is in [docs/limits.md](../../../docs/limits.md).

**Allowed dependencies:** `src/core` (types), `src/forge` (types), `src/pipeline` (types), `src/util`.

| File                                       | What it holds                                                                                                          |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| `measure.ts`, `size.ts`, `pathGlob.ts`     | `measureChange` and `evaluateSizeLimits`                                                                               |
| `measurePullRequest.ts`, `changeSource.ts` | Measures a pull request at one commit, and the one port it reads through                                               |
| `progress.ts`                              | `detectNoProgress`                                                                                                     |
| `governor.ts`, `loopNotice.ts`             | `decideLoop`: continue, stop or park, with one notice                                                                  |
| `verdict.ts`                               | The governor's answer in the handler kit's terms, and its notice kinds                                                 |
| `roundSteps.ts`                            | `ROUND_STEPS`: the step names rounds are spent and counted under                                                       |
| `workingTime.ts`                           | `workingMs`: the time between two moments in which a job was running                                                   |
| `loopFacts.ts`                             | Round counts and review history from stored rows (pure)                                                                |
| `conflictTries.ts`                         | `ConflictTries`, the port for attempts at a conflict; the count per file and the text about a repeated conflict (pure) |
| `fixGrowth.ts`                             | `readFixTotals`: what the fixer's pushes changed together, from one row per round, and the size before the first       |
| `storeGovernor.ts`                         | `storeGovernor`: reads the stores, decides, records spent extensions. The only IO in here, with `measurePullRequest`   |

## The one round counter

`storeGovernor` is the only place where rounds are counted for a limit. A handler asks `{ threadKey, headSha, step }` and passes no count. It reads:

| Fact                      | Rows                                                                                                                                                                                                                                                                                                                                          |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Rounds of every step      | Step ledger (`step_budget`), steps `review-run`, `fix-run` and `external-run` (`ROUND_STEPS`), one row per head, spent by the handler that ran the round                                                                                                                                                                                      |
| Conflict resolutions      | `conflict_try`, through `ConflictTries`: one row per attempt with its files, written before the model starts, settled when the host has read the pushed merge back                                                                                                                                                                            |
| Clean base updates        | Step ledger, step `update-clean` (`CLEAN_UPDATE_STEP`), spent at the head the update made; it counts only when that head was reviewed                                                                                                                                                                                                         |
| Unanswered requests       | Step ledger, step `external-unanswered` (`UNANSWERED_STEP`), spent once per request that ended without a verdict                                                                                                                                                                                                                              |
| Findings per round        | The `findings[].fingerprint` of the same verdict records; blocking severities only                                                                                                                                                                                                                                                            |
| Start of the loop         | The first opt-in of the pull request in the current mode (`loop_start`); no later one moves it                                                                                                                                                                                                                                                |
| Working time              | `work_log` (finished stretches, written by a trigger on `job`) and the job that is running, through `WorkLog`                                                                                                                                                                                                                                 |
| Extensions, and their use | Limit grants                                                                                                                                                                                                                                                                                                                                  |
| Answers of the fixer      | Effect ledger, `fix-claims` rows, one per fix round; the rounds at one head are read together. Only the host's judgement (`judged`) is read, never the agent's claim: a deferral and a finding without an answer count as attempts too; `infra-error` counts only when the repository has no `checks.commands`, and then under its own reason |
| Lines of the fixes        | Effect ledger, `fix-size` rows, one per fix round, bound to no head. Written when the round is counted, before its push and when the outcome is known. A round without a row is a round of unknown size                                                                                                                                       |
| Rounds left out           | The same `fix-size` rows: `unjudged` marks a round whose commit the host could not check. `forgivenRounds` takes at most two of them off `fix.max_rounds_per_head`, and off no other limit                                                                                                                                                    |
| Size of the change        | `sizeReader`: the effect ledger (`size-measure` rows), and `measurePullRequest` where there is a checkout. See below                                                                                                                                                                                                                          |

Answers of the fixer that were recorded in shadow mode count while the repository is in shadow mode, as live ones do, so a shadow loop stops where the live one would. Once the repository is live they count for nothing. The verdict log keeps the two modes apart in the same way.

## Who measures the size

The router and the gate run on workers without git, so they ask with `planning: true` and nothing is measured for them. `sizeReader` gives them the stored size when there is one for exactly this head, this tip of the base branch and these exclusions. Otherwise it gives `NOT_MEASURED_YET`, and the step is planned on the other limits alone.

The job that calls a model asks again without `planning`, before the model starts. It uses the stored size or measures in a checkout, stores the result, and is refused there when the change is too large. "Unmeasured means no model call" holds at that place.

`run.external-review` asks a reviewer without having a checkout. It uses the size that the internal review of the same head stored, also when the base branch has moved since. Where the internal review is off, `run.measure` (`handlers/externalLimit.ts`) comes first: `firstStage` and the gate plan it, unless the governor's answer says that the size is stored (no `unmeasured`).

## Before a push

The fix handler asks once more when a round has run: the same question with `push: { changedLines }`. Then only `fix.max_changed_lines_per_round` and `fix.max_growth` are judged, with their actions and extensions, and the answer carries `sizeBefore` for the round's row. The push policy holds only the hard ceiling.

Whether a push without an answer arrived is found out by the next question that starts a round (`isOnCodeHost`, in a checkout of the host's own), and stored.

## An unmeasured change

`measurePullRequest` answers with figures or with a reason why there are none (`UnmeasuredSize`): a file list the forge truncated or would not give, a checkout that could not be read, or two sources that name different files. An unmeasured change never lets a round start:

- when the forge's own totals are past a hard ceiling, the governor stops;
- when the forge lists only part of the files, or files the checkout does not have, the governor stops too: those are facts about the commit, and a retry finds the same;
- otherwise `storeGovernor` throws a `TransientError`, so the job is retried and, if that never helps, ends with one failure notice.

The totals are used only when the file list was what failed. Nothing is left out of them, lockfiles included.

## What is not counted

Rounds are never counted from the verdict log, so a verdict carried over from an earlier head or an accepted decline is not a round. `thread.cycle` is not read: it is a display and compare-and-set value, never a limit.

A review run is a round as soon as it hands back an answer, usable or not. A run without an answer (a crash, a timeout) is bounded by the retry brake of its step, and an external reviewer that never answers by the two `external.max_unanswered_*` limits.
