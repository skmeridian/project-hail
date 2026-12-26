# 0012. Ending what Hail started before a repository is dropped

- Status: Proposed
- Date: 2026-12-25

## Context

A person stops Hail for a repository with `mode: off`, or by taking the repository out of the configuration file. A running worker follows the file at once. It then did nothing at all for the repository, not even take its own entries out of a merge queue. So the queue merged a pull request after the person had taken the repository away from Hail, which is the very moment when nothing more should merge. A warning in the log was the only sign of it.

[ADR 0010](0010-leaving-the-merge-queue-after-a-stop.md) left this case out, because Hail gives up a repository it does not serve. A worker that is running still holds the lease, though, and still has the settings and the access it started with.

## Decision

A running worker **first ends what it started, and drops the repository only then.** This replaces the sentence of ADR 0010 that a repository with `mode: off` is not covered.

- It covers a repository that this worker served when it started, whose lease it still holds, and that the file now has as `off` or no longer lists. One that the file routes to another instance is that instance's work.
- **One job still runs:** the look at a merge-queue entry that Hail's records follow at that commit. It runs as in shadow mode, so taking Hail's own entry out, by the rules of ADR 0010, is the only thing it can write.
- The looks are made due as soon as the worker sees the change. It does not wait for the next regular one.
- **One notice for each pull request whose entry does not come out** within two minutes. It asks a person to take the pull request out. It needs consent like every notice, and it is posted only by a worker that started with the repository in `live`. Hail goes on trying.
- Nothing else is done: no review, no fix, no other notice.
- When the records show no entry any more, no job of the repository runs.

Any other write that is to end something Hail started belongs in the same look.

## Consequences

- "Off" now also holds for what Hail already asked the merge queue to do, as long as a worker runs that knew the repository.
- A notice can appear in a repository after it was switched off. It is the one case in which silence would let something merge.
- When no worker runs that served the repository at its start, nobody takes the entries out: after a restart, and with workers that run once and exit. The next worker only logs `merge.queue_left_behind.warn` with the pull requests. There the order stays: shadow first, then off.
- The worker keeps the repository's lease until it restarts, as before.
