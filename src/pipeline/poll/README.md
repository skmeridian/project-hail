# pipeline/poll

**Responsibility:** polling ingest. Compare a repository's pull request listing with what the previous poll saw and turn the difference into the same `NormalisedEvent`s, with the same dedupe keys, that webhooks produce. It is the forge-neutral baseline for an installation without inbound webhooks and a safety net beside them.

**Allowed dependencies:** `src/core` (types), `src/forge` (types), `src/pipeline/types`, `src/util`.

| File        | What it holds                                                                        |
| ----------- | ------------------------------------------------------------------------------------ |
| `types.ts`  | The cursor (plain JSON), the `PollCursorStore` interface, the observation types      |
| `events.ts` | `pollEvent`: the one place polling forms thread keys, dedupe keys and delivery ids   |
| `diff.ts`   | `diffRepo`: the pure comparison of cursor and observation                            |
| `task.ts`   | IO shells: `observeRepo`, `pollRepo`, and `createPollTask` (tick task `ingest.poll`) |

## Events and keys

| Observed change                       | Job kind                      | Dedupe key                                  | Delivery id pin         |
| ------------------------------------- | ----------------------------- | ------------------------------------------- | ----------------------- |
| Open pull request seen for first time | `pr.opened`                   | `<threadKey>:pr.opened`                     | its update time         |
| Open before, closed or merged now     | `pr.closed`                   | `<threadKey>:pr.closed`                     | its update time         |
| Closed before, open now               | `pr.reopened`                 | `<threadKey>:pr.reopened`                   | its update time         |
| Head commit changed                   | `pr.synchronize`              | `<threadKey>:pr.synchronize`                | the new head commit     |
| Title, body, base or draft changed    | `pr.edited`                   | `<threadKey>:pr.edited`                     | its update time         |
| Label added / removed                 | `pr.labeled` / `pr.unlabeled` | `<threadKey>:pr.labeled` / `…:pr.unlabeled` | label and update time   |
| Comment created or edited             | `comment`                     | `<threadKey>:comment:<commentId>`           | the comment's edit time |
| Review submitted                      | `review`                      | `<threadKey>:review:<reviewId>`             | state and submit time   |

The delivery id is `poll:<dedupeKey>:<pin>`, prefixed with `<forgeId>:` on a non-default forge. The same change observed twice has the same delivery id and is recorded once.

Webhook adapters must use the same dedupe keys for the same changes. While a job with that key is queued, a webhook and a poll that both saw the change collapse into it. If the first job has already run, the second is a repeat that handlers make harmless by re-reading the facts and acting idempotently.

## Rules

- Polling decides nothing: it only records deliveries and enqueues jobs, exactly like webhook ingest.
- The cursor is stored after every event of a poll was ingested, with compare-and-set. A crash in between, or two hosts polling at once, replays duplicates and loses nothing.
- A pull request whose comments and reviews could not be read produces no event and is not marked as seen; `since` does not move past it.
- The first pass over a repository announces its open pull requests (configurable) and does not replay their existing comments and reviews.
- The cursor holds no pull request text and no credential.

## Not covered

- Pushes to branches, check results and workflow runs are not synthesised. Waits on checks are swept by their own deadline tick.
- A pull request is noticed only when the forge moves its update time. An adapter whose forge does not do that for labels, comments or new commits must say so in its documentation.
- The Postgres implementation of `PollCursorStore` is not written yet; `test/fakes/pollCursorStore.ts` is the in-memory fake.
