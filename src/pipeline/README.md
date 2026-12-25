# pipeline

**Responsibility:** the job handlers that make up the loop: internal review, fixer, external review, merge gate, merge, and conflict resolution. Handlers decide what to do from stored state and fresh code-host facts, then ask adapters to do it.

**Allowed dependencies:** `src/core`, `src/forge` (the interface), `src/runners`, `src/reviewers`, `src/authz`, `src/util`.

**Rules:**

- Decision logic is pure and unit-tested; handlers are thin shells around it.
- Rules decide first. A model is called only for judgment (reviewing a diff, writing a fix, resolving a real conflict), and the call is skipped when a rule already decides.
- A stop that needs a person posts exactly one notice; which stop kinds do is stated in [`AGENTS.md`](../../AGENTS.md) invariant 7.

Status: the contracts are in `types.ts` (see [docs/architecture.md](../../docs/architecture.md)), and the decisions the handlers will make are implemented and tested as pure libraries: consent policies (`consent/`), trust by provenance and the outbound guard, notices, the result protocol (`protocol/`), verdict acceptance, check verdicts and reactions (`checks/`), the merge gate's predicates and their evaluation (`gate/`), merge preconditions, plan and executor (`merge/`), polling ingest (`poll/`), budgets, step budgets and the exhaustion policy, rule-based skipping of model calls, context budgeting and prompt rendering. Not in the tree yet: every job handler (routing, internal review, fixer, external review, merge, conflict resolution, reconcile). Nothing here runs until they exist.

## Handlers

`handlers/` holds the job handlers: thin IO shells the worker's job runner calls with a job. The kit, the notice handler, the router and the command handler are in place; the other handlers arrive one pull request at a time.

| File                   | What it provides                                                                                                                                                                                                                                                                                                   |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `handlers/deps.ts`     | `HandlerDeps`, the one bundle of interfaces a handler may touch, plus the per-repository `RepoSettings`, the review-stage policy, the loop governor and the two small stores handlers own                                                                                                                          |
| `handlers/registry.ts` | `HANDLER_FACTORIES`, exhaustive over the job kinds so a kind without a handler fails the type check; `registerHandlers(deps)`; `notImplemented`, which ends a job `ignored` / `unhandled`                                                                                                                          |
| `handlers/stages.ts`   | The stage order (internal review, external review, gate) under the per-repository stage policy, and the step job builder                                                                                                                                                                                           |
| `handlers/route.ts`    | The router: ownership, self-event drop by account id, consent re-read before every state change (fail closed), then the next step at the head the forge reports; asserts every opted-in pull request is carried by a job, a wait with an expiry or a terminal notice                                               |
| `handlers/command.ts`  | The command handler (`comment`): the comment re-read from the forge, `authorizeCommand`, the rate limit, the audit row, at most one refusal per account, and the comment's key in the effect ledger before anything is done; commands `review`, `fix`, `retry`, `extend`, `hold`, `unhold`, `on`, `off`, `approve` |
| `handlers/notice.ts`   | The notice handler (`run.notice`): exactly one notice per `(kind, reason, head)`, consent re-read before posting, everything through the outbound guard, an unknown outcome settled by reading the marker back from the bot's own comment                                                                          |
| `handlers/common.ts`   | `scopeOf`, the first thing every handler does (ownership, then configuration, before any forge call), the notice job builder and the effect kinds handlers share                                                                                                                                                   |
| `handlers/effect.ts`   | `effect()`, the one path for a forge write: ownership re-asked, once per key, fenced by the lease, held back and unrecorded in shadow mode                                                                                                                                                                         |
| `handlers/post.ts`     | `postOnce` (consent re-read, then `effect()`, an unknown outcome settled by reading the bot's own comment back) and `readConsentOrRetry`                                                                                                                                                                           |

Handlers return their follow-up jobs with the outcome, so the next step is stored in the same write as the ending. `test/pipeline/handlers/harness.ts` builds the bundle from the in-memory fakes and runs one job through the real job runner.
