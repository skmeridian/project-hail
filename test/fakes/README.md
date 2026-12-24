# test/fakes

In-memory fakes for IO interfaces (code host, job store, clock, process spawner, and so on). Every IO boundary in `src/` is an interface, and its fake lives here so pipeline logic can be tested without a database, a network or a real agent.

A fake implements the same interface as the real adapter and stays deliberately simple; where behaviour matters (ordering, idempotency, failure modes) the fake models it and has its own tests.

| File                 | Fakes             | Notes                                                         |
| -------------------- | ----------------- | ------------------------------------------------------------- |
| `clock.ts`           | `Clock`           | Manual time; timers fire only on `advance`.                   |
| `logger.ts`          | `Logger`          | Records events in memory; `child` shares the same log.        |
| `processHost.ts`     | `ProcessHost`     | Scripted children: the test prints their lines and ends them. |
| `resourceTracker.ts` | `ResourceTracker` | Keeps rows and a call journal; can replace a locator.         |
| `scratchFs.ts`       | `ScratchFs`       | Files in a map; records directories and removals.             |

Fakes for the stores, the code host and the process host are added by the modules that implement those interfaces.
