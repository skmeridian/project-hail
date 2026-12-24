# Failure modes to design for

Design guidance for everyone who builds a part of Hail. These are lessons from long production use of a bot of this kind, restated as mechanisms. Hail is pre-alpha: this page says what the design must withstand, not what is built. The binding rules are the invariants in [`AGENTS.md`](../../AGENTS.md); this page explains the reasoning behind the "Loop safety" group and adds guidance that is not yet a rule.

Each entry names the failure, then the answer.

## The loop and the code host

| Failure                                                                                                                | Design answer                                                                                                                                                                                                                |
| ---------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **The head moves while an agent runs.**                                                                                | A run records the head and base it was planned on. Before a push the host verifies ancestry. Policy is explicit: merge and re-check, or discard and run again. Never push onto a head the run did not see.                   |
| **A write fails after it was sent.**                                                                                   | The outcome is unknown, not failed. Confirm by reading (the comment by its marker, the merge state, the branch head) before any retry.                                                                                       |
| **Base updates livelock the review.** Each base merge voids the approval, which triggers another.                      | Update from the base only at the review or gate point. Carry a verdict across a clean base merge whose files are disjoint from the pull request's, and anchor that carry chain only on a head the external reviewer cleared. |
| **A merge queue rejects the pull request and the bot re-enqueues it for ever.**                                        | A queue-failure fact bound to the head blocks re-enqueue until the head moves or a human acts. Dequeue before pushing to a queued pull request.                                                                              |
| **The code host wedges:** mergeability stays "unknown" after a push, a check stays queued, a queue entry never leaves. | Each gets a bounded wait and an age threshold that ends in a notice. "Unknown" is waited on, never treated as a refusal and never as a pass.                                                                                 |
| **A check is spoofed or stale.**                                                                                       | Bind a required check to the identity of its producer, not only its name. Count only the newest attempt at the head commit. Decide explicitly, in configuration, whether `skipped` passes.                                   |
| **A reply is written but not published** (it sits in a pending review), and the thread is resolved.                    | Re-read the reply as published before resolving a thread.                                                                                                                                                                    |
| **Comment bursts trip secondary rate limits.**                                                                         | A minimum interval between writes per account, and a back-off of minutes when the code host signals abuse protection.                                                                                                        |
| **The bot reacts to itself.**                                                                                          | A label, comment or push made by the bot never starts work by itself.                                                                                                                                                        |
| **Two parts of the system disagree about "may this merge".**                                                           | One shared merge-eligibility predicate for the gate, reconcile, routing and re-drive.                                                                                                                                        |

## Agents

| Failure                                                                                         | Design answer                                                                                                                                                                                                                                                                |
| ----------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **A fixer claims a fix that does not hold.**                                                    | Verify by running: the commit is on the branch, the named test exists, at least one test ran, and it passed there. A suite that cannot load is an infrastructure error, a third outcome that blames nobody.                                                                  |
| **A fixer "fixes" by weakening the checks.**                                                    | A host diff policy before every push refuses or routes to a human: changed expectations, deleted tests, edits to CI or gate configuration, to the bot's own prompts or to guard scripts, lockfile edits without a manifest change, secret-shaped literals, oversize changes. |
| **Usage-exhausted or auth breakers trip falsely** because an agent printed matching words.      | Classify only from the CLI's own error channel or final error event, at the start of a line, on a run that exited by itself. A code-host auth failure seen inside an agent never opens a runner auth breaker.                                                                |
| **Detached grandchildren survive a tree kill** (file watchers, language servers, test workers). | A job object on Windows; a process group plus a sweep by workspace directory elsewhere.                                                                                                                                                                                      |
| **An agent is alive but looping.**                                                              | Caps on turns and wall time, and detection of the same tool call repeated.                                                                                                                                                                                                   |
| **A cheap classifier deletes a finding or stands in for a review.**                             | Never. A low-cost judgment may sort or route; it cannot close a finding or produce a verdict.                                                                                                                                                                                |
| **The stream is cut and the result is lost.**                                                   | The structured result goes to a result file; the output stream is a convenience. A result binds to its run id and its head.                                                                                                                                                  |

## Stuck threads

A thread is stuck when nothing will ever move it and nobody was told. Every known way of getting there has a guard:

- **A job finished and its follow-up was never enqueued.** Enqueue the follow-up in the same transaction as the finish.
- **A wait on an event that never comes.** Every wait has an expiry and an expiry action; a wait and its follow-up job are written together.
- **A manual breaker nobody was told about.** Opening one posts a notice and shows in the operator view.
- **Endless rate-limit re-queueing that never attempts.** "Not now" refunds the attempt, so it needs its own bound; past it, post a notice.
- **A retry storm.** Budgets are per (thread, head, step): one automatic retry per head, then one notice. A new head resets the budget.
- **Fixing in circles.** After a configured number of rounds, or when findings of the same family keep returning, park for a human.

Reconcile asserts the positive form of all of this: every opted-in open pull request is in a job, in a wait with an expiry, or at a terminal notice for its current head.

## Disk

- Point the home, temporary and tool-cache directories of every child process at a per-job registered directory, or at a bounded shared cache with a quota. Otherwise caches grow outside anything the janitor knows.
- Before deleting, clear read-only attributes, cope with long paths, and never delete through a junction or symbolic link.
- Lease the shared object cache so it is never collected while a workspace references it, and prune stale worktree records.
- Give rescue and warm clones a time-to-live.
- Cap each transcript and rotate logs.
- Set retention per database table.
- Bound the dependency store used by ephemeral workspaces.
- Register lock files, temporary credential files and pending reviews in the resource ledger like any other resource.

## Token economy cautions

Saving tokens must not lower the quality of a verdict. The cautions:

- **Incremental review** hands the reviewer the fix delta plus the whole pull request diff and the earlier findings to re-check. Run a full review every few rounds and after a base merge that overlaps the pull request's files. The final review before a merge is never incremental.
- **Truncation is stated in the prompt.** A review whose context was truncated cannot pass unless it read the rest. Track what was read: a pass within seconds and with no reads is not a pass.
- **Skipping by path class** happens only by explicit configuration and never for security-relevant paths. Skipping an unchanged tree (same tree hash) is safe.
- **The reviewer role has a model floor.** When the allowance runs out, prefer pausing a review to downgrading it, and record the model in the verdict.
- **Measure** tokens per merged pull request and per finding closed, not only per run.
- **Preserved patches** store the base they were made on and are verified before they are applied.
- **Stable prompt prefix first,** so provider-side caching can hit.
