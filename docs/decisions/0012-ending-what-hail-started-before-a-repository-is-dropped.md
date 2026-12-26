# 0012. Ending what Hail started before a repository is dropped

- Status: Accepted
- Date: 2026-12-25

## Context

A person stops Hail for a repository with `mode: off`, or by taking the repository out of the configuration file. A running worker follows the file at once. It then did nothing at all for the repository, not even take its own entries out of a merge queue. So the queue merged a pull request after the person had taken the repository away from Hail, which is the very moment when nothing more should merge. A warning in the log was the only sign of it.

[ADR 0010](0010-leaving-the-merge-queue-after-a-stop.md) left this case out, because Hail gives up a repository it does not serve. A worker that is running still holds the lease, though, and still has the settings and the access it started with.

## Decision

A running worker **first ends what it started, and drops the repository only then.** This replaces the sentence of ADR 0010 that a repository with `mode: off` is not covered.

- It covers a repository whose lease this worker holds and that the file now has as `off` or no longer lists. Either the worker served it when it started, or it took the lease over to end it (below). One that the file routes to another instance is that instance's work.
- **One job still runs:** the look at a merge-queue entry that Hail's records follow at that commit. It runs as in shadow mode, so taking Hail's own entry out, by the rules of ADR 0010, is the only thing it can write.
- The looks are made due as soon as the worker sees the change. It does not wait for the next regular one.
- **One notice for each pull request whose entry does not come out** within two minutes. It asks a person to take the pull request out. It needs consent like every notice, and it is posted only for an entry that was made in `live`. Hail goes on trying.
- Nothing else is done: no review, no fix, no other notice.
- When the records show no entry any more, no job of the repository runs.

**A worker that starts after the change does the same,** so a restart or a deployment does not leave an entry in the queue. When it starts, it looks for entries on record in repositories that its file has as `off` or does not list, and takes the lease of each to end them.

- It takes only a lease that this instance held last and that nobody holds now. A repository missing from the file may belong to another instance with a file of its own. That one's lease is free for a moment at each of its restarts, and must not be taken then.
- It tries once, at the start. The lease goes back as soon as nothing is on record any more.
- For a repository that is no longer listed, the settings under `defaults` hold, for example the opt-in label the notice needs.
- A worker whose file serves nothing any more still starts while it has such entries to take out.
- **Where it cannot, it says so once,** in the log with the pull request numbers. `merge.queue_left_behind.warn`: a person must take them out, because the repository cannot be read, another instance held it last, or no job follows the entry any more. `merge.queue_left_elsewhere`: another instance holds the repository now, and follows the entries.

**A file counts as a change only when it stays the same.** A half-written file can be valid and list fewer repositories. So a text that removes a repository, makes it stricter or routes it elsewhere is read again after half a second, and counts when it is still the same.

Any other write that is to end something Hail started belongs in the same look.

## Consequences

- "Off" now also holds for what Hail already asked the merge queue to do, as long as a worker of the instance that served the repository runs, or starts again.
- A notice can appear in a repository after it was switched off. It is the one case in which silence would let something merge.
- While no worker of that instance runs, nobody takes the entries out, and the queue can merge. The next one that starts does. A worker that runs once and exits looks at the entries once at each start.
- An entry can still stay in the queue when Hail lost its access to the repository, or when `routing.instance_id` changed at the same time. Only the log says so, because Hail cannot write to that repository.
- A person who writes the file slowly in place can still be misread after half a second. Replacing the file by renaming a finished one avoids that.
- A worker that served the repository when it started keeps the lease until it restarts, as before.
