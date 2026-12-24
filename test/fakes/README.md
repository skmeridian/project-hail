# test/fakes

In-memory fakes for IO interfaces (code host, job store, clock, process spawner, and so on). Every IO boundary in `src/` is an interface, and its fake lives here so pipeline logic can be tested without a database, a network or a real agent.

A fake implements the same interface as the real adapter and stays deliberately simple; where behaviour matters (ordering, idempotency, failure modes) the fake models it and has its own tests.

| File                   | Fakes              | Notes                                                                           |
| ---------------------- | ------------------ | ------------------------------------------------------------------------------- |
| `clock.ts`             | `Clock`            | Manual time; timers fire only on `advance`.                                     |
| `logger.ts`            | `Logger`           | Records events in memory; `child` shares the same log.                          |
| `memoryJobStore.ts`    | `JobStore`         | Minimal, single-process; models dedupe, one claim per thread and fenced leases. |
| `memoryRetryBudget.ts` | `RetryBudgetStore` | One counter per `(thread, head, step)`.                                         |

Fakes for the stores, the code host and the process host are added by the modules that implement those interfaces.
