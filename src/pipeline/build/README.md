# pipeline/build

**Responsibility:** pure rules for turning an opted-in issue into a pull request. Nothing calls them.

**Allowed dependencies:** `matchesGlob` from `../aiSkip.ts`. Callers pass plain facts. This folder does not import configuration.

| File                 | What it holds                                                                                                         |
| -------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `facts.ts`           | A fact that was read or was not, and whether an account is a maintainer                                               |
| `mayBuild.ts`        | Whether one issue may be built, bound to the digest of the title and the body                                         |
| `brief.ts`           | Which comments are instructions, and which maintainer comments were left out                                          |
| `rankBuilds.ts`      | The order of opted-in issues, and which ones wait without blocking the rest                                           |
| `mayStartNext.ts`    | One build at a time, under the cap on open pull requests                                                              |
| `judgePlan.ts`       | Premise, then build, wait, split, ask, propose, question, or stop for a protected path                                |
| `concerns.ts`        | Rules first, then the agent's own questions. A concern on a plan asks; after a build the pull request is created held |
| `judgeProof.ts`      | Whether a named test proves the change, is exempt, or is not proven here                                              |
| `judgeBeforePush.ts` | Publish a stored build, wait for a place, stop, check again, or record no change                                      |
| `mayClose.ts`        | When the host may write a closing line, and how closing words are stripped from a commit message                      |
| `judgeAttempt.ts`    | The same failure twice, a cancel, a hold that does not take the slot, and the parts of a split                        |

The repository settings are `build` in configuration. They are accepted and nothing reads them. The roles `plan` and `build`, and a website to look and to change the order, are planned and are not built. See [ADR 0008](../../../docs/decisions/0008-issue-to-pull-request-builder.md).
