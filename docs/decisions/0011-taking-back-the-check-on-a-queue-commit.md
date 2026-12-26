# 0011. Taking back the check on a queue's commit

- Status: Accepted
- Date: 2026-12-25

## Context

Hail can publish its own check on the commit that a merge queue builds. A rule can require that check, so a success there can be the last thing the queue waits for. The queue does not ask Hail's gate again. When a person puts the pull request on hold, requests changes or opens a review thread after the success, or an operator switches on the kill switch, the queue still merges on it.

[ADR 0010](0010-leaving-the-merge-queue-after-a-stop.md) lets Hail take its own entry out. That does not cover an entry a person made, or one that Hail is not certain about. It asks for a record of its own for a second exception to "no write without consent".

Removing the opt-in label is different. It says who drives the pull request, not that the code must not merge, and the person who queued it wants the merge. A hold, a person's request for changes, an open thread and the kill switch say that it must not merge now. So does `bot:off` in a comment: it is a person's stop in words, and whoever writes it on a queued pull request expects that nothing more happens because of Hail. A request for changes says "do not merge now" as clearly as a hold. Then the success is a false claim of Hail's own.

## Decision

Hail sets **its own** check on the queue's commit from success back to pending when a hold is in force, a person who may do so switched Hail off with a comment, a person requested changes, a review thread is open or was resolved without an answer, or the kill switch is on.

- A hold, a request for changes and an open thread are the gate's own conditions. A request stands until its author approves or somebody who may lift a hold clears or dismisses it; a plain comment does not lift it. The one list of the gate says for each condition whether it takes the success back, so a new condition cannot be forgotten here. What of them cannot be read counts as there.
- A hold and an `off` count from the moment they are written, whether or not Hail has handled the comment, and also after the label is gone. A hold counts until it is lifted, an `off` until a later opt-in answers it ([ADR 0013](0013-off-by-comment-is-a-full-stop.md)). Any other command that Hail has not handled yet takes nothing back. It only delays a new success, by seconds, until its job ran.
- It happens also when the opt-in is gone as well. That is the **one more write** without consent. It covers a success that rests on another one too: when Hail's check is no success any more at this head or for an entry ahead, whose changes the commit holds, it goes back.
- When a success goes back, the entries behind it that Hail follows are looked at at once, by a job beside their planned look.
- A removed label, an author who is no longer trusted, or consent that cannot be read take nothing back by themselves. Hail then does nothing new: no success on this or a later commit of the queue, and no new entry. The standing success covers only the commit it was given for. Hail's own entry still comes out as in ADR 0010.
- Only a success goes back, only to pending. The text is fixed, and names what is in the way and what lifts it.
- Right before the write Hail reads once more what is in the way, that the queue's commit still stands for the exact head that was judged, and that the instance still holds the repository's lease.
- When nothing is in the way any more, the same commit can get its success again while it is in the queue. Not while the kill switch is on.
- The write happens once for each commit of the queue, reason and turn. A turn ends when the success is set again.
- One notice on the pull request says why the entry waits. For a hold it is the gate's own notice, for a request for changes and an open thread one of its own. It names who has to approve, without notifying them. Without consent, after an `off`, under the kill switch, and when Hail could not read whether anything is in the way, there is none, only the log event `checks.queue-taken-back` and the metric `hail_queue_checks_taken_back_total`.
- In shadow mode and for a repository that is off Hail writes no check, so nothing is taken back there.

## Consequences

- A hold now also works on an entry that somebody else made, where the code host requires the check.
- GitHub lets a queue wait for its checks only for the time set as "Status check timeout", and then takes them as failed. A pull request that fails is removed from the queue, and the commits of those behind it are built again without it. So a waiting entry does not block the queue for ever, but it can cost its place.
- Until then an entry behind keeps a success of its own, although its commit holds the changes of the one in front. Hail judges those in front by the check at their own head, which is about the reviews only. Whether the queue can merge past the waiting entry is up to its settings.
- A hold by command works without the opt-in too: Hail records it and takes the success back, but says nothing on the pull request. The person who placed it sees the reason at the check.
- A read that fails can cost a success until the next look, five minutes at most.
- A merge that happens before Hail looks stays.
