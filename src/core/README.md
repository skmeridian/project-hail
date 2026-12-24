# core

**Responsibility:** the durable heart of Hail: the Postgres job queue (claim, lease, heartbeat, retry), the per-pull-request thread state machine, the resource ledger, and typed configuration loading and validation.

**Allowed dependencies:** `src/util` and third-party libraries (`pg`, `zod`, `yaml`). Core depends on nothing else in this repository: it knows nothing about code hosts, agent CLIs, reviewers, webhooks or the command line.

**Rules:**

- State transitions are pure functions (`state + event -> state + effects`); SQL and clocks sit behind interfaces.
- Anything touching claim or lease SQL has an integration test against real Postgres (`*.dbtest.ts`).

Status: the interfaces are in `types.ts` (see [docs/architecture.md](../../docs/architecture.md)). Implemented so far:

| File                         | What it does                                                                                                      |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `worker.ts`                  | Starts a worker in `loop`, `once` or `drain` mode: start-up reap, capability-based claiming, graceful shutdown.   |
| `workerLoop.ts`              | The claim loop: caps read before every claim, a separate long lane, overload hold, drain request, claim deadline. |
| `jobRunner.ts`               | Runs one claimed job: heartbeat, handler dispatch, and exactly one lease-fenced write for the result.             |
| `followUps.ts`               | Follow-up jobs returned with an outcome, recorded together with the ending (`finishWithFollowUps`).               |
| `retry.ts`, `retryBudget.ts` | Pure retry decision by error class; budgets counted per `(thread, head, step)`.                                   |
| `tick.ts`                    | Runs `TickTask`s once for `hail tick`; includes the `queue.reap` task.                                            |
| `coverage.ts`                | Pure liveness assertion: every opted-in open pull request has a job, a wait with an expiry, or a terminal notice. |
| `selfEvents.ts`              | Ends events caused by the bot's own writes before any handler runs.                                               |
| `handlers.ts`, `log.ts`      | Handler registry; JSON-lines logger that redacts every value.                                                     |
| `memoryGate.ts`              | Pure overload decision from a memory sample.                                                                      |

The Postgres stores are not implemented yet; the worker is tested against in-memory fakes.
