# 0017. A check for another merger

- Status: Accepted
- Date: 2026-12-27

## Context

A team can let Hail review and fix while something else merges: another program, or a person. Hail's check for the reviews tells that merger only what the reviews said. It does not know a hold or an `off`, which stand in comments, in the description or in Hail's own records, and which no rule of the code host reads. Such a merger would merge past them.

A merger that parses Hail's comments would have to repeat Hail's rules about who may place and lift a hold, and would break when a text changes.

## Decision

Hail can publish a **second check** at the head of a pull request (`checks.publish.clear`, off unless it is named). It is a success only when the reviews passed at exactly this commit, by the same rule as the other check, the pull request is opted in, and there is no hold, no `off` and no operator's stop. Otherwise it is pending, and its title begins with one fixed word: `off`, `hold`, `stopped`, `unreadable`, `not-reviewed` or `new-head`. It never fails: a hold is no mistake in the change.

- A hold and an `off` take a success back to pending **also when the opt-in is gone**. An `off` ends the opt-in itself, so the check could otherwise never show it. This extends the exception of [ADR 0011](0011-taking-back-the-check-on-a-queue-commit.md) from the commit of a merge queue to the head: only Hail's own check, only from success, only to pending, only with fixed words.
- A removed label alone takes nothing back, as in ADR 0011. It says who drives the pull request, not that the change must not be merged. Hail gives no new success without consent.
- A hold and an `off` count from the moment they are written, whether or not Hail has handled the comment. Another command that is not handled yet only delays a new success.
- When the code host does not answer, the first try takes nothing back, because it is mostly over within seconds. From the second try on, about 45 seconds later, what cannot be read counts as a hold. At a rate limit it does at once, because the end of one can be far away.
- What the code host shows itself is not in the check: drafts, open review threads, a person's request for changes, tests, required approvals. The merger reads those there.
- Right before the write everything is read once more. A success goes back unless that read shows that nothing is in the way any more: a read that fails, or another reason, does not save it. Anything else is published only when that read says the same.
- In shadow mode nothing is published.

## Consequences

- A merger needs three facts to use it: the name, Hail's App as the producer, and the exact head commit. It must not read the title to decide; the title is for people.
- The check follows an event. Between a hold and the check lies the time until Hail hears of it, a few seconds with webhooks and up to the polling interval without them. A merger that has queued the pull request has to look again until it is merged.
- An operator's stop starts no look by itself. It counts at the next look at the pull request, so the other merger needs a stop of its own.
- Two pull requests with the same head commit share the check, as with the other one.
