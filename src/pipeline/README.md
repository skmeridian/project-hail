# pipeline

**Responsibility:** the job handlers that make up the loop: internal review, fixer, external review, merge gate, merge, and conflict resolution. Handlers decide what to do from stored state and fresh code-host facts, then ask adapters to do it.

**Allowed dependencies:** `src/core`, `src/forge` (the interface), `src/runners`, `src/reviewers`, `src/util`, and `src/authz`. For layering `src/authz` sits beside `src/core`: it depends on `src/util` and on types from `src/core` and `src/forge` only, and the pipeline asks it who may do what instead of deciding that itself (`readCommands` in `trust.ts` delegates to `authorizeCommand`).

**Rules:**

- Decision logic is pure and unit-tested; handlers are thin shells around it.
- Rules decide first. A model is called only for judgment (reviewing a diff, writing a fix, resolving a real conflict), and the call is skipped when a rule already decides.
- Every stop posts exactly one clear notice.

Status: contracts only. The interfaces are in `types.ts` (see [docs/architecture.md](../../docs/architecture.md)); nothing is implemented yet.
