# 0011. Taking back the check on a queue's commit after a stop

- Status: Proposed
- Date: 2026-12-25

## Context

Hail can publish its own check on the commit that a merge queue builds. A rule can require that check, so a success there can be the last thing the queue waits for. The queue does not ask Hail's gate again. When a person puts the pull request on hold, opens a review thread or withdraws consent after the success, the queue still merges on it.

[ADR 0010](0010-leaving-the-merge-queue-after-a-stop.md) lets Hail take its own entry out. That does not cover an entry a person made, or one that Hail is not certain about. Without consent Hail writes nothing else, so there the success stayed. ADR 0010 asks for a record of its own for a second exception.

## Decision

Hail may make **one more write** without consent: set **its own** check on the queue's commit from success back to pending.

- It applies when one of these no longer holds or cannot be read: the author is trusted, the pull request is opted in, no hold is in force, every review thread is resolved, the kill switch is off. They are the gate's own conditions.
- Only a success is taken back, only on the commit the queue names for this pull request, and only in the direction of pending. Without consent Hail never publishes a success or a failure.
- The text is fixed and names the pull request, the reviewed commit and the possible reasons. It does not say which one it is.
- The instance must still hold the repository's lease, read directly before the write.
- It does not apply in shadow mode or when the repository is off. There Hail writes no check at all.
- The check on the pull request's own head stays about the reviews only.

## Consequences

- A stop now also works on an entry that somebody else made, where the code host requires the check.
- The entries behind that pull request wait too, because their commits contain it, until it leaves the queue or the stop is lifted. The check of each of them looks at the reviews of those ahead and not at their holds, so an entry behind can keep a success of its own. Hail documents that.
- A read that fails can cost a success until the next look, five minutes at most. That is the safe direction.
- A merge that happens before Hail looks stays.
