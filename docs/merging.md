# Merging

Project Hail (HAIL: Human AI Loop) treats the merge as its most guarded side effect. This page describes how a merge is decided, planned, carried out and verified. Hail is pre-alpha: what is described here is the pure decision logic in [`src/pipeline/merge`](../src/pipeline/merge). The handler that performs the writes is not built yet; it will supply the `MergeExecutorDeps` interface that module exports.

Agents never merge. The host does, from facts it has just read, and only for the commit that was reviewed.

## The decision

`planMerge(facts, config, capabilities, now)` returns one of two things:

- a **plan**: mode, strategy, the expected head commit, the commit message, and whether the branch is deleted afterwards; or
- a **refusal**: the precondition that decided, a stable reason code, what the loop does instead, and, where a person is needed, exactly one notice saying what stopped, why, and what they can do.

Every fact is read again immediately before the decision, and each carries its own readability. **A fact that could not be read is a refusal, never a plan.** There are no defaults.

### Preconditions, in order

The first one that does not hold decides.

| #   | Precondition      | Holds when                                                                    | Otherwise                                                              |
| --- | ----------------- | ----------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| 1   | consent           | The pull request is opted in and its author is trusted.                       | Stop silently. Unreadable consent is absent consent.                   |
| 2   | pull request      | It is open and its head is still the expected commit.                         | Stop silently (merged, closed, or a new head that gets its own cycle). |
| 3   | kill switch       | The operator has not stopped all merging.                                     | Refuse.                                                                |
| 4   | hold              | No hold marker is in force.                                                   | Refuse.                                                                |
| 5   | review            | A passing review is recorded for exactly this head.                           | Route to a review (none, or another head); refuse (changes requested). |
| 6   | external review   | No reviewer chain is configured, or it approved exactly this head.            | Park (waiting), route (another head), refuse (changes, stalled).       |
| 7   | threads           | No review thread is unresolved.                                               | Refuse.                                                                |
| 8   | checks            | The [checks verdict](checks.md) is `green` and is for this head.              | Park (pending, missing), refuse (red, unreadable).                     |
| 9   | security          | The scan of this head found no secret and no vulnerability above policy.      | Refuse; re-scan when the result is for another head.                   |
| 10  | mergeable         | No conflict with the base.                                                    | Route to conflict resolution; bounded wait while unknown (below).      |
| 11  | draft             | The pull request is not a draft.                                              | Park with a notice.                                                    |
| 12  | up to date        | The head contains the base, where that is required (below).                   | Route to a branch update, or refuse.                                   |
| 13  | budget            | No budget stop is in force.                                                   | Refuse.                                                                |
| 14  | window            | Now is inside a merge window and outside every freeze.                        | Wait until merging opens, with one notice.                             |
| 15  | strategy and mode | The repository allows the configured strategy and offers the configured mode. | Refuse (a configuration problem).                                      |
| 16  | queue             | In queue mode: the queue has not already rejected this head.                  | Refuse.                                                                |
| 17  | already requested | The queue entry or auto-merge this plan would create does not exist yet.      | Stop silently.                                                         |

Consent is first on purpose: without it Hail does nothing on a pull request, and posting a notice is doing something.

This list is the one merge-eligibility rule (`mergeEligibility`). The gate, the merge, reconcile and re-drive are meant to ask this same function on fresh facts rather than keep rules of their own.

### What a refusal leads to

| Stop     | Meaning                                                              | Notice                                      |
| -------- | -------------------------------------------------------------------- | ------------------------------------------- |
| `skip`   | Nothing to do.                                                       | Never.                                      |
| `route`  | Another job takes over (review, conflict resolution, branch update). | No.                                         |
| `retry`  | A transient condition (a rate limit, a result for another head).     | No.                                         |
| `wait`   | Look again at a stated time.                                         | Only for a closed merge window or a freeze. |
| `park`   | Wait for an event.                                                   | When a person can unblock it.               |
| `refuse` | A person must act.                                                   | Always.                                     |

