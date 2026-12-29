# pipeline/poll

**Responsibility:** polling ingest. Compare a repository's pull request listing with what the previous poll saw and turn the difference into the same `NormalisedEvent`s, with the same dedupe keys, that webhooks produce. It is the forge-neutral baseline for an installation without inbound webhooks and a safety net beside them.

Issue intake has a separate `build.issue-poll` task and no PR cursor. When intake is enabled, it lists every page of open issues carrying the build label, reads row and last-look state from Postgres, and queues up to 50 looks per repository per run. An incomplete list may queue listed issues but never stops a row. The issue list is bounded at 5,000 results; a cut-off list is unread. Each configured repository has its own task, so it is polled on its forge interval, or every 15 minutes when that forge's polling is off, and one busy repository cannot consume another's look allowance. The task costs one immutable-id read and one list request per 100 matching issues, plus one database read per repository. In shadow mode the look log includes its rank when the current issue is the only ranked row; that uses the facts and row read already needed for the decision and adds no forge request. A five-minute margin covers ordinary host/database clock skew. Assuming skew stays within that margin, Hail's comment update is earlier than the look's database finish time, so the next complete poll settles the comparison instead of repeating the self-look.

**Run by:** a running worker when it is due, `hail tick`, and `hail poll --once`. Each has one task per polled forge (`ingest.poll:<forge>`), so every forge keeps its own `polling.interval`. The caller can pass `claimRepo`: a repository that another process is polling is then left out of the pass (`poll.repo.busy`). It can also pass `heldId`: a repository whose name is held for confirmation is read once, for a cursor to start from, and then left out (`poll.repo.held`) until it is confirmed. The cursor waits, so the next poll finds what happened meanwhile.

**Allowed dependencies:** `src/core` (types and the database boundary), `src/forge` (types), `src/pipeline/types`, `src/util`.

| File               | What it holds                                                                                                    |
| ------------------ | ---------------------------------------------------------------------------------------------------------------- |
| `types.ts`         | The cursor (plain JSON), the `PollCursorStore` interface, the observation types                                  |
| `events.ts`        | `pollEvent`: the one place polling forms thread keys, dedupe keys and delivery ids                               |
| `issues.ts`        | `labelledIssueEvent`: the same `run.build-look` job as an issue webhook. Not called while intake is off          |
| `diff.ts`          | `diffRepo`: the pure comparison of cursor and observation                                                        |
| `pgCursorStore.ts` | `PgPollCursorStore`: the cursors in Postgres (`migrations/141_poll_cursor.sql`), compare-and-set on the revision |
| `task.ts`          | IO shells: `observeRepo`, `pollRepo`, and `createPollTask` (tick task `ingest.poll`)                             |
| `unseen.ts`        | `createUnseenTask` (tick task `threads.unseen`): asks about open pull requests that were silent for a day        |
| `issuePoll.ts`     | `decideIssuePoll`, bounded issue listing, row/last-look SQL, and the separate `build.issue-poll` task            |

## Events and keys

| Observed change                          | Job kind                      | Dedupe key                                                          | Delivery id pin         |
| ---------------------------------------- | ----------------------------- | ------------------------------------------------------------------- | ----------------------- |
| Open pull request seen for first time    | `pr.opened`                   | `<threadKey>:pr.opened`                                             | its update time         |
| Open before, closed or merged now        | `pr.closed`                   | `<threadKey>:pr.closed`                                             | its update time         |
| Closed before, open now                  | `pr.reopened`                 | `<threadKey>:pr.reopened`                                           | its update time         |
| Head commit changed                      | `pr.synchronize`              | `<threadKey>:pr.synchronize`                                        | head and update time    |
| Title, body, base or draft changed       | `pr.edited`                   | `<threadKey>:pr.edited`                                             | its update time         |
| Label added / removed                    | `pr.labeled` / `pr.unlabeled` | `<threadKey>:pr.labeled[:<digest of the label>]` / `…:pr.unlabeled` | label and update time   |
| Comment created or edited                | `comment`                     | `<threadKey>:comment:<commentId>`                                   | the comment's edit time |
| Entry added or edited in a review thread | `review` (action `thread`)    | `<threadKey>:review:threads-<digest>`                               | digest of the threads   |
| Review submitted, edited or dismissed    | `review`                      | `<threadKey>:review:<reviewId>`                                     | the review's version    |

The delivery id is `poll:<dedupeKey>:<pin>`, prefixed with `<forgeId>:` on a non-default forge. The same change observed twice has the same delivery id and is recorded once. When a pull request changed although its update time did not, a count kept in the cursor is added to that time, so two such changes have two ids.

Webhook adapters must use the same dedupe keys for the same changes. While a job with that key is queued, a webhook and a poll that both saw the change collapse into it. If the first job has already run, a state-shaped repeat (a head change, a label) is made harmless by handlers that re-read the facts and act idempotently. A comment or a review is not enqueued a second time at all; see the next section.

## Completeness

Nothing relies on the order of a listing or on when a forge says a pull request was updated.

