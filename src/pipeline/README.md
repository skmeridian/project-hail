# pipeline

**Responsibility:** the job handlers that make up the loop: internal review, fixer, external review, merge gate, merge, and conflict resolution. Handlers decide what to do from stored state and fresh code-host facts, then ask adapters to do it.

**Allowed dependencies:** `src/core`, `src/forge` (the interface), `src/runners`, `src/reviewers`, `src/util`.

**Rules:**

- Decision logic is pure and unit-tested; handlers are thin shells around it.
- Rules decide first. A model is called only for judgment (reviewing a diff, writing a fix, resolving a real conflict), and the call is skipped when a rule already decides.
- A stop that needs a person posts exactly one notice; which stop kinds do is stated in [`AGENTS.md`](../../AGENTS.md) invariant 7.

Status: the contracts are in `types.ts` (see [docs/architecture.md](../../docs/architecture.md)), and the decisions the handlers will make are implemented and tested as pure libraries: consent policies (`consent/`), trust by provenance and the outbound guard, notices, the result protocol (`protocol/`), verdict acceptance, check verdicts and reactions (`checks/`), merge preconditions, plan and executor (`merge/`), budgets, step budgets and the exhaustion policy, rule-based skipping of model calls, host-computed size limits, the no-progress detector and the loop governor `decideLoop` (`limits/`), context budgeting and prompt rendering. Not in the tree yet: every job handler (routing, internal review, fixer, external review, merge, conflict resolution, reconcile). Nothing here runs until they exist.
