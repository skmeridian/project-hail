# core

**Responsibility:** the durable heart of Hail: the Postgres job queue (claim, lease, heartbeat, retry), the per-pull-request thread state machine, the resource ledger, and typed configuration loading and validation.

**Allowed dependencies:** `src/util` and third-party libraries (`pg`, `zod`, `yaml`). Core depends on nothing else in this repository: it knows nothing about code hosts, agent CLIs, reviewers, webhooks or the command line.

**Rules:**

- State transitions are pure functions (`state + event -> state + effects`); SQL and clocks sit behind interfaces.
- Anything touching claim or lease SQL has an integration test against real Postgres (`*.dbtest.ts`).

Status: the contracts for every store are in `types.ts` (see [docs/architecture.md](../../docs/architecture.md)). Implemented and tested as libraries: error classification and retry decisions (`retry.ts`, `retryBudget.ts`), the handler registry, the resource ledger with its Postgres store (`resources*.ts`, `resourceTracking.ts`), the janitor (`janitor*.ts`, `processRemover.ts`, `retention.ts`), the usage ledger and breaker stores (`usage*.ts`, `breaker*.ts`), preserved-work artifacts, self-event filtering, thread coverage checks and logging. Not in the tree yet: the verdict and agent run stores and the worker loop. Typed configuration lives in `src/config`, not here.

The core store on Postgres, so far:

| File                                      | What it provides                                                                                                                          |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `db.ts`, `dbErrors.ts`                    | The database boundary (`Db`), connection-error classification, and `withDbRetry` (replays only what is replay-safe)                       |
| `migrate.ts`                              | The migration runner: every file in `migrations/`, numeric order, one transaction per file, safe to run concurrently                      |
| `queue.ts`, `queueSql.ts`, `queueReap.ts` | `PgJobStore`: idempotent ingest, dedupe while queued, one claimed job per thread, fenced leases, reaping                                  |
| `jobRow.ts`, `storeTypes.ts`              | Row mapping and typed outcomes; additive store types not yet in the shared contracts                                                      |
| `threads.ts`                              | `PgThreadStore`: per-pull-request state; a hand-back advances the cycle exactly once per head                                             |
| `effects.ts`                              | `PgEffectLedger` and `runOnce`: an outward write happens at most once; an attempted effect is settled by its probe, never re-sent blindly |
| `waits.ts`                                | `PgWaitStore`: parked threads; every wait expires, and a resume or expiry enqueues the follow-up job in the same transaction              |
| `holds.ts`                                | `PgHoldStore`: merge holds that live in the database, not in the pull request text                                                        |
| `runtimeConfig.ts`                        | `PgRuntimeConfigStore`: operator settings with an audit trail                                                                             |
| `retryBudgetStore.ts`                     | `PgRetryBudgetStore`: counters per thread, head and step                                                                                  |

Queue rules worth knowing before changing the SQL:

- One claimed job per thread is enforced by a partial unique index. A claimer that loses a race is told by the index and looks again.
- A lease carries a token generated fresh for each claim, and every write by the holder presents it. A holder that was reaped or superseded can never write again, even if the same worker claims the job again with the same attempt number.
- All times are the database's clock.
- A write is re-sent after a connection loss only when sending it twice cannot apply it twice. `claim` carries a token so an interrupted claim is found again instead of repeated.
- `finish` enqueues follow-up jobs in the same transaction, so a job never ends leaving its thread with nothing queued.
- Only an outcome of kind `failed` ends a row in state `failed`; superseded and ignored jobs end `done` with the typed outcome saying why.
- Enqueueing onto a queued twin merges payloads per kind and never drops a field the newer payload lacks.
- "Not now" re-queues refund the attempt but are counted and bounded per job.
- Reaping reads candidates, then takes each lease with a write that repeats the staleness condition. A holder that heartbeats in between keeps its lease.
- Every enqueue carries a caller-generated id. An enqueue whose answer was lost looks the id up before it is sent again, so it is never applied twice.
- A claim spends one unit of the job's `(thread, head, step)` claim budget in the claim statement itself; any write by the holder that gives the lease up hands it back. What stays spent is the number of claims that ended without a word. A claim that finds the attempts or that budget used up ends the job as failed and enqueues its notice jobs in the same transaction, so a job that kills its worker cannot loop.
- An enqueue that merges into a queued job keeps the later of the two run times.