| What changed                                                                                                                       | Found at the latest                                                                           |
| ---------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| State, head, labels, title, body, base or draft of an open pull request                                                            | The next poll that completes. Every poll lists every open pull request, without a time bound. |
| A known open pull request the listing lacks (closed, or skipped by the paging)                                                     | The same poll, which reads it on its own.                                                     |
| A new pull request skipped because rows moved while the listing was paged                                                          | The next poll. Comments made in between are taken in too.                                     |
| A comment or review, when the update time moved                                                                                    | The next poll.                                                                                |
| A comment or review of an opted-in pull request, when the update time did not move, or a comment that appeared long after its time | The first poll after `rereadActivityMs` (1 hour) since its activity was last read completely. |

The times hold while a poll has reads left: at most `maxActivityReads` (50) activity reads, and as many for pull requests missing from the listing, per repository per poll. Changed pull requests go first, then the longest unread. What is left over waits for the next poll. The hourly read covers opted-in pull requests only, because reading every open one would cost most of a request budget for pull requests Hail does not act on. `optIns` is therefore required: there is no mode without the list. A record that cannot be read counts as opted in. For a pull request that is not opted in, a comment is found only when the update time moves; that includes a command that would opt it in, on a forge that does not move the time. A listing the adapter cannot complete fails the poll with `poll.repo.failed`; it is never taken as complete.

## Closings nobody saw

A pull request can close while Hail is not running, or its event can get lost. Its rows would then stay for good, because retention waits for the closing. `threads.unseen` takes the open pull requests of served repositories that nothing has touched for a day, the longest silent first and at most 20 per run, and reads each one. If it is closed or merged, the task queues the `pr.closed` job a webhook would have queued, and the router does the rest. One that is gone or cannot be read, or whose repository name now belongs to another repository, changes nothing and is asked about again a day later. This works with and without polling and costs one request per pull request, plus one per repository.

## A name that changes hands

A cursor is stored under the repository's name and carries the immutable id of the repository it describes. A poll reads the id first. If another repository has taken the name since, the cursor is ignored and the poll is a first pass; a cursor from before ids were stored is treated the same way. A first pass repeats nothing, because every delivery is recorded once. The rate-limit time in a cursor counts whoever has the name, so a limited forge is not asked for an id.

## Requests per poll

For a repository with N open pull requests:

| Read                                         | Requests                                                                     |
| -------------------------------------------- | ---------------------------------------------------------------------------- |
| The repository's immutable id, every poll    | 1                                                                            |
| The listing, every poll                      | N / 100 rounded up (GitHub, GitLab, Azure DevOps), N / 50 (Gitea, Bitbucket) |
| Each changed pull request                    | 3 (comments, reviews, threads), more when one of them has several pages      |
| Each opted-in pull request, once an hour     | the same 3                                                                   |
| Each label added to a known pull request     | 1 or more, where the forge can say who added it                              |
| Each open pull request that left the listing | 1                                                                            |

Azure DevOps adds at least one request per listed pull request with a long description or without labels in the listing. Bitbucket adds one per commit id it has to complete, remembered only while the process runs, so a process that polls once and ends pays one per listed pull request every time. On Gitea the threads cost one request per review with comments. These counts are read from the adapters, not measured against a live forge.

**What a new process costs.** `hail poll --once` and `hail tick` start a new process each time, with nothing cached: every page of every listing counts against the rate limit. Polled every 2 minutes, the listing of 400 open pull requests costs 120 REST requests an hour, of 1,000 it costs 300 and of 5,000 it costs 1,500; the id adds 30 per repository. The primary limit of a GitHub token is 5,000 an hour at least. The hourly re-read of 40 opted-in pull requests adds 40 REST and 80 GraphQL requests; GraphQL has a limit of its own.

**Inside one process** the listing can be conditional, on every page, when the transport has an `etagCache`. GitHub does not count a 304 against the primary REST limit. `test/pipeline/poll/requests.test.ts` counts this with the GitHub adapter, one long-lived process and a fake API: 400 open pull requests, 40 opted in, polled every 2 minutes for an hour in which nothing changes.

| Requests in the hour        | Sent | Answered 304         | Count against the limit in one process | In a new process each time |
| --------------------------- | ---- | -------------------- | -------------------------------------- | -------------------------- |
| Listing (4 pages, 30 polls) | 120  | 120                  | 0 (the first poll cost 4)              | 120                        |
| Reviews (REST)              | 40   | 0 (their first read) | 40                                     | 40                         |
| Comments, threads (GraphQL) | 80   | not possible         | 80 (GraphQL limit)                     | 80 (GraphQL limit)         |

- A page of 100 pull requests is about 2 million characters on GitHub, and `MemoryEtagCache` keeps 64 million by default.
- A listing is ordered by update time, so a changed pull request moves the rows before it and those pages are sent again.

**ETags are not kept between processes, on purpose.** Do not add a table for them without new facts:

