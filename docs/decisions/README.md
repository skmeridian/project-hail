# Architecture decision records

This directory is the project's long-term memory: the decisions that shape Project Hail and the reasons for them. People and AI coding agents read it before proposing a change in direction.

## How ADRs work here

- One decision per file, named `NNNN-short-title.md`, numbered in order.
- Each record has a **Status**, a **Date**, the **Context** (what forced a decision), the **Decision**, and its **Consequences** (including the costs).
- Status is one of `Proposed`, `Accepted`, or `Superseded by NNNN`.
- **Accepted records are not rewritten.** To change a decision, add a new record that supersedes the old one, and update only the old record's status line. Typo fixes and clarifications that do not change the meaning are fine.
- Keep records short. An ADR records a decision, not a design document.
- Records describe decisions, not progress. A decision being accepted does not mean it is implemented; the working log in [../memory/NOTES.md](../memory/NOTES.md) tracks state.

## When to write one

Write an ADR when a choice is expensive to reverse, constrains many later choices, or is one a newcomer would reasonably question: a dependency, a data model, a contract other code relies on, a licensing or governance matter.

## Index

<!-- prettier-ignore -->
| No. | Title | Status |
| --- | --- | --- |
| [0001](0001-name-and-scope.md) | Name and scope | Accepted |
| [0002](0002-license.md) | License | Accepted |
| [0003](0003-stack.md) | Technology stack | Accepted |
| [0004](0004-redesign-principles.md) | Redesign principles and stable contracts | Accepted |
| [0005](0005-deployment-cleanup-and-token-economy.md) | Deployment targets, cleanup and token economy | Accepted |
| [0006](0006-policy-plugins-and-supervised-reload.md) | Policy plugins and supervised reload | Accepted |
| [0007](0007-requirements-r1-r11.md) | Requirements R1 to R11 | Accepted |
| [0008](0008-issue-to-pull-request-builder.md) | A builder: from an issue to a pull request | Accepted |
| [0009](0009-fair-claims-under-one-lock.md) | Fair claims, decided in Postgres under one lock | Accepted |
| [0010](0010-leaving-the-merge-queue-after-a-stop.md) | Leaving the merge queue after a stop | Accepted |
| [0011](0011-taking-back-the-check-on-a-queue-commit.md) | Taking back the check on a queue's commit | Accepted |
| [0012](0012-ending-what-hail-started-before-a-repository-is-dropped.md) | Ending what Hail started before a repository is dropped | Accepted |
| [0013](0013-off-by-comment-is-a-full-stop.md) | An `off` by comment stops a pull request in every kind of consent | Accepted |
| [0014](0014-a-review-binds-to-its-base-branch.md) | A review binds to its base branch as well | Accepted |
| [0015](0015-a-repository-another-worker-still-serves.md) | A repository that another worker still serves | Accepted |
| [0016](0016-pull-requests-by-a-listed-bot.md) | Pull requests by a listed bot | Accepted, for shadow mode |
| [0017](0017-a-check-for-another-merger.md) | A check for another merger | Accepted |
| [0018](0018-a-failed-merge-test-holds-the-check-back.md) | A failed merge test holds the check for another merger back | Accepted |
| [0019](0019-a-read-only-decision-before-a-fix.md) | A read-only decision before a fix | Accepted |
| [0020](0020-publish-saved-issue-builds.md) | Publish saved issue builds against the current base | Accepted |
| [0021](0021-consent-on-a-pull-request-hail-built.md) | Consent on a pull request that Hail built | Accepted |

## Template

```markdown
# NNNN. Title

- Status: Proposed
- Date: YYYY-MM-DD

## Context

## Decision

## Consequences
```
