# pipeline

**Responsibility:** the job handlers that make up the loop: internal review, fixer, external review, merge gate, merge, and conflict resolution. Handlers decide what to do from stored state and fresh code-host facts, then ask adapters to do it.

**Allowed dependencies:** `src/core`, `src/forge` (the interface), `src/runners`, `src/reviewers`, `src/authz`, `src/util`.

**Rules:**

- Decision logic is pure and unit-tested; handlers are thin shells around it.
- Rules decide first. A model is called only for judgment (reviewing a diff, writing a fix, resolving a real conflict), and the call is skipped when a rule already decides.
- A stop that needs a person posts exactly one notice; which stop kinds do is stated in [`AGENTS.md`](../../AGENTS.md) invariant 7.

Status: the contracts are in `types.ts` (see [docs/architecture.md](../../docs/architecture.md)), and the decisions the handlers will make are implemented and tested as pure libraries: consent policies (`consent/`), trust by provenance and the outbound guard, notices, the result protocol (`protocol/`), verdict acceptance, check verdicts and reactions (`checks/`), the merge gate's predicates and their evaluation (`gate/`), merge preconditions, plan and executor (`merge/`), polling ingest (`poll/`), budgets, step budgets and the exhaustion policy, rule-based skipping of model calls, host-computed size limits (`limits/`), context budgeting and prompt rendering. In the tree as handlers: the notice handler, internal review, external review and the gate half of `run.merge` (see Handlers below). Not in the tree yet: routing, fixer, the merge executor, conflict resolution, reconcile. Nothing here runs until composition code builds the handlers' dependencies.

## Handlers

`handlers/` holds the job handlers: thin IO shells the worker's job runner calls with a job. The kit and the notice handler are in place; the other handlers arrive one pull request at a time. In the tree: internal review (`run.internal-review`), registered and tested against in-memory fakes only. No composition code builds its agent-step ports yet.

| File                         | What it provides                                                                                                                                                                                                                                                                |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `handlers/deps.ts`           | `HandlerDeps`, the one bundle of interfaces a handler may touch, plus the per-repository `RepoSettings`, the review-stage policy, the loop governor and the two small stores handlers own                                                                                       |
| `handlers/registry.ts`       | `HANDLER_FACTORIES`, exhaustive over the job kinds so a kind without a handler fails the type check; `registerHandlers(deps)`; `notImplemented`, which ends a job `ignored` / `unhandled`                                                                                       |
| `handlers/stages.ts`         | The stage order (internal review, external review, gate) under the per-repository stage policy, and the step job builder                                                                                                                                                        |
| `handlers/notice.ts`         | The notice handler (`run.notice`): exactly one notice per `(kind, reason, head)`, consent re-read before posting, everything through the outbound guard, an unknown outcome settled by reading the marker back from the bot's own comment                                       |
| `handlers/common.ts`         | `scopeOf`, the first thing every handler does (ownership, then configuration, before any forge call), the notice job builder and the effect kinds handlers share                                                                                                                |
| `handlers/effect.ts`         | `effect()`, the one path for a forge write: ownership re-asked, once per key, fenced by the lease; in shadow mode the write is held back and the effect is recorded flagged `shadow`, so state moves as it does live (`markDone`, `isDone` for state that is not a forge write) |
| `handlers/post.ts`           | `postOnce` (consent re-read, then `effect()`, an unknown outcome settled by reading the bot's own comment back) and `readConsentOrRetry`                                                                                                                                        |
| `handlers/ports.ts`          | `AgentStepPorts`, the agent-step member of the bundle: runners, budgets, the verdict log, step counters, checkouts, and the per-repository agent settings                                                                                                                       |
| `handlers/fixPorts.ts`       | What the fix step needs from a checkout the host commits in and pushes from, and the closed set of push outcomes                                                                                                                                                                |
| `handlers/shared.ts`         | `enterStep` (ownership, consent, write mode, agent settings, before any model call), one notice job per stop, stage routing, the loop-governor call                                                                                                                             |
| `handlers/agentTurn.ts`      | One accounted agent run: assignment, run row, budget reserve and settle, failover on provider exhaustion                                                                                                                                                                        |
| `handlers/reviewPrompt.ts`   | The reviewer's pre-computed context, the stored form of findings, the repair turn                                                                                                                                                                                               |
| `handlers/reviewPost.ts`     | The review comment, its one post through `postOnce`, and the routing after a verdict                                                                                                                                                                                            |
| `handlers/review.ts`         | `createReviewHandler`: the `run.internal-review` handler                                                                                                                                                                                                                        |
| `handlers/stageKit.ts`       | `StageDeps` (the verdict log and the reviewer set-up on top of the bundle), `openStage`, `consentStop`, `headSince` (when a head was first seen) and the notice job of a built notice                                                                                           |
| `handlers/externalChain.ts`  | Reads the reviewers' activity fresh, keeps summons in the effect ledger (receipts, the marker-free summon record; flagged in shadow mode, so the reviewer is asked for real once live), settles an unknown summon by reading back, and evaluates the chain for one head         |
| `handlers/externalReview.ts` | The `run.external-review` handler: skips when the stage is off, summons, records verdicts bound to the head, and routes to the fixer, the gate, a wait with an expiry, or one notice                                                                                            |
| `handlers/stageRegistry.ts`  | `stageFactories(deps)`, the stage handlers for `registerHandlers`                                                                                                                                                                                                               |
| `handlers/gateFacts.ts`      | `readGateFacts`: every fact of a gate decision read fresh from the code host and the stores; `GateDeps`, the seams composition fills (the composed gate, checks, scans, budget, body trust)                                                                                     |
| `handlers/gate.ts`           | The gate handler of `run.merge`: evaluates the one predicate list and acts on every stop kind: enqueue the merge, route to a stage, wait or park with an expiry that never moves, retry, or one notice                                                                          |

Handlers return their follow-up jobs with the outcome, so the next step is stored in the same write as the ending. `test/pipeline/handlers/harness.ts` builds the bundle from the in-memory fakes and runs one job through the real job runner.

Rules the agent steps keep:

- A stop returns the outcome `done` with a reason code and one `run.notice` follow-up. It is not `failed`: the worker adds its own generic notice to a failed job and drops the follow-ups.
- A verdict comes only from one valid result block carrying the run's nonce, and binds to the head the run started on.
- The handlers hold no loop limit of their own: the loop governor is asked before every review and fix round. A size finding is never handed to the fixer.
- An `advisory` internal review is posted and logged and the thread moves on as if it had passed; whether its findings go to the fixer is `advisoryFindings`. A stage that is `off` calls no model.
