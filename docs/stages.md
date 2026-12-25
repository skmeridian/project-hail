# Stages: which parts of the process a repository runs

Project Hail (HAIL: Human AI Loop) can review a pull request, ask an outside reviewer, fix what they find, and merge. Each repository chooses which of these run. Any mix is possible.

**Hail is pre-alpha.** The settings on this page load and are checked today. No command runs the whole loop yet; [status.md](status.md) says what works. Hail acts only on pull requests that already exist.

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

Each file is complete and passes `hail config check --strict`.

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

An `advisory` review is still a review: its findings never block. The fixer is offered those of the internal review once.

## When no review is required

Then only your checks and the person who merges look at the work. Hail holds on to three things:

- **A person merges,** unless you set `merge.allow_unreviewed: true`. With it, Hail merges on checks alone, and `hail config check` warns, so `--strict` fails. When a person merges, it is a note instead.
- **Everything that is not a review stays.** The opt-in, holds, required checks, the [security gate](security-gate.md), [budgets](budgets.md), [limits](limits.md) and shadow mode do not depend on the reviews.
- **A person's review still counts.** A person who requests changes blocks the merge in every combination.

Name your required checks (`checks.required`), because nothing else catches a mistake before the person does.

## Not finished yet

- **With both reviews off, nothing hands work to the fixer.** The fix handler reads the findings of the reviews and nothing else. A failing check, a person's review and the `bot:fix` command do not reach it as work yet. A failing required check is sent back and forth between the gate and the fixer.
- **With the fixer off, the handler ends without a notice** when a review has findings, instead of handing them to a person.
- The merge gate decides, but nothing carries out its pass yet.