A notice is posted once per reason and head. Notices are built from fixed text, counts and codes; pull request text (for example the reason written in a hold marker) is never repeated in them.

### Wedges: when the code host stops answering

Code hosts sometimes get stuck. Each known case has an age limit and ends in one notice instead of an endless wait or a premature refusal.

- **Mergeability unknown.** After a push a code host may report "unknown" while it computes. Hail waits quietly up to `merge.mergeability_wait`, measured from when the head was first seen. After that it tells a person once and keeps waiting for the answer; it does not refuse the merge on "unknown" alone.
- **A check queued forever** is handled by the checks model; see [checks](checks.md).
- **A stuck merge-queue entry** is reported after `merge.queue_stuck_after` (below).

## Strategy and mode

**Strategy** is per repository: `squash`, `merge`, `rebase` or `fast-forward`. It is validated against what the repository allows. `fast-forward` always needs an up-to-date branch.

**Mode** says who performs the merge:

| Mode         | What Hail does                                                                 |
| ------------ | ------------------------------------------------------------------------------ |
| `direct`     | Calls the code host's merge, naming the expected head commit.                  |
| `auto-merge` | Arms the code host's own auto-merge.                                           |
| `queue`      | Adds the pull request to the code host's merge queue and tracks the entry.     |
| `manual`     | Only marks the pull request ready (status, label or comment). A person merges. |
| `dry-run`    | Writes nothing and logs the plan.                                              |

Every mode goes through the same preconditions.

### The commit message

For `squash` and `merge`, the title and body come from operator-written templates with the placeholders `{number}`, `{title}`, `{head}`, `{short_head}` and `{base}`, plus configured trailer lines.

- The message is built from trusted fields only. The pull request title is used only when its last editor is trusted; otherwise `{title}` becomes `Merge pull request #<n>`.
- Every substituted value is forced onto a single line, so no field can add a trailer or a paragraph.
- An unknown placeholder or a malformed trailer is a refusal, not text passed through.

### Deleting the branch

With `merge.delete_branch`, the head branch is deleted after a confirmed merge, unless:

- another open pull request targets it, **or whether one does could not be read**;
- it belongs to a fork;
- it is the base branch or matches `merge.protected_branches`.

Keeping a branch never blocks the merge.

## Base drift

Whether a head that is behind its base must be updated is one decision (`decideBaseDrift`):

- If being up to date is not required (`merge.sync.require_up_to_date` is off and the strategy is not `fast-forward`), drift is ignored. Conflicts are a separate precondition.
- If it is required, `merge.sync.policy` decides: `merge-base` routes to a branch update, `require-human` and `never` ask a person.
- "Could not find out" is never read as "up to date".

Two rules keep this safe:

