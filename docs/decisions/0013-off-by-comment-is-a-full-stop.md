# 0013. An `off` by comment stops a pull request in every kind of consent

- Status: Accepted
- Date: 2026-12-25

## Context

`bot:off` in a comment did something only where consent is given by command. Under a label, a review request or a branch name the comment was accepted, answered by nothing, and changed nothing. A person who writes "off" and sees the bot go on has every reason to think that it cannot be stopped.

Two rules stood in the way of a simple fix. Hail posts nothing on a pull request that is not opted in, so it could not have said that it is off now. And commands count only on a pull request that is opted in, so a stop that is written right after the label came off would have been lost at the next opt-in.

## Decision

**An `off` by a person who may give it is a full stop of the pull request, whatever the kind of consent.** It has the effect of a withdrawn opt-in: no review, no fix, no request to an outside reviewer, no merge. Hail's own entry comes out of the merge queue ([ADR 0010](0010-leaving-the-merge-queue-after-a-stop.md)). An agent at work is ended and its result is thrown away. A new commit does not lift the stop. Hail never takes the label or the request away itself.

- **It is recorded** by the id of its comment, with who and since when, and the consent reader asks for it on every read. A stop that cannot be read means no consent. Editing or deleting the comment afterwards does not lift it.
- **Two things lift it:** a later `on` by a person who may opt in, or an opt-in that is given again. A label that is set again carries its time. A review request has none, so Hail must have seen it gone. A branch name cannot be given again, so there only `on` lifts it. Either way the pull request starts afresh at its current commit.
- **The order of the comments decides, not the order their events arrive in.** This is the rule for `hold` and `unhold`: Hail remembers when the newest allowed `on` was written, and an `off` it finds later that is older than that is over. An `off` counts from its last edit, so editing a comment into `off` stops. An `on` counts from its creation, so editing an old comment starts nothing. Of two in the same second, `off` wins.
- **It fails closed.** If the role of the author cannot be read, Hail tries once more, and then the `off` counts. The answer says so. For `on` such an author does not count.

**Two exceptions follow, and they are the reason for this record:**

1. **Hail posts one answer after consent ended.** It says that Hail is off, by whom, and how to start it again. It is posted only for an `off`, once, and only where the pull request was opted in until then. After any other end of consent Hail posts nothing, as before.
2. **A trusted person's `off` and `hold` count without an opt-in.** They are only recorded then, without an answer. Both only stop, and what they stop may still be under way: an entry in the merge queue, or the next opt-in.

## Consequences

- "A person can stop Hail at any time" holds for a comment too, on every code host and in every kind of consent.
- Where consent is given by command, a trusted author's `off` stays what it was, part of the consent itself: a trusted account that edits the tag out of the comment withdraws it. The recorded stop covers the people who hold the role but are not on the list of trusted authors.
- A person who may use `off` can stop a pull request that somebody else opted in. That is meant. `off` needs the role `maintainer` unless the installation lowers it.
- While roles cannot be read at all, any account can stop a pull request with a comment. It cannot start or change anything. Lists of account ids need no such read and are not affected.
- A stop can be forgotten. The answer names the way back; showing stopped pull requests in the overview comes separately. No reminder is posted: after the one answer Hail writes nothing more. That includes an `on` by an account that may not opt in: while the stop stands it is refused without a comment, because the answer has said already who may start Hail again.
