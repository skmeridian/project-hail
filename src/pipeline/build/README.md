# pipeline/build

**Responsibility:** pure rules for turning an opted-in issue into a pull request. `../handlers/buildLook.ts` calls those up to the plan and carries stored split rows through child creation.

**Allowed dependencies:** `matchesGlob` from `../aiSkip.ts` and Node crypto for stable hashes of long paths. `issueFacts.ts` and `decideLook.ts` also read types and `optInStands` from `src/core/buildItems.ts` and types from `src/forge`. Callers pass plain facts. This folder does not import configuration.

| File                 | What it holds                                                                                           |
| -------------------- | ------------------------------------------------------------------------------------------------------- |
| `facts.ts`           | A fact that was read or was not, and whether an account is a maintainer                                 |
| `mayBuild.ts`        | Whether one issue may be built, bound to the digest of the title and the body                           |
| `issueFacts.ts`      | One issue as read from the host, turned into the facts the rules take; unread stays unread              |
| `decideLook.ts`      | One look at an issue: ignore, keep, wait, stop, store, start a new round, look at another, or plan      |
| `brief.ts`           | Which comments are instructions from a maintainer author and maintainer last editor                     |
| `rankBuilds.ts`      | The order of opted-in issues, and which part states unblock, wait or stop dependent parts               |
| `mayStartNext.ts`    | One build at a time, under the cap on open pull requests                                                |
| `judgePlan.ts`       | Premise, then build, wait, split, ask, propose, question, or stop for a protected path                  |
| `validatePlan.ts`    | Evidence quotes at the pinned base, confined paths, protected paths, and size bounds                    |
| `decidePlan.ts`      | Validates a plan, adds host concerns, and maps the existing plan ruling to an issue-row result          |
| `issueReply.ts`      | Reads issue command lines with the shared Markdown scanner and judges trusted replies to a question     |
| `issueNoticeText.ts` | Renders bounded question, stop and done notices, plus short approval-command replies                    |
| `partText.ts`        | Renders bounded, defanged text for a child issue of a split plan                                        |
| `planFiles.ts`       | Reads the files a plan names from the code host, at the commit it was made for                          |
| `concerns.ts`        | Rules first, then the agent's questions. Full concerns are stored separately from shortened notice text |
| `judgeProof.ts`      | Whether a named test proves the change, is exempt by file type, or is not proven here                   |
| `judgeBeforePush.ts` | Publish a stored build, wait for a place, stop, check again up to a limit, or record no change          |
| `judgeRun.ts`        | Whether a run's commits are published, saved work is continued or kept, or that work is released        |
| `addedModules.ts`    | Finds a relative module reference in test source that resolves to a path added by the build             |
| `mayClose.ts`        | When the host may write a closing line. The host writes the only reference to an issue                  |
| `judgeAttempt.ts`    | The same failure twice, a cancel, a hold that does not take the slot, and the parts of a split          |
| `types/results.ts`   | Exhaustive result states for split parts                                                                |

Part links track `nothing left to do` separately from merged work and carry each part's base-move ruling. Push checks include parent consent and bounded waits only for unread facts needed by the current decision; a known stop wins over another unread fact. Label consent follows the approved title and body digest, so restoring that exact text after an outsider edit preserves consent. Long concern paths are hashed for storage and shortened for display. Saved `blocked` and `too-large` work stays until a new round, issue closure or preserved-work retention ends. `../handlers/planRun.ts` and `planTurn.ts` run the planner and keep its paid answers. `../handlers/buildFacts.ts` reads the facts of one look. `../handlers/issueTalk.ts` writes the notices and short replies on the issue, each once, and reads the replies to a question. See [ADR 0008](../../../docs/decisions/0008-issue-to-pull-request-builder.md).