- An ETag of GitHub depends on the credential. Measured on a public repository: the same page, byte for byte, had another ETag with a token than without one, and the ETag of one was answered 200 for the other.
- The installation token of a GitHub App is replaced about every hour, and every new process asks for its own. Users report that saved ETags then stop matching. GitHub does not document it, and it was not tested here.
- Storing the token so that it outlives the process is ruled out: no credential is kept in the database.

What is left is a saving for personal access tokens only, and the interval already bounds the cost.

Webhooks are the recommended setup, and polling is the fallback for an installation that cannot receive them. With both, polling is the safety net and its interval can be longer than these:

| Open pull requests | Suggested `polling.interval`                                       |
| ------------------ | ------------------------------------------------------------------ |
| up to 500          | `2m` (the default): at most 150 listing requests an hour on GitHub |
| 500 to 2,000       | `5m`: at most 240                                                  |
| more               | `10m`, with webhooks for speed and polling as the safety net       |

A listing longer than the adapter's page limit fails the poll: 5,000 open pull requests on GitHub and GitLab, 2,500 on Bitbucket, 2,000 on Gitea and Azure DevOps, by default.

## Rules

- Polling decides nothing: it only records deliveries and enqueues jobs, exactly like webhook ingest.
- The cursor is stored after every event of a poll was ingested, with compare-and-set. A crash in between, or two hosts polling at once, replays duplicates and loses nothing.
- A pull request whose comments and reviews could not be read produces no event and is not marked as seen; `since` does not move past it.
- The first pass over a repository announces its open pull requests (configurable) and does not replay their existing comments and reviews, except those from the last `clockSkewMs` (5 minutes) before it: they are too recent to be sure of, and are reported when the pull request next changes.
- A comment that becomes visible late is found at the next read when its time is no more than `clockSkewMs` before the newest one read, and otherwise at the next complete read (hourly). The cursor keeps a short digest of every comment it read, so none is reported twice, whatever the retention of delivery records is. A comment timed before polling began is never reported.
- Existing review threads have no reply times, so the first read of a pull request reports them once, as one event.
- A rate limit is kept in the cursor (`notBefore`) with the time it ends, at most an hour ahead. Until then no tick on any host reads that forge.
- The cursor keeps the version of every review it read, because a dismissed or edited review keeps its submission time. A review older than the first read has no recorded version; if it is dismissed by then it is reported once.
- The cursor holds no pull request text and no credential.

## Not covered

- Pushes to branches, check results and workflow runs are not synthesised. Waits on checks are swept by their own deadline tick.
- A pull request opened and closed between two polls is never seen.
- Something changed and changed back between two polls is not seen.

## Who caused an event

A comment, a review and the opening of a pull request carry the login and, when the forge reports one, the stable account id of their author (`author`, `authorId`), exactly as a webhook event does. The self-event guard in `src/core` compares stable account ids only, never logins, so the bot's own polled comments and reviews are dropped like its webhook ones. An event that names a login without an account id cannot be judged and starts no work.

An added label carries the account that applied it where the adapter has `labelAppliedBy` (GitHub, GitLab, Gitea). Its job then has a key of its own per label, so the bot's own label, which the guard drops, cannot replace a queued one that a human added. A review-thread event carries an account only when every change is an added entry and one account with a stable id wrote them all.

Nothing says who moved a head, removed a label or edited the description, and Bitbucket and Azure DevOps do not say who added a label. The account is then left out, never guessed. Polled `pr.synchronize`, `pr.unlabeled`, `pr.edited`, `pr.closed` and `pr.reopened` events therefore carry no author and the self-event guard cannot drop them. Their handlers must be safe to run after the bot's own write: they re-read the pull request and find nothing to do.

## A comment or review is taken in once

A comment seen by a webhook and by a poll has two delivery ids, and the dedupe key only collapses jobs that are still queued. Both ingest paths therefore go through `ingestOnce` (`src/core/processedEvents.ts`), which consults one durable record (`ProcessedEventStore`, table `processed_event`) keyed by forge, repository, object (`comment:<id>` or `review:<id>`) and edit version. The edit version is `payload.editVersion`: the comment's update time (its creation time when it was never edited) or the review's state, its submission time and a digest of its text (`reviewEditVersion` in `src/forge/reviewVersion.ts`, so a dismissal or an edit, which keep the time, is a new version), taken from the same forge fields on both paths and normalised to one spelling. The second arrival of the same version is counted under `duplicates` and enqueues nothing; an edit is a new version and is taken in again.

The record is written in the same transaction that enqueues the job (inserted, doing nothing on conflict; the job is enqueued only when the insert was new), so a webhook and a poll arriving together enqueue a version once, and a failure records nothing and enqueues nothing. An event without a version (an adapter that does not report one, a deletion) is ingested as before. If the record cannot be read or written the poll fails without advancing its cursor and replays. Rows are pruned by `hail gc` after 30 days (retention rule `processed_event`); a version delivered again after that is taken in again.

## A command runs once

The record above is the first line; the second does not depend on it. Every `comment` job therefore carries `commandKey` (`commandEffectKey` in `src/forge/types`), the same for both paths and for an edit of the comment. The command handler records it in the effect store before acting and does nothing when it is already there.
