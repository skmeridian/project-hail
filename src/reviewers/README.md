# reviewers

**Responsibility:** external reviewer adapters: optional second-opinion reviewers that are requested through the code host and whose verdict arrives later as a posted hand-off. Also the pure rules that combine several reviewers and that bound how often one is asked.

**Allowed dependencies:** `src/core` (types only), `src/forge` (types only), `src/util`.

**Rules:**

- A verdict is read only from an explicit posted hand-off bound to a commit SHA; silence, a timeout or an unrecognised answer is never a pass.
- `verdictAt` and `isSilent` are pure: they judge the `PrActivity` snapshot they are given and never call the code host.
- An approval must name the commit it covers. Binding by time is weaker and applies only when `allowTimeBoundApproval` is set.
- No vendor product is named or preset here. Every phrase a reviewer is recognised by is configuration; illustrative definitions live in [`examples/reviewers/`](../../examples/reviewers/README.md).
- Reasons that reach a notice are written by the host. A reviewer's own text is untrusted and appears only as a finding body, which is quoted as data wherever it enters a prompt.

| File                 | What it provides                                                                         |
| -------------------- | ---------------------------------------------------------------------------------------- |
| `types.ts`           | The contracts: `ExternalReviewer`, `PrActivity`, `ExternalVerdict`, chain types          |
| `shared.ts`          | Account matching, commit-prefix comparison, pattern compilation, time helpers            |
| `commentSummoned.ts` | A reviewer described by data: asked by comment or review request, read by patterns       |
| `nativeReview.ts`    | Approval by listed accounts or teams through the code host's own reviews                 |
| `statusCheck.ts`     | A named check at the head commit acting as a reviewer                                    |
| `agent.ts`           | Placeholder for a second local agent as a reviewer (interface only; nothing launches it) |
| `chain.ts`           | `evaluateChain`: combines members' verdicts (`all`, `any`, `quorum`)                     |
| `summonBudget.ts`    | `decideSummon`: whether to ask (again), within the per-head budget                       |
| `registry.ts`        | `createReviewerRegistry`, and `chainProblems` for start-up validation                    |
| `parse.ts`           | `parseReviewerSpec`, `parseReviewerChain` (strict, snake_case input) and `buildReviewer` |

See [docs/reviewers.md](../../docs/reviewers.md) for the behaviour in full.

Status: the files above are implemented and unit-tested. Nothing calls them yet: the pipeline handler for `run.external-review` and the configuration loader are not in the tree.
