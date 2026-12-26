# reviewers

**Responsibility:** external reviewer adapters: optional second-opinion reviewers that are requested through the code host and whose verdict arrives later as a posted hand-off. Also the pure rules that combine several reviewers and that bound how often one is asked.

**Allowed dependencies:** `src/core` (types only), `src/forge` (types, and the write guard in `writeGuard.ts`), `src/util`.

**Rules:**

- A verdict is read only from an explicit posted hand-off bound to a commit SHA; silence, a timeout or an unrecognised answer is never a pass.
- `verdictAt` and `isSilent` are pure: they judge the `PrActivity` snapshot they are given and never call the code host.
- Accounts are matched by the code host's stable account id and, where the definition states it, account kind (bot or person), never by login. A person never matches an account stated to be a bot.
- **A summon is a guarded write.** A `SummonContext` is built only by `createSummonContext(host, ...)` (`summonContext.ts`), which refuses a host that `guardWrites` did not produce; its `postComment` and `requestReview` are that host's own methods, so shadow mode and `off` apply to a summon as to any other write. Every reviewer's `summon` starts with `assertSummonContext`, which refuses a hand-made or copied context. Outside `live` nothing is written to the summon record.
- A summon comment carries a hidden marker (reviewer, head, attempt) and is read back before posting, so an unknown outcome is not answered by posting again. With `summon.marker: none` the comment carries nothing extra and the host's stored comment id identifies the summon instead. A marker-free summon whose post had an unknown outcome is posted again only after two read-backs, at least 30 seconds apart by the injected clock, both failed to find it (`summonReadback.ts`); until then it stops with a transient error and posts nothing, because a forge's comment list can lag behind a post it accepted.
- A status-check reviewer names its producer (`source`, required); the newest run of that producer under that name decides.
- An agent reviewer is independent of the runner that wrote the change unless configuration says `independence: allow`; a review that is not independent, or whose author of the head commit the host could not establish, is `unavailable`, never a pass.
- An approval must name the commit it covers. Binding by time is weaker and applies only when `allowTimeBoundApproval` is set and the activity carries `headPushedAt`; the pipeline does not set it, because no adapter reports it.
- No vendor product is named or preset here. Every phrase a reviewer is recognised by is configuration; illustrative definitions live in [`examples/reviewers/`](../../examples/reviewers/README.md).
- Reasons that reach a notice are written by the host. A reviewer's own text is untrusted and appears only as a finding body, which is quoted as data wherever it enters a prompt.

| File                 | What it provides                                                                                  |
| -------------------- | ------------------------------------------------------------------------------------------------- |
| `types.ts`           | The contracts: `ExternalReviewer`, `PrActivity`, `ExternalVerdict`, chain types                   |
| `shared.ts`          | Account matching, commit-prefix comparison, pattern compilation, time helpers                     |
| `commentSummoned.ts` | A reviewer described by data: asked by comment or review request, read by patterns                |
| `summonReadback.ts`  | When a marker-free summon with an unknown outcome may be posted again                             |
| `nativeReview.ts`    | Approval by listed accounts or teams through the code host's own reviews                          |
| `statusCheck.ts`     | A named check at the head commit acting as a reviewer                                             |
| `agent.ts`           | A second local agent as a reviewer: judges the result the pipeline recorded, and its independence |
| `chain.ts`           | `evaluateChain`: combines members' verdicts (`all`, `any`, `quorum`)                              |
| `summonContext.ts`   | `createSummonContext`, `assertSummonContext`: summon actions over the write-guarded host          |
| `summonBudget.ts`    | `decideSummon`: whether to ask (again), within the per-head budget                                |
| `registry.ts`        | `createReviewerRegistry`, and `chainProblems` for start-up validation                             |
| `parse.ts`           | `parseReviewerSpec`, `parseReviewerChain` (strict, snake_case input) and `buildReviewer`          |

See [docs/reviewers.md](../../docs/reviewers.md) for the behaviour in full.

Status: the files above are implemented and unit-tested. The worker builds the reviewers from the configuration (`src/cli/compose/externalReviewers.ts`) and reads them in `run.external-review`. In shadow mode it posts no request.
