# core

**Responsibility:** the durable heart of Hail: the Postgres job queue (claim, lease, heartbeat, retry), the per-pull-request thread state machine, the resource ledger, and typed configuration loading and validation.

**Allowed dependencies:** `src/util` and third-party libraries (`pg`, `zod`, `yaml`). Core depends on nothing else in this repository: it knows nothing about code hosts, agent CLIs, reviewers, webhooks or the command line.

**Rules:**

- State transitions are pure functions (`state + event -> state + effects`); SQL and clocks sit behind interfaces.
- Anything touching claim or lease SQL has an integration test against real Postgres (`*.dbtest.ts`).

Status: the contracts are in `types.ts` (see [docs/architecture.md](../../docs/architecture.md)). Implemented so far:

| File                         | What it provides                                                                                                   |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `db.ts`, `dbErrors.ts`       | The database boundary (`Db`), connection-error classification, and `withDbRetry` (replays only what is replay-safe) |
| `migrate.ts`                 | The migration runner: every file in `migrations/`, numeric order, one transaction per file, safe to run concurrently |
| `queue.ts`, `queueSql.ts`    | `PgJobStore`: idempotent ingest, dedupe while queued, one claimed job per thread, fenced leases, reaping            |
| `jobRow.ts`, `storeTypes.ts` | Row mapping and typed outcomes; additive store types not yet in the shared contracts                                |

Queue rules worth knowing before changing the SQL:

- One claimed job per thread is enforced by a partial unique index. A claimer that loses a race is told by the index and looks again.
- A lease is `(job id, worker id, claim counter)`. The counter only grows, so a holder that was reaped or superseded can never write again, even if the same worker claims the job again.
- All times are the database's clock.
- A write is re-sent after a connection loss only when sending it twice cannot apply it twice. `claim` carries a token so an interrupted claim is found again instead of repeated.
- `finish` can enqueue follow-up jobs in the same transaction, so a job never ends leaving its thread with nothing queued.
