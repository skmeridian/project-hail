# 0010. Leaving the merge queue after a stop

- Status: Accepted, replaced in part by [ADR 0012](0012-ending-what-hail-started-before-a-repository-is-dropped.md)
- Date: 2026-12-25

## Context

Hail re-reads consent before every side effect and writes nothing without it. In `queue` mode that rule worked against its own purpose. Hail puts a pull request into the code host's merge queue, and the queue merges it some minutes later. When a person withdrew consent in between, Hail did nothing more, so its entry stayed and the queue merged after the stop. The same happened when a repository went to shadow mode, and when an operator switched on the kill switch.

## Decision

Hail may make **one write** after the permission to merge has ended: take **its own** entry out of the merge queue.

- It applies when consent is gone (label removed, `off` command, author no longer allowed), when the repository is in shadow mode, and when the kill switch is on.
- Consent or a kill switch that cannot be read counts as a stop, but not at once: each removal costs the queue a new batch, and one fault must not empty it. How long Hail reads again first depends on the failure. An error that will be the same next time (forbidden, not found) gets two more reads, two seconds apart. Any other error (a 502, a timeout, the database) gets two minutes, with growing gaps. After a rate limit Hail waits for the reset the code host names, but five minutes at most, the time between two regular looks at an entry. When it can be read again and nothing stops the merge, the gate may queue the same commit again.
- An entry is Hail's only when Hail's record of a live request for that commit agrees with what the code host reports directly before the write: the account id that queued it, and the entry itself, by its id or, where an id is missing, by the head and the time it was queued (within two minutes). The account alone is not enough, because a person may share it. Any other entry, and one that is not certain, is left alone.
- Nothing else is written to the code host because of it. After withdrawn consent Hail posts nothing.
- The instance must still hold the repository's lease, read directly before the write.
- In shadow mode the write guard has a single named function for it, `leaveQueueAfterStop`. The operation is fixed in that function, it demands the record of the request, and it logs `effect.after_stop`. It gives no access to any other write.
- When the removal fails or cannot be confirmed, Hail tries again. After two minutes it asks once, in a notice, that a person take the pull request out. Where Hail may post nothing, only the operator sees it, in the log (`merge.queue_left.warn`) and in the metric `hail_merge_queue_not_left_total`.
- A merge the queue finished first is recorded as the merge it is.

## Consequences

- "A person can stop Hail at any time" now also holds for what Hail already asked the code host to do.
- The rule "no write without consent, none in shadow mode" has an exception. It is acceptable because it only takes back something Hail started. A second exception needs its own record.
- A repository with `mode: off` is not covered. Hail gives up the lease of a repository it does not serve and may write nothing there. The order is therefore: shadow first, then off.
- A small race stays. The removal request names the pull request, not the entry, so when a person queues it again between Hail's last read and the request, their entry comes out. Nothing merges by that, and they can queue it once more.
- A code host that does not say who queued an entry gets no removal after a stop.
