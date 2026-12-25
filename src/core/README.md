# core

**Responsibility:** the durable heart of Hail: the Postgres job queue (claim, lease, heartbeat, retry), the per-pull-request thread state machine, and the resource ledger. Typed configuration loading and validation live in [`src/config`](../config/README.md), not here; core keeps only the few settings that change at run time (`RuntimeConfigStore`).

**Allowed dependencies:** `src/util` and third-party libraries (`pg`, `zod`, `yaml`). Core depends on nothing else in this repository: it knows nothing about code hosts, agent CLIs, reviewers, webhooks or the command line.

**Rules:**

- State transitions are pure functions (`state + event -> state + effects`); SQL and clocks sit behind interfaces.
- Anything touching claim or lease SQL has an integration test against real Postgres (`*.dbtest.ts`).

Status: the interfaces are in `types.ts` (see [docs/architecture.md](../../docs/architecture.md)). Implemented so far:

| File                             | What it does                                                                                                                                                                           |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `worker.ts`                      | Starts a worker in `loop`, `once` or `drain` mode: start-up reap, capability-based claiming, graceful shutdown.                                                                        |
| `workerLoop.ts`                  | The claim loop: caps read before every claim, a separate long lane, overload hold, drain request, claim deadline.                                                                      |
| `jobRunner.ts`                   | Runs one claimed job: heartbeat, handler dispatch, and exactly one lease-fenced write for the result. A failure and the `run.notice` job that reports it are one write.                |
| `followUps.ts`                   | Follow-up jobs returned with an outcome, stored by `finish` in the same transaction as the ending.                                                                                     |
| `retry.ts`, `retryBudget.ts`     | Pure retry decision by error class (an agent step gets one retry per head); budgets counted per `(thread, head, step)`, the head read from the snapshot, spent after the fenced write. |
| `tick.ts`                        | Runs `TickTask`s once for `hail tick`; includes the `queue.reap` task.                                                                                                                 |
| `coverage.ts`                    | Pure liveness assertion: every opted-in open pull request has a job, a wait with an expiry, or a terminal notice.                                                                      |
| `selfEvents.ts`                  | Ends events caused by the bot's own writes before any handler runs.                                                                                                                    |
| `handlers.ts`, `log.ts`          | Handler registry; JSON-lines logger that redacts every value.                                                                                                                          |
| `ownership.ts`, `ownershipPg.ts` | The repository ownership lease: one instance per repository, takeover only after expiry, and the pure `mayActOn` decision that fails closed. Not called by the worker yet.             |
| `memoryGate.ts`                  | Pure overload decision from a memory sample; an unreadable sample holds a busy worker.                                                                                                 |

The worker refuses to start on a job store that does not declare `transactionalFollowUps`. The Postgres job store is not implemented yet; the worker is tested against the in-memory fake, which passes the shared conformance suite in `test/core/jobStoreConformance.ts` that the Postgres store must pass too.

Also implemented and tested as libraries: error classification and retry decisions (`retry.ts`, `retryBudget.ts`), the handler registry, the resource ledger with its Postgres store (`resources*.ts`, `resourceTracking.ts`), the janitor (`janitor*.ts`, `processRemover.ts`, `retention.ts`), the usage ledger and breaker stores (`usage*.ts`, `breaker*.ts`), preserved-work artifacts, self-event filtering, thread coverage checks and logging. Not in the tree yet: the Postgres job, thread, effect, wait and verdict stores, their migrations, and the migration runner. Nothing composes the worker into a `hail` command. Typed configuration lives in `src/config`, not here.
