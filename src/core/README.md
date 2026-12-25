# core

**Responsibility:** the durable heart of Hail: the Postgres job queue (claim, lease, heartbeat, retry), the per-pull-request thread state machine, and the resource ledger. Typed configuration loading and validation live in [`src/config`](../config/README.md), not here; core keeps only the few settings that change at run time (`RuntimeConfigStore`).

**Allowed dependencies:** `src/util` and third-party libraries (`pg`, `zod`, `yaml`). Core depends on nothing else in this repository: it knows nothing about code hosts, agent CLIs, reviewers, webhooks or the command line.

**Rules:**

- State transitions are pure functions (`state + event -> state + effects`); SQL and clocks sit behind interfaces.
- Anything touching claim or lease SQL has an integration test against real Postgres (`*.dbtest.ts`).

Status: the interfaces are in `types.ts` (see [docs/architecture.md](../../docs/architecture.md)). Implemented so far:

| File                              | What it does                                                                                                                                                                                                                                                                                                                                            |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `worker.ts`                       | Starts a worker in `loop`, `once` or `drain` mode: start-up reap, capability-based claiming, graceful shutdown.                                                                                                                                                                                                                                         |
| `workerLoop.ts`                   | The claim loop: caps read before every claim, a separate long lane, a memory hold on that lane, drain request, claim deadline.                                                                                                                                                                                                                          |
| `jobRunner.ts`                    | Runs one claimed job: heartbeat, handler dispatch, and exactly one lease-fenced write for the result. A failure and the `run.notice` job that reports it are one write. A notice builder that throws yields a generic notice in that same write; a re-plan carries the freshly read head, and a re-plan builder that throws is a failure with a notice. |
| `jobEndings.ts`                   | The jobs stored with an ending: the failure notice, its generic fallback, and the re-plan built on a freshly read head. Pure.                                                                                                                                                                                                                           |
| `followUps.ts`                    | Follow-up jobs returned with an outcome, stored by `finish` in the same transaction as the ending.                                                                                                                                                                                                                                                      |
| `retry.ts`, `retryBudget.ts`      | Pure retry decision by error class (an agent step gets one retry per head); budgets counted per `(thread, head, step)`, the head read from the snapshot, spent after the fenced write.                                                                                                                                                                  |
| `tick.ts`                         | Runs `TickTask`s once for `hail tick`; includes the `queue.reap` task.                                                                                                                                                                                                                                                                                  |
| `coverage.ts`                     | Pure liveness assertion: every opted-in open pull request has a job, a wait with an expiry, or a terminal notice.                                                                                                                                                                                                                                       |
| `selfEvents.ts`                   | Ends events caused by the bot's own writes before any handler runs.                                                                                                                                                                                                                                                                                     |
| `handlers.ts`, `log.ts`           | Handler registry; JSON-lines logger that redacts every value.                                                                                                                                                                                                                                                                                           |
| `ownership*.ts`                   | The repository ownership lease: one instance per repository, takeover only after expiry, a fencing epoch that rises with every newly taken lease, `fenceOwnership` / `fencedTransaction` for Hail's own writes, and the pure `mayActOn` decision that fails closed. Not called by the worker yet.                                                       |
| `memoryGate.ts`, `memoryProbe.ts` | Holds agent claims, never short jobs, while free memory is low; pure decision, an unreadable sample holds. The probe reads the container limit (control groups version 2, file cache not counted as used), macOS `vm_stat`, or the runtime.                                                                                                             |

The worker refuses to start on a job store that does not declare `transactionalFollowUps`. The worker is tested against the in-memory fake; the fake and the Postgres job store (see the end of this page) pass the same conformance suite in `test/core/jobStoreConformance.ts`.

Also implemented and tested as libraries: error classification and retry decisions (`retry.ts`, `retryBudget.ts`), the handler registry, the resource ledger with its Postgres store (`resources*.ts`, `resourceTracking.ts`), the janitor (`janitor*.ts`, `processRemover.ts`, `retention.ts`), the usage ledger and breaker stores (`usage*.ts`, `breaker*.ts`), preserved-work artifacts, self-event filtering, ingest deduplication by object version with its Postgres store (`processedEvents.ts`, `processedEventsPg.ts`: a comment or review delivered by webhook and by polling is enqueued once), thread coverage checks and logging. The agent-run store (`agentRunsPg.ts`) records a run before its process exists; a run is found in either write mode, and ending one is not fenced, so no run is stranded as running. Nothing composes the worker into a `hail` command. Typed configuration lives in `src/config`, not here.

## Postgres job store

| File                                      | What it provides                                                                                                                                                                                                                                                                   |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `db.ts`, `dbErrors.ts`                    | The database boundary (`Db`), connection-error classification, and `withDbRetry` (replays only what is replay-safe)                                                                                                                                                                |
| `migrate.ts`                              | The migration runner: every file in `migrations/`, numeric order, one transaction per file, one lock for the whole run; records a checksum per file and refuses an edited applied file or a database ahead of the code; `schemaStatus` reads whether the schema is exactly current |
| `queue.ts`, `queueSql.ts`, `queueReap.ts` | `PgJobStore`: idempotent ingest, dedupe while queued, one claimed job per thread, fenced leases, reaping                                                                                                                                                                           |
| `jobRow.ts`, `storeTypes.ts`              | Row mapping and typed outcomes; additive store types not yet in the shared contracts                                                                                                                                                                                               |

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

## Postgres state stores

