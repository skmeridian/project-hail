# Stages: which parts of the process a repository runs

Project Hail (HAIL: Human AI Loop) can review a pull request, ask an outside reviewer, fix what they find, and merge. Each repository chooses which of these run. Any mix is possible.

**Hail is pre-alpha.** The settings on this page load and are checked today. `hail worker` runs them; [status.md](status.md) says what works. They are about pull requests, whoever opened them. Building one from an issue is a switch of its own: see [From an issue to a pull request](building.md).

## The four switches

Each stage has one setting. There is no separate "process" setting: a second place that says the same thing could disagree with the first.

| Stage           | Setting           | Values                                               | Default                                              |
| --------------- | ----------------- | ---------------------------------------------------- | ---------------------------------------------------- |
| Internal review | `review.internal` | `required`, `advisory`, `off`                        | `required`                                           |
| External review | `review.external` | `required`, `advisory`, `off`                        | `required` when a reviewer is configured, else `off` |
| Fixer           | `fix.enabled`     | `true`, `false`                                      | `true`                                               |
| Merge           | `merge.mode`      | `direct`, `auto-merge`, `queue`, `manual`, `dry-run` | `direct`                                             |

- `required`: the review runs, and a merge needs its pass.
- `advisory`: the review runs and its verdict is posted. It blocks nothing.
- `off`: the review never runs. No model is called, and no outside reviewer is asked, waited for or needed.
- With `manual`, Hail says when a pull request is ready and a person merges it. With `dry-run`, Hail only logs.

Set them under `defaults` for every repository, and under `repos.<slug>` for one. Every setting is described in [configuration.md](configuration.md).

## See what a repository runs

`hail config check` prints the stages of every repository, with defaults and overrides applied:

```text
stages:
  octo-org/widgets
    internal review: required: it runs, and a merge needs its pass
    external review: required: it runs, and a merge needs its pass
    fixer: on
    secret scan: on: a merge needs a clean scan of every commit
    vulnerability scan: off: no source is configured, so nothing is scanned
    merge: Hail merges
  octo-org/gears
    internal review: off: never runs
    external review: off: never runs
    fixer: on
    secret scan: on: a merge needs a clean scan of every commit
    vulnerability scan: off: no source is configured, so nothing is scanned
    merge: a person merges; Hail says when the pull request is ready
```

The two scan lines say what the [security gate](security-gate.md) asks of a merge. A scan that is off is recorded as not scanned, never as clean.

## Examples

Each file is complete, except for one choice that `hail config check` asks you to make: `workspace.accept_detection_only`, explained in the file.

| File                                                                           | Stages                                                          |
| ------------------------------------------------------------------------------ | --------------------------------------------------------------- |
| [process-full.yaml](../examples/process-full.yaml)                             | Both reviews, the fixer, and Hail merges.                       |
| [process-no-external-review.yaml](../examples/process-no-external-review.yaml) | Internal review and the fixer. Nobody outside is asked.         |
| [process-fixer-only.yaml](../examples/process-fixer-only.yaml)                 | Only the fixer. A person merges.                                |
| [process-mixed.yaml](../examples/process-mixed.yaml)                           | Three repositories in one installation, one of each kind above. |

## Every combination

Any row works with `merge.mode: manual` or `dry-run`. The fourth column says whether it also loads when Hail merges (`direct`, `auto-merge` or `queue`). "Only with `allow_unreviewed`" means that the configuration is refused, and the message names the setting, until you set `merge.allow_unreviewed: true`.

