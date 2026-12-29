# test/fakes

In-memory fakes for IO interfaces (code host, job store, clock, process spawner, and so on). Every IO boundary in `src/` is an interface, and its fake lives here so pipeline logic can be tested without a database, a network or a real agent.

A fake implements the same interface as the real adapter and stays deliberately simple; where behaviour matters (ordering, idempotency, failure modes) the fake models it and has its own tests.

| File                     | Fakes                                                                       | Notes                                                                                               |
| ------------------------ | --------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `clock.ts`               | `Clock`                                                                     | Manual time; timers fire only on `advance`.                                                         |
| `logger.ts`              | `Logger`                                                                    | Records events in memory; `child` shares the same log.                                              |
| `pollCursorStore.ts`     | `PollCursorStore`                                                           | Real compare-and-set on the revision; cursors round-trip through JSON.                              |
| `agentReviewLauncher.ts` | `AgentReviewLauncher`                                                       | Records launches; one per `(reviewerId, head, attempt)`.                                            |
| `commandConsentStore.ts` | `CommandConsentStore`                                                       | Stale-until-set behaviour; `failNext` rejects one call.                                             |
| `secrets.ts`             | `SecretProvider`, `SecretFileReader`, `SecretExecRunner`                    | Scripted answers; also `inventedValue` for run-time test values.                                    |
| `secretFetch.ts`         | `SecretFetch`, `TokenSource`                                                | A scripted HTTP boundary for the secret providers; an unexpected request fails the test.            |
| `memoryJobStore.ts`      | `JobStore`                                                                  | Single-process; passes the shared job store conformance suite (`test/core/jobStoreConformance.ts`). |
| `buildCheckouts.ts`      | `BuildCheckoutPort`                                                         | Records issue-build checkout requests and returns a configured answer.                              |
| `repoOwnershipStore.ts`  | `RepoOwnershipStore`                                                        | Manual clock; passes the shared contract suite (`test/core/repoOwnership.contract.ts`).             |
| `memoryRetryBudget.ts`   | `RetryBudgetStore`                                                          | One counter per `(thread, head, step)`.                                                             |
| `handlerStores.ts`       | `EffectLedger`, `WaitStore`, `ThreadStore`, `OptInStore`, `LimitGrantStore` | What pipeline handlers write to; effects keep `attempted` on a throw and settle by probe.           |
| `limitGrantLog.ts`       | `LimitGrantLog`                                                             | Extensions of loop limits and what each was spent on; `use` is a compare-and-set.                   |
| `memoryVerdictLog.ts`    | `VerdictLog`                                                                | Append-only with `seq`; `failReads` makes reads throw.                                              |
| `memoryConflictTries.ts` | `ConflictTries`                                                             | One entry per attempt; an answer is good for one, and only the exact merge settles.                 |

`fakeCodeHost.ts` is the fake `CodeHost` (its services live in `codeHost/`). Seed it with the `add…` and `set…` methods, run the code under test against the `CodeHost` members, then assert on `calls`, `writes()` or the `peek…` methods. `fail` and `rateLimit` make any operation, every read or every write fail. It passes the shared conformance suite in [`test/forge`](../forge/README.md), so what a test learns from it holds for a real adapter.

Fakes for the stores and the process host are added by the modules that implement those interfaces.

The Postgres state stores have fakes that run the same suites (`test/core/suites/`): `memoryThreadStore.ts` (`ThreadStore`), `memoryEffectLedger.ts` (`EffectLedger`), `memoryWaitStore.ts` (`WaitStore`) and `memoryRuntimeConfigStore.ts` (`RuntimeConfigStore`).
