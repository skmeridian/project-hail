# test/fakes

In-memory fakes for IO interfaces (code host, job store, clock, process spawner, and so on). Every IO boundary in `src/` is an interface, and its fake lives here so pipeline logic can be tested without a database, a network or a real agent.

A fake implements the same interface as the real adapter and stays deliberately simple; where behaviour matters (ordering, idempotency, failure modes) the fake models it and has its own tests.

| File                          | Fakes                                                    | Notes                                                                                         |
| ----------------------------- | -------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `clock.ts`                    | `Clock`                                                  | Manual time; timers fire only on `advance`.                                                   |
| `logger.ts`                   | `Logger`                                                 | Records events in memory; `child` shares the same log.                                        |
| `commandConsentStore.ts`      | `CommandConsentStore`                                    | Stale-until-set behaviour; `failNext` rejects one call.                                       |
| `memoryJobStore.ts`           | `JobStore`                                               | Same rules as the Postgres store; runs the same suite (`test/core/suites/jobStore.suite.ts`). |
| `memoryThreadStore.ts`        | `ThreadStore`                                            | Runs the same suite as the Postgres store.                                                    |
| `memoryEffectLedger.ts`       | `EffectLedger`                                           | Same states and lease fence as the Postgres ledger; runs the same suite.                      |
| `memoryWaitStore.ts`          | `WaitStore`                                              | Expiry and follow-up hand-over as in Postgres; runs the same suite.                           |
| `memoryRuntimeConfigStore.ts` | `RuntimeConfigStore`                                     | Keeps the audit trail in memory; runs the same suite.                                         |
| `secrets.ts`                  | `SecretProvider`, `SecretFileReader`, `SecretExecRunner` | Scripted answers; also `inventedValue` for run-time test values.                              |
| `secretFetch.ts`              | `SecretFetch`, `TokenSource`                             | A scripted HTTP boundary for the secret providers; an unexpected request fails the test.      |

`fakeCodeHost.ts` is the fake `CodeHost` (its services live in `codeHost/`). Seed it with the `add…` and `set…` methods, run the code under test against the `CodeHost` members, then assert on `calls`, `writes()` or the `peek…` methods. `fail` and `rateLimit` make any operation, every read or every write fail. It passes the shared conformance suite in [`test/forge`](../forge/README.md), so what a test learns from it holds for a real adapter.

Fakes for the stores and the process host are added by the modules that implement those interfaces.
