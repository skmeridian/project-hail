# 0015. A repository that another worker still serves

- Status: Accepted
- Date: 2026-12-26

## Context

Several workers of one instance share the lease of a repository, and each reads a configuration file of its own. When the files differ, a worker met jobs of a repository it did not know and ended them as ignored, although another worker of the same instance served it. By [ADR 0012](0012-ending-what-hail-started-before-a-repository-is-dropped.md) it could also take that worker's entries out of the merge queue. Only the lease of another _instance_ kept it from that.

## Decision

**A worker ends nothing of a repository that somebody else still serves,** be it another instance or another worker of its own. It leaves the jobs in the queue and the merge-queue entries where they are.

- **A share in the lease says what it is for.** A worker whose file gave the repository up keeps its share, because a job may still run under it, and marks it as `ending`. Such a share holds nobody up. Without the mark, two workers that read the same changed file would each wait for the other for ever.
- A worker without a share leaves the jobs to those that have one, also when they are only ending.
- **A lease that ended counts for one more lease length** (`routing.lease_ttl`). A worker that restarts gives its share up for a moment, and its jobs must not be thrown away then.
- After that the jobs are ended as ignored. So nothing waits for ever, also when a worker was killed.
- When this cannot be read before a job runs, the job goes back to the queue.

**A worker looks for entries to take out at every lease renewal,** and no longer only at its start. This replaces "It tries once, at the start" of ADR 0012. After the start it takes a lease only when nobody has held it for one lease length. The other conditions of ADR 0012 stay.

**A stop in one file stops one worker.** The others go on until their files say so too. The worker that stopped names the repository in its log (`repo.still-served.warn`).

## Consequences

- A worker of a version before this one marks nothing, so it counts as serving until it ends.
- When the last worker that lists a repository is away for longer than a lease length, its waiting jobs are ended by the others. Every worker of an instance should list the same repositories.
- Right after a worker that served a repository ended, a new one that does not list it leaves its jobs in the queue for one lease length.