| File                  | What it provides                                                                                                                                                                                              |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ownershipFence.ts`   | `WriteFence`, the one seam every store of repository state is built with; `ownershipWriteFence` for a running instance, `unfenced(reason)` for tests and tools                                                |
| `decisionFence.ts`    | `DecisionFence`: the fence of a running worker, bound to the lease each job or tick decided under                                                                                                             |
| `threads.ts`          | `PgThreadStore`: per-pull-request state; a renamed repository keeps its thread; cycle and head move only by compare-and-set                                                                                   |
| `threadNames.ts`      | Finds a thread by its key of today or by one it had before a rename.                                                                                                                                          |
| `holds.ts`            | `PgHoldStore`: merge holds that live in the database, not in the pull request text                                                                                                                            |
| `effects.ts`          | `PgEffectLedger` and `runOnce`: an outward write happens at most once; an attempted effect is settled by its probe, never re-sent blindly                                                                     |
| `waits.ts`            | `PgWaitStore`: every wait expires; resume and expiry enqueue the follow-up job in the same transaction; stale-head waits are dropped                                                                          |
| `runtimeConfig.ts`    | `PgRuntimeConfigStore`: operator settings with an audit trail                                                                                                                                                 |
| `retryBudgetStore.ts` | `PgRetryBudgetStore`: counters per thread, head and step                                                                                                                                                      |
| `verdictsPg.ts`       | `PgVerdictLog`: the append-only verdict log; a verdict recorded in shadow mode is never returned once the repository is live                                                                                  |
| `stateRows.ts`        | What the verdict log and the stores in `src/pipeline/stores` share: rows kept apart by mode, one writer per thread at a time, the place an ownership fence plugs in, and the move to a new key after a rename |

### The ownership fence

One Hail instance acts on a repository at a time, but an instance that lost its lease may not know it yet: a stalled worker wakes up and goes on writing. So a store of repository state is built with a required `fence`, and each write runs in a transaction whose first statement is the fence. It reads the ownership row with a share lock held until the commit. A takeover therefore happens before the fence, which then refuses the write with `OwnershipLostError`, or after the commit.

- **The epoch is the one the work was decided under**, not one read again at the write. An instance that lost a repository and took it back holds a newer epoch, and its older jobs are stale.
- **The ownership row is locked first**, before any row or advisory lock of the store, so fenced writes cannot deadlock with each other.
- **There is no default.** Leaving the fence out does not compile. A test or a tool that writes without an owner says `unfenced("why")`; a test keeps that out of `src/`.
- **A job that hits the fence is handed back** without spending an attempt (retry class `paused`), so the new owner can claim it at once.
- `ensure` moves a renamed thread's rows in the other stores with it and is fenced for the new key, which names the same repository.
- A `confirm` refused after its outward write was sent leaves the effect `attempted`; the new owner settles it by probing and does not send it again blind.
- `takeExpired` sweeps thread by thread and leaves the waits of repositories another instance holds to that instance.

The job queue is shared by all instances, so its fence is decided method by method:

| Method                                                    | Protected by                              | Why                                                                                                                                                                                                                                     |
| --------------------------------------------------------- | ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ingest`                                                  | the delivery id                           | Webhook ingest is stateless: any process may record what the code host said, and it holds no lease. It decides nothing; the job checks consent and ownership when it runs. A process that only ingests passes a fence that refuses.     |
| `claim`, `heartbeat`                                      | the job lease                             | A claim is how an instance finds work. What the job then writes for a repository this instance does not hold is refused by the other stores.                                                                                            |
| `requeue*`, and `finish` or `fail` without follow-up jobs | the job lease                             | They record how this claim ended. Refusing them after a takeover would leave the job claimed until it is reaped, and hold the thread up for the new owner.                                                                              |
| `finish` and `fail` with follow-up jobs                   | the job lease **and the ownership fence** | Follow-ups are the next step this job decided on. Once stored, or merged into a job the new owner queued, they cannot be told from the new owner's own plans. When the fence refuses, neither the ending nor the follow-ups are stored. |
| `reap*`                                                   | staleness of the job lease                | Shared maintenance. The holder may be an instance that no longer exists, and only a lease that went silent is taken.                                                                                                                    |
| `enqueue`, `enqueueAt`, `supersede`, `supersedeQueued`    | **the ownership fence**                   | They act for a repository with no job lease behind them. A stale owner could start work, or end work the new owner queued.                                                                                                              |
| a claim that stops a used-up job, with its notice         | the job lease                             | The counts in the database decide, not the instance, so the result is the same whoever claims.                                                                                                                                          |

**After a refused ending the thread is planned again by running the same job again.** The worker hands the job back (`job.handed-back`): it returns to the queue with its payload and its attempt refunded, the new owner claims it, and its handler decides from facts it reads then. Nothing of the refused plan is kept. If the new owner already queued the same job, that one carries the work. Handlers are safe to repeat, because outward writes go through the effect ledger; an agent run whose result was not recorded before the takeover is paid for again. The alternative, stamping each job with the deciding epoch and refusing a mismatch at the claim, would find the same problem later and still have to plan the thread again.

**`DecisionFence` binds writes to the lease a decision was made under**, not to the leases the instance holds at the moment of the write. `run` spans one piece of work: a claimed job from its preflight to its ending and its retry spend, or one run of a tick task. The code that reads the lease calls `bind` with it, and one `check` serves every store. An instance that lost a repository and took it back is refused for what it decided before the loss.

The preserved-work store fences `save` and `take` but not `prune`, which deletes by age alone.

`test/core/storeFence.dbtest.ts` has one case for each write method. A new write method belongs in that list.
