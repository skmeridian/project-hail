# 0021. Consent on a pull request that Hail built

- Status: Accepted
- Date: 2026-12-29

## Context

Hail opens a pull request for an issue that a maintainer opted in. The author is Hail's own account, which is not a trusted author, and the opt-in label on it was set by Hail. A label that Hail sets on its own work must not count as somebody's word. Without a further rule Hail could therefore never review or fix what it built.

## Decision

The person who opted the issue in has opted the pull request in too. This holds only while all of the following do, read again before every side effect:

- Hail's own account is the author, the head is in the same repository, and Hail's record of a build names exactly this pull request: its number, the repository by the id that stays when it is renamed, and the branch.
- That build is in state `open`. When it has ended, only a person's own opt-in on the pull request counts.
- The person may still opt pull requests in now.
- In `label` mode the label is on the pull request. When a person set it last, that person's word counts instead. When somebody set it who may not, nothing counts. In `command` mode a person's `on` counts the same way.
- No `off` stands. It is always newer than the opt-in of the issue, so only a person's own opt-in after it lifts it.
- Every change of the branch since it was created was made by Hail and is on record, or by an account that may opt in. Who a commit names as its author says nothing.

When somebody else changed the branch, Hail does nothing on the pull request but say so, once for each head, with the account that made the newest change it does not accept. A person who may opt in can accept the change by opting in again after that comment. That covers the branch up to the head that the comment names. Whatever was pushed later is judged by itself, also when it arrived before the label.

Hail's own account gets no role from this. Its pull request is not trusted text: the configuration in its checkout is not used, and it cannot approve, command or lift a hold. The person who opted the issue in may approve it like anybody else.

The agents that built the change are recorded as its authors. `review.distinct_from_fixer` keeps them from reviewing the pull request for as long as it is open, also after another agent fixed something: almost all of the change stays theirs.

## Consequences

- Closing the issue or taking its label off does not stop the pull request ([ADR 0008](0008-issue-to-pull-request-builder.md)). Taking the label off the pull request, or `off`, does.
- The comment about a change by somebody else is written without consent on the pull request. It is the only thing Hail writes there then.
- A code host that cannot list the changes of a branch leaves this consent unreadable. Among the supported ones only GitHub can.
- The records of a pull request go with the rest of its history after the retention time. One that is opened again later needs a person to look at it first.
