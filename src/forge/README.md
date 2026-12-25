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
| `logTail.ts`       | Keeping the end of a log within a byte limit, from a line start.                                                                                                                                                                                                                                                       |
| `etagCache.ts`     | Conditional `GET` storage. An entry is used only after the forge answered 304 for it.                                                                                                                                                                                                                                  |
| `reviewVersion.ts` | The edit version of a review (state, submission time, text digest) for ingest deduplication, shared by webhook adapters and polling ingest.                                                                                                                                                                            |
| `writeThrottle.ts` | `withWriteThrottle` sends each identity's writes one at a time with a minimum pause.                                                                                                                                                                                                                                   |
| `github/auth.ts`   | GitHub credentials: the app JWT, installation tokens (cached, refreshed before expiry, limited to one repository and to the permissions of its use) and the operator token.                                                                                                                                            |

A typical composition is `withWriteThrottle(new FetchTransport({ tokens, budget, etagCache, … }), …)`. Tests use a scripted `fetch` (`test/forge/stubFetch.ts`); nothing in the tests opens a socket.

## The write guard (shadow mode's chokepoint)

`guardWrites(host, decide, { log })` in [`writeGuard.ts`](writeGuard.ts) wraps a `CodeHost` so that every write is decided per repository at the moment it is made (with the optional `recorded` reader, a write is sent only while the mode another process recorded is `live` too):

| Mode     | What a write does                                                                                                                  |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `live`   | Passed through unchanged.                                                                                                          |
| `shadow` | Not sent. Logged as `effect.would` with the operation, the target and the arguments (redacted, each string cut to 240 characters). |
| `off`    | Refused with `WriteRefusedError` (fatal) and logged as `effect.refused`. A decider that throws is treated as `off`.                |

Reads pass through in every mode.

**Composition must wrap every `CodeHost` it builds, and hand out only the wrapped one.** This is the single place shadow mode is enforced; a handler that reaches an unwrapped host writes for real. Rules that keep it a single place:

- [`writeOps.ts`](writeOps.ts) marks every method of every service `read` or `write`. The table is checked by the compiler against the contract in `types/`, so a method added to the contract and not classified does not compile, and a method that returns `Promise<void>` cannot be marked `read`.
- The wrapped host exposes only the methods in that table. An adapter's extra method is not reachable through it.
- A shadowed write that returns an object returns a synthetic one: `isShadowed(result)` is true and its ids satisfy `isShadowId`. Never store such an id or record such a result as an effect that happened.
- A write that returns nothing cannot carry a mark. Code that records effects uses `onceWhenLive(...)` in place of `effects.once(...)`. It is the one rule for the effect ledger in shadow: **shadow makes the same state transition as live and withholds only the outward write.** In `shadow` it runs the function (the guard holds the writes back), then records the effect as confirmed with `{ shadow: true }` and nothing else. A shadow row never stands for a real write: in `live`, a key that holds a shadow row runs under `<key>:live`, once. An attempt that was made live and whose outcome is unknown is never turned into a shadow row: it is settled by the probe (a read of the forge) first, so a mode that changes in the middle of a write cannot send it twice. A store without the ledger's `get` could not tell the rows apart, so with such a store shadow records nothing.
- **A job runs in one mode.** `pinWriteMode(host, repo)` reads the mode once and returns the host pinned to it. `pinWriteModeNow` pins the stricter of that mode and the one the newest process recorded. When the real mode differs later, every write to that repository through the pinned host throws `WriteModeChangedError` (transient) and sends nothing, so a job can never hold one write back and send the next. The pipeline pins with `pinWriteModeNow` in `scopeOf`.
- **The push credential is a write, and it cannot be forged.** `identity.pushCredentials` is classified `write`: the guard releases the real one only in `live`, returns a stand-in in `shadow` and refuses in `off`. The guard records every credential it releases (the object itself, and the repository it was released for) in a registry private to `writeGuard.ts`; `isIssuedPushCredential(credentials, repo)` is true for nothing else. The push requires it, so a copy, a hand-made object, a fetch credential with `use: "push"` added and no credential at all are refused.
- **Outside `live` no write-capable git token is handed out.** The adapter can still mint one, because it holds the forge credentials; the guard never passes it on. `identity.gitCredentials` is the read-side credential and may answer null (fetch anonymously). The forges Hail supports mostly issue one kind of token, which could push; so outside `live` the guard hands the credential on only when the adapter marked it `access: "read"` (a fact about how the forge minted it), and otherwise answers null and logs `credential.withheld`. GitHub can mint a contents-read token (`fetchTokens`, the `git-fetch` use of `GitHubAppTokens`); GitLab, Gitea, Bitbucket and Azure DevOps cannot through their adapters today, so a repository in shadow on those forges is cloned anonymously, which works only if it is public.
- **A write outside a `CodeHost` method goes through `sendWhenLive(host, repo, write, send)`.** `git push` is the one such write today (`src/workspace/hostGit.ts`). The mode is decided immediately before `send`; `shadow` logs `effect.would` and does not call `send`; `off` and an unwrapped host throw `WriteRefusedError`. `assertWritable` is the early check for work that is pointless when the write will be refused, and `writeModeOf` answers `off` for an unwrapped host.
- **A reviewer's summon actions are the guarded host's methods.** `createSummonContext` in `src/reviewers` refuses a host for which `isGuarded` is false.
- **One named exception: `leaveQueueAfterStop`** (ADR 0010). It removes Hail's own merge-queue entry, and only that, in `live` and in `shadow`. It demands the ledger row of the request, refuses `off` and an unwrapped host, and logs `effect.after_stop`. A second exception needs its own decision record.
- `test/forge/outboundPaths.test.ts` lists every outbound path (each write method, the push credential, the push, the summon actions) and checks each one in `shadow` and `off`. A new path belongs in that list.
