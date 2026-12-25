# examples

Example configurations for Project Hail (HAIL: Human AI Loop).

| File                                                                 | Shows                                                                                                                                                             |
| -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`minimal.yaml`](minimal.yaml)                                       | The smallest useful configuration: one forge, one agent, one repository, every default.                                                                           |
| [`full.yaml`](full.yaml)                                             | Two forges, two rotating CLI agents and a local model, an external reviewer, budgets and the exhaustion policy, the security gate, checks, merge windows.         |
| [`open-models.yaml`](open-models.yaml)                               | Review and fix on models called directly over an API, with no agent CLI: two local and two hosted endpoints. See [`docs/open-models.md`](../docs/open-models.md). |
| [`single-developer.yaml`](single-developer.yaml)                     | One developer, one machine: polling, internal review only, a person merges.                                                                                       |
| [`small-team.yaml`](small-team.yaml)                                 | A small team: two agents that stand in for each other, an external reviewer that only advises, a person merges.                                                   |
| [`busy-repository.yaml`](busy-repository.yaml)                       | One repository with many pull requests: merge queue, regenerated lockfiles, both reviews required.                                                                |
| [`many-repositories.yaml`](many-repositories.yaml)                   | One installation, many repositories: shared defaults, small overrides, a daily budget for each repository.                                                        |
| [`process-full.yaml`](process-full.yaml)                             | Every stage on: internal review, external review, fixer, and Hail merges.                                                                                         |
| [`process-no-external-review.yaml`](process-no-external-review.yaml) | Internal review and fixer, no external review.                                                                                                                    |
| [`process-fixer-only.yaml`](process-fixer-only.yaml)                 | Only the fixer: no review by an agent, and a person merges.                                                                                                       |
| [`process-mixed.yaml`](process-mixed.yaml)                           | One installation, three repositories, each with different stages.                                                                                                 |

The files from `single-developer.yaml` to `many-repositories.yaml` are starting points for a situation; [`docs/recommendations.md`](../docs/recommendations.md) says which to pick and why. The `process-*` files show which stages a repository can run; [`docs/stages.md`](../docs/stages.md) describes every combination.

Other examples:

| Path                                                               | Shows                                                                                                                                                                                                                                                                                                                        |
| ------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`reviewers/`](reviewers/README.md)                                | External reviewer definitions: [`hosted-comment-bot.yaml`](reviewers/hosted-comment-bot.yaml), [`auto-review-bot.yaml`](reviewers/auto-review-bot.yaml), [`human-approval.yaml`](reviewers/human-approval.yaml) and [`required-check.yaml`](reviewers/required-check.yaml). See [`docs/reviewers.md`](../docs/reviewers.md). |
| [`external-review-quick.yaml`](external-review-quick.yaml)         | A complete configuration: external review the short way, with one person as the second opinion.                                                                                                                                                                                                                              |
| [`external-review-full.yaml`](external-review-full.yaml)           | A complete configuration: external review with every setting. A service asked by comment, one that reports a check, and a person.                                                                                                                                                                                            |
| [`policy/docs-single-round.mjs`](policy/docs-single-round.mjs)     | A policy plugin: a pull request that only changes documentation gets at most one review round.                                                                                                                                                                                                                               |
| [`policy/dependency-approval.mjs`](policy/dependency-approval.mjs) | A policy plugin: a change to a dependency manifest needs a human approval of the current head commit before a merge. See [`docs/policy.md`](../docs/policy.md).                                                                                                                                                              |

Every setting is described in [`docs/configuration.md`](../docs/configuration.md).

**These are design sketches, not working setups.** Hail is pre-alpha. The test suite checks that each configuration file is valid and that `hail config check` prints no warning for it (a file that is meant to show a warning says "demonstrates a warning" in its row above), that each reviewer definition parses and that each policy plugin loads, but nothing is composed into a runnable worker, so the loop they describe cannot be run yet.

All values are invented placeholders: organisation and repository names, logins, hosts, agent adapter ids and every model id. Hail has no built-in model name; replace the placeholders with your own. No file here contains a secret, and none ever should: a secret is declared under `secrets` as the place it lives and referenced as `${secret:NAME}`.

Example deployment manifests (Compose, systemd, Kubernetes, serverless ingest) and observability files are under [`../deploy/`](../deploy/README.md), not here.
