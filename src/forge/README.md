# forge

**Responsibility:** the code-host provider interface: one typed client for everything Hail reads from or writes to a code host (pull requests, commits, comments, review threads, labels, checks, merges), plus webhook event normalisation into host-neutral events.

**Allowed dependencies:** `src/core` (types only), `src/util`. Providers live in subdirectories (`github/` first) and must not be imported directly by anything except the composition code in `src/cli` and `src/webhook`; everyone else uses the interface.

**Rules:**

- Every write is check-then-act and idempotent.
- No provider-specific type leaks through the interface.
- An in-memory fake of the interface lives under `test/fakes`.

Status: the contracts (`types.ts`, see [docs/architecture.md](../../docs/architecture.md)) and the shared HTTP layer below exist. Adapters live in subdirectories and state their own status: GitLab, Gitea/Forgejo, Azure DevOps and Bitbucket Cloud assemble a `CodeHost` (all experimental); GitHub has webhooks, authentication and the read operations, and no assembled `CodeHost` yet. The in-memory fake and the conformance suite are under `test/`.

## Shared HTTP layer

Every adapter talks to its forge through these, so the rules are enforced once:

| File               | What it does                                                                                                                                                                                                                                                                                                           |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `transport.ts`     | `FetchTransport`, the `HttpTransport` over an injected `fetch`. Error statuses become typed `HostError`s, rate limits become `RateLimited` with a reset time, only `GET` is retried, a write whose outcome cannot be known throws `WriteOutcomeUnknown`, and the credential is sent to the instance's own origin only. |
| `pagination.ts`    | `paginate` follows the forge's next-page links and returns the whole list or throws `truncated`. It never returns part of a list.                                                                                                                                                                                      |
| `rateBudget.ts`    | `RatePolicy` (how a forge states its budget and its limits; `headerRatePolicy` covers header-based forges) and `RateBudgetTracker`, which stops requests locally while a limit is in force.                                                                                                                            |
| `etagCache.ts`     | Conditional `GET` storage. An entry is used only after the forge answered 304 for it.                                                                                                                                                                                                                                  |
| `writeThrottle.ts` | `withWriteThrottle` sends each identity's writes one at a time with a minimum pause.                                                                                                                                                                                                                                   |
| `github/auth.ts`   | GitHub credentials: the app JWT, installation tokens (cached, refreshed before expiry, limited to one repository and to the permissions of its use) and the operator token.                                                                                                                                            |

A typical composition is `withWriteThrottle(new FetchTransport({ tokens, budget, etagCache, … }), …)`. Tests use a scripted `fetch` (`test/forge/stubFetch.ts`); nothing in the tests opens a socket.
