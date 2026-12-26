# 0009. Fair claims, decided in Postgres under one lock

- Status: Accepted
- Date: 2026-12-25

## Context

One Hail installation serves many repositories, and one of them is usually much busier than the rest. The queue handed out jobs first in, first out, so a repository that queued a few hundred jobs made every other repository wait until its backlog was gone. Pull requests in different repositories have nothing to do with each other, so that wait buys nothing.

Workers run on several hosts and may live for one job ([ADR 0005](0005-deployment-cleanup-and-token-economy.md)), so whose turn it is cannot be something a worker remembers.

## Decision

- **Repositories take turns.** A claim goes to the repository that was served longest ago. The last turn is a row (`claim_turn`), written by the claim itself.
- **Turns are counted per lane.** The lanes are heavy work (agent runs, and the security scans and measuring that clone a repository and can take minutes), background sync, and short jobs. A flood of webhook events from a repository therefore does not use up the turn of that repository's heavy work.
- **Priority works inside a repository only.** An operator can name pull requests to serve first (`queue.priority_threads` in the runtime configuration). They go ahead of their own repository's jobs on every other turn, so the rest of the repository is never starved, and they never take another repository's turn. Nothing in a pull request can set it.
- **Claims run one after another,** under a transaction-level advisory lock. Two claimers that decide at the same moment decide on the same past, and both serve the same repository; a limit counted across workers would be exceeded the same way.

## Alternatives

- _Weights or quotas per repository._ More to configure, and least-recently-served already gives each repository an equal share of what is contended.
- _Turns in worker memory._ Wrong as soon as there is a second worker or a worker that exits after one job.
- _Optimistic claims with a retry on conflict._ No single point to wait at, but every limit needs its own unique slot index, and fairness stays approximate exactly when many workers compete.
- _A stored procedure._ One round trip less under the lock, but the claim rule would live in a migration, where changing it is harder than changing code.

## Consequences

- Claims do not run in parallel. A claim takes milliseconds and the job it starts takes seconds to many minutes, so the lock is far from being the limit; the measured rate is in the pull request that introduced it. An installation that needs thousands of claims per second would need another design.
- Order across repositories is no longer first in, first out. Within one repository and lane it still is. For short jobs that is on purpose: a stop from a person arrives as an event in the same lane, so a merge that overtook events could pass a hold that is already in the queue.
- A worker of the previous version does not take the lock. During an upgrade the order is approximate; one claimed job per pull request still holds, because a unique index enforces it.
- The claim depends on an index over queued jobs by repository and kind. Without it the claim reads the whole backlog.