- **A branch update is a merge of the base into the head. Never a rebase, never a force-push.** A review binds to a commit, and history that was reviewed is not rewritten.
- **A branch is updated only at the review/gate point,** never in reaction to every push to the base. A new head voids the review; updating on every base push would make busy pull requests invalidate each other without end. After an update, the approval either carries (when the update is provably a clean merge that does not touch the pull request's files) or the head is reviewed again.

## Carrying out a plan

The merge is idempotent and verified.

1. **One effect per thread and head.** The effect key is `(thread, head, merge)`. The record moves from reserved to attempted (immediately before the call) to confirmed.
2. **The call names the expected head.** Where the code host has no such guard, the adapter re-reads the head immediately before merging.
3. **The pull request is read again after the call,** and that read decides what happened (`interpretMergeResult`):

| The call said               | The re-read shows              | Result                                                                |
| --------------------------- | ------------------------------ | --------------------------------------------------------------------- |
| anything                    | merged at the expected head    | Merged. Confirm the effect.                                           |
| anything                    | merged at another head         | Not a success. A person is told.                                      |
| success                     | still open                     | Unconfirmed: read again later; after the last read, a person is told. |
| no usable answer            | still open                     | Unconfirmed: read again later, **do not call again**.                 |
| no usable answer            | still open after the last read | Not applied. Release the effect and decide again from fresh facts.    |
| success or no usable answer | unreadable                     | Unconfirmed.                                                          |
| rejected: head mismatch     | open                           | The head moved; stop silently.                                        |
| rejected: conflict          | open                           | Route to conflict resolution.                                         |
| rejected: other             | open                           | A person is told.                                                     |
| rate limited                | any                            | Retry later without spending an attempt.                              |

A call that errored after the request was sent has an **unknown** outcome, not a failed one. It is settled by reading. A job that finds the effect in the attempted state (after a crash, a retry or a duplicate) confirms by reading and never sends a second call for the same head.

For `auto-merge` and `queue`, the re-read looks for the armed flag or the queue entry instead of a merged state.

After a confirmed merge: branch deletion if planned, the cleanup job, and the configured follow-ups. Hail does not revert automatically.

## The merge queue

In `queue` mode Hail tracks the entry it created (`nextQueueStep`):

| Observation                                          | Step                                                           |
| ---------------------------------------------------- | -------------------------------------------------------------- |
| Still queued                                         | Keep waiting.                                                  |
| Merged                                               | Done.                                                          |
| No longer in the queue, pull request open, same head | Evicted: record the failure, post one notice.                  |
| Marked unmergeable, or the entry is for another head | Evicted: dequeue, record the failure, post one notice.         |
| The head moved                                       | Superseded: dequeue if still queued; the new head starts over. |
| Queued longer than `merge.queue_stuck_after`         | Stuck: post one notice and keep tracking.                      |
| Unreadable                                           | Nothing changes; look again.                                   |

- **An eviction is a fact bound to the head.** Hail will not enqueue that same commit again by itself: a pull request the queue keeps rejecting is not fed back in a loop. A new head, or a person asking for a retry, clears it.
- **Hail dequeues before it pushes.** It never pushes to a branch whose pull request sits in the queue; when it cannot tell whether it does, it does not push.

## Merge windows and freezes

- `merge.windows`: weekly periods in which merging is allowed, each with days, a start and end time, and a fixed UTC offset. A window may run past midnight. With none configured, merging is always allowed.
- `merge.freeze`: periods in which nothing merges. A freeze wins over a window.
- A window or freeze that cannot be understood closes merging rather than being ignored.
- Outside a window Hail waits, says so once, and merges when merging opens again.

Windows use a fixed UTC offset, not a named time zone, so they do not follow daylight-saving changes.

## Configuration keys

These are the keys the logic expects. The configuration loader is a separate module and may not exist yet.

| Key                             | Meaning                                                       |
| ------------------------------- | ------------------------------------------------------------- |
| `merge.mode`                    | `direct`, `auto-merge`, `queue`, `manual` or `dry-run`.       |
| `merge.strategy`                | `squash`, `merge`, `rebase` or `fast-forward`.                |
| `merge.delete_branch`           | Delete the head branch after a merge, where safe.             |
| `merge.protected_branches`      | Names or globs of branches never deleted.                     |
| `merge.title_template`          | Commit title template.                                        |
| `merge.body_template`           | Commit body template.                                         |
| `merge.trailers`                | Trailer lines appended to the commit body.                    |
| `merge.sync.policy`             | `merge-base`, `require-human` or `never`.                     |
| `merge.sync.require_up_to_date` | Whether the head must contain the base before merging.        |
| `merge.windows`                 | Weekly merge windows.                                         |
| `merge.freeze`                  | Freeze periods.                                               |
| `merge.mergeability_wait`       | Quiet wait on "mergeability unknown" before a person is told. |
| `merge.queue_stuck_after`       | Age at which a queue entry is reported as stuck.              |
