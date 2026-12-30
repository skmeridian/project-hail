# Cleanup: the resource ledger and the janitor

Project Hail creates things outside its database while it works: checkouts, temporary directories, transcripts, child processes, branches. A bot that forgets them fills the disk. Hail's rule is that nothing is created without a record, and that one component, the janitor, can always remove everything.

**Status.** The ledger, the tracked-creation helpers, the janitor (decision and executor) and database retention are implemented in `src/core` and tested. **A running worker does both by itself**, see [Running it](#running-it); `hail gc` does them on demand. A shared store (the git object cache) is removed only under the lock that workers take to use it; one that is in use is reported as `in use` and left for the next pass.

## The three rules

1. **Register before create.** A resource gets a row in the `resource` table before it exists. A crash at any later point leaves a row the janitor can act on.
2. **Release in `finally`.** The code that created a resource removes it when the job ends, on success and on failure. Releasing never throws and never hides the job's own result.
3. **The janitor can clean everything.** Whatever the owner did not release (it crashed, was killed, lost its lease) the janitor removes. A resource the janitor cannot find or cannot remove is a bug in the code that created it.

## The ledger

One row per resource, in `resource` (migration `100_resource.sql`):

| Field                        | Meaning                                                                                                                                                                                                                                                 |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `kind`                       | `workspace`, `worktree`, `tempdir`, `job-home`, `transcript`, `cache`, `git-lock`, `credential-file`, `process`, `container`, `branch`, `pending-review`                                                                                                |
| `locator`                    | Absolute path, process id, container id, or `repo:branch`, by kind                                                                                                                                                                                      |
| `generation`, `marker`       | `generation` tells a resource from a later one with the same locator (a process start time; a random value in the file `.hail-resource` inside a directory). `marker` is stamped on the thing by its creator so it can be found before it has a locator |
| `host`                       | The machine that created it. Local kinds are only removed there                                                                                                                                                                                         |
| `owner`                      | Who answers for it: a `job` or `run` (these hold a lease), or a `thread` or `host` (these do not). A job owner carries its attempt number, so a retry is a different owner                                                                              |
| `holder`                     | Who is using it right now, when that is not the owner (a job working in a checkout kept for its pull request)                                                                                                                                           |
| `depends_on`                 | Another resource this one needs (a checkout needs the object cache it borrows from, a process the checkout it runs in)                                                                                                                                  |
| `expires_at`                 | Hard ceiling. Never null: a creator that names no expiry gets a per-kind default                                                                                                                                                                        |
| `state`                      | `active`, `releasing` (removal in progress or failed and waiting for a retry), `released`                                                                                                                                                               |
| `version`                    | Incremented by every change, so a decision is only carried out on the row it was made for                                                                                                                                                               |
| `attempts`, `error`          | Failed removal attempts and the last reason, for humans                                                                                                                                                                                                 |
| `last_used_at`, `size_bytes` | For least-recently-used eviction and for reports                                                                                                                                                                                                        |

Two live rows never share a `(host, kind, locator)`; a unique index enforces it. The `resource_host` table records when each machine's janitor last ran and whether that machine currently refuses agent work for lack of disk.

## Creating things

Code never calls `mkdir` or spawns a process for a durable resource directly. It uses the helpers in `src/core/resourceTracking.ts`:

- `withTempDir(deps, { root, host, owner }, fn)`: a fresh tracked directory for the duration of `fn`.
- `withJobDirs(...)` (`src/core/jobDirs.ts`): a tracked per-job directory with `home`, `tmp` and `cache`, plus the environment (`HOME`, `USERPROFILE`, `TMPDIR`, `TMP`, `TEMP`, the XDG directories, common package-manager cache variables) that points a child process at it. A child that inherits the machine's home and temp directory writes where no ledger row names it; this is how that is prevented. Chosen cache variables can instead point at the bounded shared dependency store.
- `withResource(deps, spec, create, use)` and `registerResource(deps, spec)`: the general form, for checkouts, containers and branches.
- `registerIntent` then `attach`, on the store: for something whose locator exists only after creation. A process has no id before it is spawned, so the intent row (with a marker that is also stamped on the child) is written first and the process id and start time are attached afterwards. If the creator dies in between, the janitor finds the child by its marker.

By default a checkout lives for one job. Keeping one per pull request is an explicit choice: the row is then owned by the thread, has an expiry, and each job that uses it records itself as the holder.

`CappedFile` (`src/core/cappedFile.ts`) is a writer for logs that rotate through a fixed number of generations. The log of an agent run is cut at its cap with one marker line; only how the run ended is written after that. Neither can grow without bound.

The [log of an agent run](observability.md#the-log-of-an-agent-run) is the one resource that is kept after its owner has ended, also when the worker was killed: it is what explains the end. Its ledger row stays until `cleanup.transcripts` removes the file. The newest log of each open pull request does not go for its age, because it says why that pull request is stuck.

## What the janitor removes

An agent run whose host has gone still looks unfinished. So a real pass first ends, as `lost`, every run whose own heartbeat and whose job claim have both been silent for the job lease (`jobs.lease`). While either is alive the run is left alone: a quiet agent sends no heartbeat, and its worker's claim keeps the run. What an ended run owned is then removed by the `owner-gone` rule below, and retention applies to its row. If this step fails, nothing is condemned and the next run tries again.

The decision is one pure function, `planJanitor` in `src/core/janitor.ts`. Given the ledger rows, the live leases, a listing of the managed directories, free disk space and the policy, it returns a list of actions. The executor, `runJanitor`, gathers those facts and carries the actions out.

| Rule                                        | Removes                                                                                                                                                                                                                       |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `owner-gone`                                | A resource whose owning job or run no longer holds a lease, once it is older than a short grace period                                                                                                                        |
| `expired`                                   | A resource past its expiry                                                                                                                                                                                                    |
| `retry-release`                             | A removal that was interrupted or failed, after a delay that doubles per attempt                                                                                                                                              |
| `orphan`                                    | Anything in a managed directory that no ledger row names and that has not been written for the orphan grace period (default one hour)                                                                                         |
| `prune-age`, `prune-size`, `prune-oversize` | Transcripts and logs past their age limit, beyond their total size (oldest first), or over the per-file cap. The newest log file is never pruned                                                                              |
| `store-idle`, `store-quota`                 | Entries of the shared git object cache and the shared dependency store (the `cache` kind under the `deps` directory, with its own quota) that are idle too long or over quota, least recently used first                      |
| `disk-pressure`                             | When still over the disk budget: idle kept checkouts first, then shared store entries, least recently used first                                                                                                              |
| `host-gone`                                 | Nothing on disk: rows of a machine whose janitor has been silent for a week are marked released, because nobody can reach that disk any more. An operator can say so earlier, see [A host that is gone](#a-host-that-is-gone) |

Processes and containers are always stopped before any file is removed, whatever the dependencies between rows say; credential files are removed next, then everything else. A path is not removed at all while a process or container that could be writing to it (same owner, the owner holding the path, or linked by a dependency, on the same host) has not been confirmed stopped: if the janitor is not stopping that process in this run, or tried and failed, the path waits for a later run and the plan carries a `writer-alive` warning. A process kind therefore needs a working remover; without one its paths are never deleted.

## An agent that outlives its worker

An agent is a process of its own. When its worker is killed hard, it runs on: it spends tokens for an answer nobody reads, and it can still write into its checkout. Workers with the `workspace` capability therefore look for such processes when they start (loop mode, `cleanup.on_worker_start`) and then about once a minute, apart from the slower cleaning of the disk (`src/core/orphanProcesses.ts`). A run-once or drain worker looks after its last job.

A process is ended only when both of these are proven:

1. **It is Hail's.** Its row in the ledger was written on this host, and the live process with that id has the start time that was recorded, or carries the random marker it was started with. A process that was given the same id later has another start time and is left alone.
2. **Nobody waits for it.** Its run or job is over by the database's rules: the claim and the run were silent for `jobs.lease` (5 minutes by default), or the job was taken back. The worker that started the process must not be seen running here any more, either (see below). Or, sooner, its worker is gone: the worker id of the claim names this host and a process id that no process has, while the agent itself was found here with its recorded start time.

The second way ends the agent as soon as a worker starts again. It is not used when anything is in doubt; then the lease decides. In doubt is a worker that is process 1 of a container, a process id that another program has by now, and a process list that cannot be read. After a restart in a container the agents are usually gone with the old container anyway.

A worker that runs keeps its agent, even when its claim ran out, for example because the database did not answer for some minutes. It learns that at its next heartbeat and stops the agent itself. The ledger row names that worker by process id and start time, and the cleaning pass keeps to the same rule: it leaves the process, and the files of ended jobs wait for the next pass. The protection ends with the expiry of the row, so a worker that hangs does not keep an agent for ever.

The run is recorded as `lost` (`host-gone`), and its job is taken back when its lease is over. The log line is `process.orphan`, with the reason `worker-gone`, `owner-gone` or `expired`. `expired` is no crash: the worker still runs, but the time limit of the row has passed, for example because the worker hangs or the machine slept. The cleaning pass uses the same word for every row past its time limit. A process that would not end stays in the ledger and is tried again by the cleaning pass.

The time limits of an agent (`timeout`, `idle_timeout`) are kept by its worker. **On a host where no worker starts again, nobody ends a left-over agent.** Run `hail gc` there once the lease is over.

### A process that gets away

On Linux and macOS, two kinds of process can outlive their job without Hail finding them, once the process that started them is gone:

- one that moved to a directory outside the job's folders before anybody looked;
- one that hides itself, so that not even its own account may read its working directory or environment.

Test runners, development servers and file watchers that are merely forgotten do neither, and are found. Hail does not end a process it cannot place: it could as well be a sign-in agent of yours or belong to another job.

**Such a process still runs as the worker's account.** Hail gave it no code-host credential, but it can read every file that this account can read, and write to the folders of later jobs. There are two cures:

1. **Give the worker an account of the operating system that nobody else uses and that holds no other sign-ins.** Do this before any repository goes `live`.
2. **Run the worker's agents where one job cannot reach another:** in a container for each job, or under a separate account. Hail does not set this up yet. Until you have it, do not let Hail work on pull requests of people you do not trust.

## What the janitor never does

- **It never removes something a live lease protects**, even past its expiry, and never removes anything a protected resource depends on. A job also counts as alive while an agent run it started has not ended: the checkout belongs to the job, and the process that writes in it to the run. If leases cannot be read, every leased owner counts as alive.
- **It never removes a checkout before the last process in it is gone.** The row of each agent process depends on the row of its checkout. That the run ended, or counts as lost, is not enough: the process itself is looked up by its id and start time, and a process list that cannot be read counts as alive. When the row of the process expires, the process is ended even if its worker still runs, and the checkout follows. A process that survives that too is tried again on later passes (`gc.failed`), and its checkout stays.
- **It does not let one pull request fill the disk.** Every checkout that stays, because a process in it could not be ended or its files could not be removed, is counted in the ledger. A kept checkout that is only idle is not counted. While a pull request has three of them on a machine, no agent run starts for it there: its review or fix waits (`checkouts-left`), looks again after 30 seconds and then less often, up to every 10 minutes, and one notice says why and what to do. Work resumes by itself once the cleanup has removed one. The gate and the other short jobs go on. The wait counts against `jobs.max_deferrals`.
- **It never deletes outside a managed directory.** Removal is confined to the configured roots; a ledger row that points elsewhere is refused and reported, not followed.
- **It never mistakes a reused path or process id for its own.** A directory is removed only if its `.hail-resource` file still holds the registered generation, a file only if it is the same file, a process only if its start time matches. A process id with nothing to verify it by is never killed. When the check fails the thing is left alone and the row is closed with a note.
- **It never follows a link.** A symbolic link or junction is unlinked and its destination is left alone, so a link from a checkout into a shared store cannot wipe the store. A path that reaches outside a root through a link is refused.
- **It does not trust a directory to stay what it was.** A live process can replace a directory with a link while the walk is inside it. Every directory is opened without following a link where the platform can, compared with the directory that was examined, and after it is listed its resolved path is verified again to be unchanged and inside the root. A listing that fails the check is discarded and the whole removal stops with an `ESWAPPED` failure. On Linux entries are then addressed through the opened directory itself, so a later swap cannot redirect a delete. On Windows and macOS Node offers no such addressing: the path is re-verified before every entry, which leaves a window of one system call. That window is closed by the order above, not by the walk.
- **It never deletes another machine's path.** The path remover itself refuses a row registered on a different host, whoever calls it. An entry on this disk that another host's row names is kept as well, live or not, because workers on several hosts may share one volume and this host cannot tell. When it is older than the orphan grace period the report says so (`tracked-by-other-host`).
- **It never works through a linked root.** When one of the directories it cleans is itself a symbolic link or a junction, nothing in it is listed or deleted, and the report says `root-unreadable`. (A link above it, such as a configured root on another disk, is resolved once at start.)
- **It never sweeps a directory it was not given.** Untracked entries are only removed from a directory whose marker file `.hail-root` names this installation. A worker that takes agent jobs writes that file at start, into each of its directories that is new or empty. A directory that already holds something gets no marker: the worker uses it and logs `cleanup.root-unmanaged`, only what the ledger names is removed from it, and the report says `root-unmanaged`. To have it cleaned fully, stop the workers, empty the directory and start them again.
- **It never touches another installation's directory.** An installation is one database (`installation`, migration `180`). A worker refuses to start on a directory whose marker names another one, and the janitor neither lists nor deletes anything there, not even what its own ledger names (`root-foreign`). A restored copy of a database has the id of the original: give a copy directories of its own.
- **It never acts on stale facts.** The ledger is read before the leases. A release is skipped if the row changed since the plan was made. An untracked path is re-checked against the ledger and for new writes immediately before it is deleted.
- **It never hides a failure.** A removal that fails stays in the ledger as `releasing` with its error and attempt count, is logged as `gc.failed`, and is retried.

### A new database with old directories

An installation is its database, so a new database is a new installation. When the directories still carry the marker of the old one, a worker refuses to start: "belongs to another Hail installation". Hail cannot tell whether the old installation is gone or still works there, so it never takes the directories over by itself. If you made the database anew:

1. Stop every worker that uses these directories, on every host that shares them, and check that no agent process of theirs is still running.
2. Make sure that no other installation has the same `workspace.root` or `workspace.host_root` in its configuration. If one does, give this one directories of its own and leave the old ones alone.
3. Empty both directories, with the hidden `.hail-root` files in their subdirectories, or name two new empty ones in the configuration.
4. Start the workers. They make the directories they need and mark them as theirs.

What you delete there is checkouts, caches, transcripts and scratch files. The decisions of the old installation were in its database, and no file can bring them back. Do not edit a marker by hand: the files under it are in no ledger of the new database, so an agent that is still running there would lose its checkout.

If you have a backup of the old database, restore that instead: it has the same id, and the directories fit again.

### A lost installation id

There is no way back from migration `180`, and no migration has one ([migrations](../migrations/README.md#rules)). Whoever drops the table `installation` by hand drops the id. Running the migration again makes a new one, and then every directory reads as another installation's, although the database is the same.

The old id is still in the marker files. Because the database is the same, its ledger still knows what lies in the directories, so put the id back instead of emptying them:

1. Stop every worker.
2. Read the line `installation: <id>` in one of the `.hail-root` files, for example `<workspace.root>/jobs/.hail-root`. Check that the other markers name the same id.
3. If the table is missing, run the file `migrations/180_installation.sql` on the database by hand: `hail migrate` skips it while its name is still in `schema_migration`. Then run `UPDATE installation SET id = '<id>';`.
4. Start the workers.

Never do this with a new or a copied database: two databases with one id would each take the other's files for leftovers and delete them.

Deletion itself (`src/util/fsRemove.ts`, with the confinement checks in `src/util/fsConfine.ts`) retries `EPERM`, `EBUSY` and `ENOTEMPTY` with bounded backoff, clears read-only bits before retrying, and works on paths longer than 260 characters on Windows.

## Disk budget

Two limits: a budget for everything under the managed directories together, and a floor for free space on the file system. When either is broken the janitor evicts what is safe to evict. If that is not enough, the machine leaves every job that needs a checkout (reviews, fixes, measuring, scans) in the queue, where another machine can take it, while short jobs keep flowing. A worker reads the free space itself before it claims, at most every ten seconds, on the disks of both roots; the fuller one counts. When either cannot be read, the free space is unknown and such jobs wait as well (`disk-unreadable`). How much the directories use is measured only by a cleaning pass, so a machine that is over `workspace.max_disk` takes such jobs again after the next pass that finds it below the limit. The refusal is stored per host and logged exactly once as `disk.blocked`, and once as `disk.recovered` when it clears, however many workers notice.

## Database retention

`runRetention` (`src/core/retention.ts`) deletes finished rows older than a per-table limit, in bounded batches: deliveries, finished jobs, finished agent runs, effects, running times, conflict attempts, decisions and commits of shadow mode, usage, patches of interrupted runs, accepted commands, build bundles for finished issues, audit rows (commands, runtime settings, pauses), worker generations, what is known about closed pull requests, and released ledger rows. Rows that are not final (a queued or claimed job, a running agent run, a live resource) are never deleted, whatever their age. A table that does not exist in an installation is reported as skipped. A rule the database refuses, for example because a column does not exist, is reported as failed and does not stop the others. Both show in the report of `hail gc` and in the log event `retention.table`, with the database's error code.

**An open pull request keeps its history, whatever its age.** These rows go only when they are old and the pull request has been closed for at least as long, as far as Hail has read from the code host (`thread.closed_at`). When it is open again, that waiting time starts anew; what the limits count for a pull request does not. `hail tick` finds a closing that Hail missed, by asking about open pull requests that were silent for a day.

| Table             | Read by                                                                                                                          | For a pull request Hail has no thread of |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| `shadow_patch`    | nothing that decides. For people who compare; see [below](#commits-of-shadow-mode)                                               | stays                                    |
| `effect`          | every "did I do this already" check: notices, merges, pushes, fix claims                                                         | stays                                    |
| `work_log`        | the limit on working time. The rows become one sum, which stays                                                                  | stays                                    |
| `conflict_try`    | the limit on conflict attempts. The attempt still counts; its commits and files go                                               | stays                                    |
| `shadow_decision` | the comparison of shadow mode with what people did. Only the newest row of a pull request; one about an earlier head goes by age | stays                                    |
| `job` (finished)  | clearing a pause, which queues again what ended because of it; a notice about a failed job                                       | age decides                              |
| `usage_ledger`    | the budgets                                                                                                                      | age decides                              |
| `processed_event` | webhook and polling ingest, so that a comment is taken in once                                                                   | age decides                              |

**An act whose outcome Hail does not know is never deleted.** Such an `effect` row says `attempted`: the request may have reached the code host, and without the row Hail could do the same thing a second time. `hail gc` says how many of them are past the limit.

### Closed pull requests

`retention.closed_pull_requests` (180 days) after Hail saw a pull request closed or merged, it forgets what it knows about it, all at once: the opt-in, the state of commands, holds that were lifted, pauses of this pull request, waits, verdicts, unused extensions, the kept commits, their patches and the decisions of shadow mode, and the records of what Hail already did, even when `retention.effects` is longer. Finished jobs, agent runs, usage, patches and audit rows go by their own settings.

It is kept longer while a job for it waits, runs or ended within the last day, while an agent runs, or while a directory of it is still to be removed.

Four things stay, because a pull request can be opened again after years:

- **A hold in force.** Its row keeps who placed it and why, until somebody lifts it. It is also found when the repository was renamed meanwhile.
- **An act whose outcome Hail does not know** (`effect` in state `attempted`), so that Hail never does it a second time.
- **Which words of people Hail already acted on:** the ids of comments whose commands ran, of reviews that started the fixer and of findings in them that were settled, until when an `unhold` and an `on` answered earlier comments, that taking a hold out of the description did not lift it, that a person called a superseded change still needed, and when the base branch changed. Otherwise an old `fix` would start another paid run, and an approval for another base branch would count again. These rows name no person. `retention.effects` does not delete them either.
- **What the limits count over the life of a pull request:** the rounds of each step and the commits they ran at, the working time as a sum, the number of conflict attempts, the time of the first opt-in, and the extensions that were used, without the name of who gave them. So a pull request that is opened again after years is still the same one to the limits: it goes on with the rounds and the working time it had, and the notice about a reached limit counts them as well.

**A pull request that is opened again after that needs an opt-in like a new one.** Hail reads it from the code host:

- A label that is still on the pull request counts, as it does for one that is opened again earlier. Take it off when you do not want that.
- With consent by command, nothing happens until somebody comments. Then all comments are read again, and an `on` that nobody took back counts.

Reviews start anew: no verdict is left, and findings of earlier rounds are not recognised. An approval by command and a request for changes that was cleared by command name a person, so both are forgotten: the approval has to be given again, and the request blocks the merge until it is cleared again. `retention.effects` can delete these two earlier.

Deleting old deliveries also forgets their ids. The comments in them are still known by `processed_event`. Keep the delivery limit at least as long as your code host may redeliver a webhook.

## Commits of shadow mode

In shadow mode a fix is not pushed. The commit it would have pushed is kept in Postgres, in the table `shadow_commit`, so that a later step can look at it. **This is content of your repository in the database**, so treat database backups accordingly.

- Only a commit that passed the secret scan and the push policy is stored, and only while the repository is in shadow mode. Once the repository is live, no stored commit is read.
- A row holds a git bundle of what the code host does not have, at most 5 MiB. A larger fix is not stored, and the round ends in one notice.
- The internal review and the next fix read the stored commit, see [coexistence.md](coexistence.md#the-loop-after-a-fix-in-shadow-mode). When the commit is gone or damaged, the review ends in one notice and the fix is not repeated.
- **All commits of a pull request go when Hail sees it closed or merged.** Before that, a pull request keeps the newest three. A row also goes when a newer fix builds on another head of the pull request, and after `retention.shadow_commits` (7 days unless you set it). `hail tick` removes by age.
- A commit that a waiting or running job names is kept, whatever its age, until that job has ended or the pull request is closed.
- When a commit is read, its checksum, its id, its parent and all its objects are checked. A damaged one is not used.

**What such a commit changes is kept longer, for people**, in the table `shadow_patch`: which files, and the whole patch from the head of the pull request to the commit. In a trial people merge by hand and compare afterwards, so this row does not go with the commit.

- A pull request keeps the newest three patches. They go when the pull request has been closed for `retention.shadow_patches` (14 days unless you set it). As long as it is open they stay.
- A patch over 5 MiB is not stored and never cut. The row then names the files only, the first 500 of them. When git cannot make a patch, the fix is stored without one, and the log has one line `fix.shadow-patch-missing`.
- No step of the loop reads this table.
- **What it can cost:** at most 15 MiB for one pull request, and only when three fixes reach the limit. An ordinary fix is a few KB.

The text of a comment that shadow mode held back is kept whole as well. It stands in the row of `effect` that is written for the comment anyway, so it adds no row, and it goes when that row goes. From the second round on, a fix has one row more, with what the fixer said: a comment about a commit that nobody can see is not even held back. `bot:retry` clears the notice of a stop, and its text goes with it.

## Running it

The janitor is idempotent and safe to run late, twice, or on several machines at once.

**Workers run it by themselves.** A worker with the `workspace` capability cleans its own host:

- In loop mode when it starts (`cleanup.on_worker_start`, on by default) and every 15 minutes after that, beside its jobs.
- In run-once and drain mode after its last job, when 15 minutes have passed since the last pass on this host, and for at most a minute. What is left waits for the next pass.

**A closed pull request needs no job of its own.** Every job removes its checkout and its directories when it ends, so a normal close leaves nothing on a disk. Only a worker that was killed leaves something, and only a worker on the same host can reach it. A job in the queue goes to any host, so it could not do this; the cleaning pass runs on each host, whether or not the pull request is closed. The shared object cache stays until it expires, because it belongs to the repository and not to one pull request.

The time of the last pass stands in the database for each host name (`scheduled_task`), so several workers on one host share one pass. With `cleanup.on_worker_start: false` a starting worker cleans only when that is due. Database retention has its own schedule and does not wait for the disk.

You need `hail gc` for a host where no worker runs any more, to clean at once, and to look first (`--dry-run`).

`hail gc` does one pass over this host's directories and the database, and prints each removal with its reason and byte count. `hail gc --dry-run` performs every read, changes nothing (not even a heartbeat) and prints what would go:

```text
hail gc (dry run: nothing was changed) on worker-a
  would remove: workspace /var/lib/hail/work/jobs/j-41 (owner-gone, 412.0 MiB)
  would remove: untracked work entry /var/lib/hail/work/jobs/j-old (orphan, 3.1 MiB)
  database: would delete 120 rows from delivery
total: dry run: 2 removals planned, 415.1 MiB
disk before: accepting agent jobs; free 51.2 GiB, used by managed roots 2.4 GiB
```

- **Where it looks.** Only in the directories Hail makes itself: `jobs`, `threads` and `deps` in `workspace.root`, and `jobs`, `threads`, `runs` and `cache` in `workspace.host_root`. Anything else you keep directly in a root is never listed. Run it on the host whose disk it is about, with that host's name and configuration. On a host where neither root is configured it looks only at the database.
- **What it needs.** `HAIL_DATABASE_URL` and the configuration file. It calls no code host and reads none of its credentials.
- **Output.** The report goes to standard output, structured log lines to standard error.
- **Exit code.** 0 when everything could be read and every removal worked, or was left for later on purpose (`skipped`). Being over the disk budget with nothing left that is safe to remove is a warning (`over-budget`), not a failure. 1 when it could not start, when a removal failed (it stays in the ledger and a later pass tries again), or when a table, the leases or a directory could not be read; the report then says which (`FAILED`, `owners-unreadable`, `root-unreadable`, `root-foreign`). 2 for a wrong option.
- **What a dry run leaves out.** Only a real pass may end the run of a host that has gone, so what such a run and its job own is not in a dry run's report.
- **Stopping it.** An interrupt or a terminate signal ends the pass between two removals. The next pass goes on.

### A host that is gone

The ledger names the host that made each directory. When a machine is gone, its rows are given up after a week, measured on the database's clock. Until then Hail keeps what they name wherever it sees it, because a silent machine on a shared volume may still write there.

That is too long for **a container that comes back under another name on the same volume**: what the old container left takes up `workspace.max_disk`, and jobs that need a checkout may wait. So give such a container [a host name that stays](deployment.md#a-host-name-that-stays). When it has happened, the report says so (`silent-host`), and you can give the old name up yourself:

```bash
hail gc --host-gone <name> --dry-run   # what would be forgotten
hail gc --host-gone <name>
```

- **Say it only of a host that will never run again under that name.** Hail cannot check that. If the machine is only cut off, its agent may still be writing in a checkout that another host then deletes.
- It refuses the host it runs on, and a host that still holds a claimed job, has an agent run that has not ended, or gave a sign of life within `cleanup.orphan_grace` and half an hour more (90 minutes by default). The setting that counts is the one of the host on which you give the command, not that of the host that is gone, and the time is measured on the database's clock. The half hour is there because the last thing the database heard may be older than the last thing the host did. A worker, or `hail tick`, takes back the jobs of a dead host, and a cleaning pass ends its runs.
- It removes no file. It only marks the rows released, except those that a live job or run uses. The next cleaning pass on the volume then treats the directories as leftovers, with the usual rules: only under this installation's marker, and only after `cleanup.orphan_grace`.
- The log says who was given up and how many rows went (`gc.host-forgotten`).

## Branches of builds

Sometimes a build has pushed its branch and then gets no pull request, because the issue was changed or withdrawn. A day after such a build ended, a regular task deletes the branch, once an hour and only in `live` mode. It does so only when the branch still points at the very commit that Hail saved and no pull request, open or closed, comes from it. A branch that somebody pushed to is never touched.

## Log events

`build.branch-removed`, `build.branch-kept`, `build.branch-unread`, `gc.release`, `gc.remove-path`, `gc.forget`, `gc.failed`, `gc.warning`, `gc.leases.unreadable`, `gc.runs.lost`, `gc.runs.failed`, `gc.maintenance.failed`, `gc.lock.lost`, `gc.host-forgotten`, `gc.done`, `process.orphan`, `cleanup.root-unmanaged`, `resource.release.failed`, `disk.blocked`, `disk.recovered`, `retention.table`.

## Adding a new kind of resource

1. Add the kind to `RESOURCE_KINDS` in `src/core/resources.ts` and to the check constraint in a new migration.
2. If it is not a path, supply a remover for it (`processRemover` in `src/core/processRemover.ts` is the one for processes, over the process host's inspect, find-by-marker and tree-kill operations). A remover must be idempotent and must verify the thing is really the one that was tracked: a process remover checks the process identity, not only the process id; a branch remover never deletes a branch that an open pull request targets, and declines when it cannot tell.
3. Create it only through `registerResource` or `withResource`.

## Patches of interrupted runs

When a fixer's run ends without a push, the worker stores its work as a patch in the database (`preserved_work`) and logs `fix.work-preserved`. That includes work that a check or the push policy refused. Work in which a secret was found is not stored. In shadow mode the worker also stores how an agent settled a conflict with the base branch (`resolve.kept`), because nobody can see that merge on the code host. `hail patch list` marks such a patch with `settled conflict`. It is to read and applies to no commit. In shadow mode `hail decisions show` names the stored patches of a pull request. A patch goes when it is older than `retention.preserved_work` (30 days unless you set it), also while its pull request is open. To keep one longer, export it. **Nothing hands a stored patch to a later run.** An operator can look at one:

```bash
hail patch list                        # newest first; --thread octo-org/widgets#7 for one pull request
hail patch export <id> --dir ./review  # writes hail-patch-<id>.patch and applies nothing
```

Both read `HAIL_DATABASE_URL` and change nothing in the database. The export checks the stored digest, names the file after the id and never overwrites a file. It prints the commit the patch was made on. Apply it there and nowhere else, unless it is a settled conflict:

```bash
git switch --detach <commit>
git apply --check hail-patch-<id>.patch && git apply hail-patch-<id>.patch
```

An agent wrote the patch and nobody has reviewed it. The export runs the secret scan of a push over the lines the patch adds and names what it finds, without the value; it writes the file all the same. It reads no configuration, so your allowances and your own `forbidden_files` do not count there, and a scan that finds nothing is no proof. Read it before you apply it, and again before you run anything in that checkout.
