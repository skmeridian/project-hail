# pipeline/build

**Responsibility:** pure rules for turning an opted-in issue into a pull request. Nothing calls them.

**Allowed dependencies:** `matchesGlob` from `../aiSkip.ts`. Callers pass plain facts. This folder does not import configuration.

| File                 | What it holds                                                                                              |
| -------------------- | ---------------------------------------------------------------------------------------------------------- |
| `facts.ts`           | A fact that was read or was not, and whether an account is a maintainer                                    |
| `mayBuild.ts`        | Whether one issue may be built, bound to the digest of the title and the body                              |
| `brief.ts`           | Which comments are instructions, and which maintainer comments were left out                               |
| `rankBuilds.ts`      | The order of opted-in issues, and which ones wait without blocking the rest                                |
| `mayStartNext.ts`    | One build at a time, under the cap on open pull requests                                                   |
| `judgePlan.ts`       | Premise, then build, wait, split, ask, propose, question, or stop for a protected path                     |
| `concerns.ts`        | Rules first, then the agent's questions. An approved plan is clear; after a build only a new concern holds |
| `judgeProof.ts`      | Whether a named test proves the change, is exempt by file type, or is not proven here                      |
| `judgeBeforePush.ts` | Publish a stored build, wait for a place, stop, check again up to a limit, or record no change             |
| `judgeRun.ts`        | Whether a run's commits are published, its saved work is continued once, or that work is released          |
| `mayClose.ts`        | When the host may write a closing line. The host writes the only reference to an issue                     |
| `judgeAttempt.ts`    | The same failure twice, a cancel, a hold that does not take the slot, and the parts of a split             |

Part links track `nothing left to do` separately from merged work. Push checks include issue/repository/cancel facts and time-based place waits. The repository settings are `build` in configuration. They are accepted and nothing reads them. The roles `plan` and `build`, and a website to look and to change the order, are planned and are not built. See [ADR 0008](../../../docs/decisions/0008-issue-to-pull-request-builder.md).