| Internal   | External   | Fixer | Loads when Hail merges       | A merge needs the pass of           | Findings go to            |
| ---------- | ---------- | ----- | ---------------------------- | ----------------------------------- | ------------------------- |
| `required` | `required` | on    | yes                          | internal review and external review | the fixer                 |
| `required` | `required` | off   | yes                          | internal review and external review | a person                  |
| `required` | `advisory` | on    | yes                          | internal review                     | the fixer                 |
| `required` | `advisory` | off   | yes                          | internal review                     | a person                  |
| `required` | `off`      | on    | yes                          | internal review                     | the fixer                 |
| `required` | `off`      | off   | yes                          | internal review                     | a person                  |
| `advisory` | `required` | on    | yes                          | external review                     | the fixer                 |
| `advisory` | `required` | off   | yes                          | external review                     | a person                  |
| `off`      | `required` | on    | yes                          | external review                     | the fixer                 |
| `off`      | `required` | off   | yes                          | external review                     | a person                  |
| `advisory` | `advisory` | on    | only with `allow_unreviewed` | no review                           | the fixer                 |
| `advisory` | `advisory` | off   | only with `allow_unreviewed` | no review                           | a person                  |
| `advisory` | `off`      | on    | only with `allow_unreviewed` | no review                           | the fixer                 |
| `advisory` | `off`      | off   | only with `allow_unreviewed` | no review                           | a person                  |
| `off`      | `advisory` | on    | only with `allow_unreviewed` | no review                           | a person                  |
| `off`      | `advisory` | off   | only with `allow_unreviewed` | no review                           | a person                  |
| `off`      | `off`      | on    | only with `allow_unreviewed` | no review                           | no review, so no findings |
| `off`      | `off`      | off   | only with `allow_unreviewed` | no review                           | no review, so no findings |

An `advisory` review is still a review: its findings never block. The fixer is offered those of the internal review once. Those of the external review it gets once for a commit where `external_review.advisory_findings` is `fix`, also when the answer comes after Hail has stopped waiting for it. Shadow mode shows this only at a commit where it has not proposed a fix before. A person is told about open threads only when the fixer has left them open.

## When no review is required

Then only your checks and the person who merges look at the work. Hail holds on to three things:

- **A person merges,** unless you set `merge.allow_unreviewed: true`. With it, Hail merges on checks alone, and `hail config check` warns, so `--strict` fails. When a person merges, it is a note instead.
- **Everything that is not a review stays.** The opt-in, holds, required checks, the [security gate](security-gate.md), [budgets](budgets.md), [limits](limits.md) and shadow mode do not depend on the reviews.
- **A person's review still counts.** A person with write access or a role in Hail who requests changes blocks the merge in every combination. See [merging.md](merging.md#when-a-person-requests-changes).

Name your required checks (`checks.required`), because nothing else catches a mistake before the person does.

## What happens in each situation

The handlers follow these rules today, as library code. A test runs every mix of the two reviews, the fixer and the merge modes `manual`, `direct` and `queue` through them, and checks that each ends at the merge step or in exactly one notice.

| Situation                              | Fixer on                                                                                                                                                                                                                | Fixer off                                               |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| A `required` review asks for changes   | The fixer runs. After its push, the first review that is on starts again.                                                                                                                                               | One notice: the findings wait for a person.             |
| An `advisory` review asks for changes  | The fixer gets the internal findings once, for the severities in `review.blocking_severities`. External ones are only recorded, unless `external_review.advisory_findings` is `fix`: then the fixer gets them once too. | The findings are posted, and the pull request moves on. |
| A required check fails                 | The fixer gets the check's name, its link and [the useful part of its log](checks.md#the-log-of-a-failed-check). With both reviews off, this is what starts a fix.                                                      | One notice: a required check failed.                    |
| Everything passes, and Hail merges     | The merge step. Without a required review: one notice, unless `merge.allow_unreviewed` is set.                                                                                                                          | The same.                                               |
| Everything passes, and a person merges | The merge step says that the pull request is ready.                                                                                                                                                                     | The same.                                               |

Rounds, budgets, holds and the opt-in limit the fixer in the same way whether or not a review runs.

## Not finished yet

- In shadow mode the merge step says what it would merge.
- The text after `bot:fix` does not reach the fixer. When nothing is open, the command gets an answer that says so. The fixer is shown the open review threads, but only the comments of configured external reviewers and of accounts that may use `bot:fix`; see [authorization.md](authorization.md#whose-review-comments-the-fixer-reads). A review by an account that may use `bot:fix` and that requests changes is work for the fixer; see [merging.md](merging.md#when-a-person-requests-changes).
