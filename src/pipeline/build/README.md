# pipeline/build

**Responsibility:** pure rules for turning an opted-in issue into a pull request. Nothing calls them.

**Allowed dependencies:** none. Callers pass plain facts. This folder does not import configuration.

| File              | What it holds                                                            |
| ----------------- | ------------------------------------------------------------------------ |
| `facts.ts`        | A fact that was read or was not, and whether an account is a maintainer  |
| `mayBuild.ts`     | Whether one issue may be built                                           |
| `rankBuilds.ts`   | The order of opted-in issues, and which ones wait                        |
| `mayStartNext.ts` | One build at a time, under the cap on open pull requests                 |
| `judgePlan.ts`    | Build, wait, split, ask, propose, question, or stop for a protected path |

The repository settings are `build` in configuration. They are accepted and nothing reads them. The roles `plan` and `build`, and a website to look and to change the order, are planned and are not built. See [ADR 0008](../../../docs/decisions/0008-issue-to-pull-request-builder.md).
