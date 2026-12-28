# 0019. A read-only decision before a fix

- Status: Accepted
- Date: 2026-12-28

## Context

Before it edits, the fixer is asked whether a finding belongs in this repository. An agent that is about to edit talks itself into the easier way out a finding offers: a label, a note, a test of the present state, or a wrapper around a copy. That answer is the one it would rather give, so it is a poor place to decide the question.

## Decision

A separate read-only step answers first, for each blocking finding. It does not edit and it does not design the fix.

Only a ground the host can prove counts. The step names one to three passages; the host looks for each and ignores a yes it cannot find. A fourth passage does not count. The prompt lists the files the pull request changes.

- A passage counts only when it is in the file at the base commit and at the head. Text the pull request adds does not count, and text it removes or rewrites no longer counts. This holds for every ground: a demand for a sign-off is a rule in all but name. A passage in a file the pull request changes elsewhere still counts.
- In a file that did not exist at the base, only `elsewhere` counts, because a copy that was just added says there where it comes from. A pull request can still write a false origin into its own new file; the notice says that the pull request added the file, and the finding stays open.
- Every passage is given for one ground, proves no other, and is checked on its own. The host shows the whole lines it stands in, because a quote can leave out the word that turns it around. One proven passage is enough. The result lists only the passages that stood. When several grounds stand, the order is `rule`, then `elsewhere`, then `person`.
- `wrong` is written down and never withholds the finding.

The step is off by default (`fix.decide_first`). Turning it on requires a non-empty list of model names (`fix.decide_first_models`), so the call is bound to models the operator named. It has its own time limit (`fix.decide_first_minutes`).

The fix handler calls the step when `fix.decide_first` is on, before the fixer's ticket. When the step will ask, carry or stop, the pull request leaves the merge queue first. The prompt, the parser and the judge are what it uses. A proven ground maps onto the fixer's no-change grounds: `elsewhere` to `not-ours`, `person` to `needs-person`, `rule` to `repo-rule`.

## Consequences

- A person who comments `bot:fix` or `bot:retry` skips the step for that round, and a decision stored before the request is not used again. A later round with no such request may ask.
- A carried answer needs the same finding, the same `Spec:` hash and byte-identical files. A stored answer at the same head is asked again when that hash differs.
- The stop is silent only when a posted notice named every open blocking finding, and never when a finding could not be read. A no-change notice that names a finding no posted notice at this head has named is its own notice; the same set is posted once.
- When the step is on, a round that has blocking findings costs one more model call.
- A passage the pull request added, removed or rewrote does not count as a repository rule.
- A yes the host cannot prove is the same as a no: the fixer still runs.
- Off by default, and bound to named models, so turning it on is a choice of which model may make that call.
