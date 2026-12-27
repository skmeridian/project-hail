# 0018. A failed merge test holds the check for another merger back

- Status: Accepted
- Date: 2026-12-27

## Context

The check for another merger ([ADR 0017](0017-a-check-for-another-merger.md)) says that nothing Hail knows of holds a pull request back. Heavy tests often run only on the commit that a merge queue builds. When one of them fails, the queue removes the pull request, and its own checks stay green. A success at that commit would then mislead people and the other merger.

## Decision

When the queue removed the pull request because of a failed check, the check goes back to pending, with one of two more fixed words: `fixing` while Hail's fixer has the failure, and `merge-test` once a person was told.

- It stays pending until a new commit, or until somebody Hail trusts says `retry` at that commit.
- It stays a success only when the failure is known not to be the pull request's: the same check failed on the commit before, or it failed outside the code. The other merger may then queue the same commit again.
- A failure that Hail recorded while the pull request was opted in takes the success back **also when the opt-in is gone since**. This is the exception of ADR 0017 with one more reason: only Hail's own check, only from success, only to pending, only with fixed words.

## Consequences

- When Hail cannot tell whose failure it was, a person has to act before the other merger goes on.
- The other merger should not queue a commit again by itself that the queue removed for a failed test. The check is the second guard, not the only one.
