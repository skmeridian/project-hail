# runners/process

**Responsibility:** the process boundary for agent CLIs. It starts a child, supervises it and guarantees that nothing the child started outlives the run.

**Allowed dependencies:** `src/core` (types only), `src/util`, and the contracts in `src/runners/types.ts`.

| File                 | What it does                                                                                            |
| -------------------- | ------------------------------------------------------------------------------------------------------- |
| `nodeProcessHost.ts` | The real `ProcessHost`: spawn, stdin delivery, line delivery, watchdogs, abort, stray removal           |
| `command.ts`         | Pure: how to start a command on Windows when it is a `.cmd`, `.bat` or `.ps1` shim                      |
| `tree.ts`            | Process-tree kill (process group and SIGTERM then SIGKILL; `taskkill /T /F`) and the process table      |
| `strays.ts`          | Pure: remembers descendants across looks at the process table; working-directory sweep helpers          |
| `lineSplitter.ts`    | Pure: chunks to lines, LF and CRLF, bounded memory                                                      |
| `windowsJob.ts`      | Windows: the launcher that runs a child inside a kill-on-close job object, without native code          |
| `processControl.ts`  | The janitor's `ProcessControl`: a process's generation, lookup by run marker, tree kill                 |
| `marker.ts`          | The run marker variable and its format                                                                  |
| `tracked.ts`         | `withTrackedProcess`: the ledger row is written before the spawn and released after the tree is gone    |
| `envPolicy.ts`       | Pure: the child environment as an allowlist, credential-starved, with per-job home, temp and cache dirs |
| `transcript.ts`      | The human-readable record of a run: timestamped, redacted, size-capped                                  |
| `loopGuard.ts`       | Pure: stops an agent that is alive but looping (turn cap, repeated tool call, repeated output)          |
| `runObserver.ts`     | Follows a run's events: transcript, activity, usage, final signal, loop guard                           |
| `cliRun.ts`          | One CLI run: plan, scratch, environment, tracked spawn, result file, and the pure ending decision       |
| `inProcessRun.ts`    | One in-process run under the same supervision                                                           |
| `executor.ts`        | `createAgentExecutor`: the `AgentExecutor` every pipeline handler calls                                 |
| `scratchFs.ts`       | The file boundary of a run, and confinement of plan paths to the scratch directory                      |

## Rules

- **Start children only through `withTrackedProcess`.** It registers the process in the resource ledger before the spawn and releases the row in `finally`, after the whole tree is gone. If the ledger cannot record the process, nothing is started. Registration has two phases (`TwoPhaseResourceTracker`): the intent is recorded with a fresh marker, the child is started with that marker in `HAIL_RUN_MARKER`, and the pid is attached with its generation (the start time the operating system reports) right after.
- **The child's environment is exactly `SpawnSpec.env`.** Nothing is inherited from the host.
- **Arguments stay an array.** On POSIX no shell is involved. On Windows a launcher shim that only starts a Node script is bypassed, another batch file goes through `cmd.exe` with every argument escaped, and a PowerShell script goes through `-File`. An argument that cannot be passed safely is refused as a launch error.
- **A command is resolved to a full path by the host, on every platform.** A bare name is looked up in the child's own `PATH`, and only in entries that are absolute: an empty or relative entry means the working directory, which is the workspace. A command that is not found is a launch error (`spawn <name> ENOENT`); the operating system is never left to search for a bare name, and `cmd.exe` and PowerShell are themselves started by full path.
- **Every stop kills the tree,** and exactly one reason is recorded: wall clock, idle, silence after the final answer, or abort (which includes an explicit `kill`). A stop may first take one look at the process table (so a detached descendant can still be found afterwards), but it never waits for that look longer than `lookBeforeKillMs` (2 seconds; zero on Windows, where the kill comes first).
- **The silence-after-final limit starts when the caller says so.** `postFinalMs` does nothing until `SpawnedProcess.markFinal()` is called; the run loop calls it when the adapter's parser emits `final`. From then on a child that stays silent for `postFinalMs` is killed with reason `post-final`, which the executor reports as a completed run.
- **Detached descendants do not survive.** A process-group signal and `taskkill /T` reach only what is still attached, so the host also looks at the process table while the child runs, before a kill and after the exit, remembers every descendant it sees, and removes the ones still running. Inside a configured per-job work root (`sweepCwdUnder`) it additionally removes any process that started during the run and still has its working directory in the job's directory.
- **Process ids are reused.** A pid is acted on only together with a matching start time; the host, its ancestors, pid 0 and pid 1 are never signalled.

## Running an agent

`createAgentExecutor(deps).run(runner, request)` never throws for a failed run; the failure is in the result.

- **The result is a file.** The host tells the agent where to write its result (`HAIL_RESULT_FILE`, by default `hail-result.txt` in the run's scratch directory), removes any stale file first, and reads it after the run. What the agent printed is only a fallback. The file must be inside the scratch directory, and an answer larger than the limit is rejected, never cut into something that might parse.
- **`ok` needs a final answer.** It is never inferred from an exit code. A run that answered and was then killed for being silent is complete.
- **A kill never opens a breaker.** The adapter classifies only a run that ended by itself, or one silenced after its own final error signal. A run the host killed is a plain failure whatever it printed.
- **Credential starvation.** The child environment is an allowlist. Code-host credentials and the host's own settings never pass, even if an adapter's plan names them; other credential-shaped names or values pass only as the runner's own API key in `api-key` mode. Refused names are logged, values never.
- **Per-job home, temp and caches.** `HOME`, `TMP`/`TEMP`/`TMPDIR`, the XDG directories and common package-manager caches point inside the run's scratch directory, which is registered in the resource ledger by the caller and removed with the job. An adapter whose CLI keeps its signed-in session in the real home directory names `HOME` (or its own configuration variable) in its plan.
- **Loops end.** Besides the wall-clock and idle limits, the run is stopped at a turn cap, at the same tool call repeated in a row, or at the same output repeated in a row.
- **Paid work is offered back.** After a run is cut short (timeout, idle, abort, loop), after the host itself failed once the child was started, or after the provider's allowance ran out, `deps.preserveWork` is called once the process tree is gone, and its record is returned as `RunResult.preservedWork`.
- **Usage is always present, and per-step usage events are summed.** Each `usage` event reports one step (one model call or turn); the run's usage is the sum of its events, field by field, and reported turns add up the same way for the turn cap. An adapter whose CLI prints running totals must emit differences, or one event at the end. The usage an in-process runner returns with its result is a run total and replaces the sum for the fields it carries. Anything not reported is estimated and the amount is marked `estimated`.
- **The run's row comes first.** The caller records the agent-run row and passes its id as `runId`. The executor starts nothing unless `runs.touch(runId)` says the row is live (an error counts as "no"), records the pid and `running` on it right after the spawn, heartbeats it on activity (at most every 15 seconds), and ends it (`exited` or `killed`, exit code, failure class).
- **The result nonce is mandatory.** A request without a well-formed `resultNonce` is refused before anything is started.
- **The result file is read as hostile input.** Only a regular file is read: a symbolic link, a junction, a pipe or a device is refused, as is a file reached through a linked directory or replaced during the read; the read is bounded in size and time. A refused result file fails the run and is logged as `agent.result-refused`; the printed text is not used instead. Files an adapter reads back from the scratch directory (`ExitInfo.readFile`) get the same regular-file check.
- **Base environment.** Every child gets the base allowlist (`BASE_ENV_NAMES`: `PATH`, locale, `SystemRoot`, `ComSpec`, `PATHEXT`, proxy and certificate variables, and so on) when the host has them, plus home, temporary and cache variables that always point at the run's own directories. `PATH` keeps only absolute directories; an inherited proxy address loses its user and password. Variables that make git or a language runtime run code of someone else's choosing (`GIT_CONFIG_COUNT`/`KEY_n`/`VALUE_n`, `GIT_SSH_COMMAND`, `NODE_OPTIONS`, `LD_PRELOAD` and the like) are refused whoever asks: inherited, set by the adapter, or added by the host itself.

## Orphans

A worker that dies mid-run leaves a ledger row and possibly a running child. `createProcessControl` gives the janitor's process remover what it needs to clean that up without ever killing a stranger:

- **Generation.** `inspect(pid)` returns the start time the operating system reports (`/proc/<pid>/stat` on Linux, `ps -o lstart=` on other POSIX systems, the process start time on Windows). `withTrackedProcess` records the same value at spawn when it is given the same reader, so the janitor kills a pid only when both values are equal. A reused pid has another generation and is left alone. When the generation cannot be read at spawn, the pid is not recorded at all and the row keeps only its marker.
- **Marker.** Every tracked child starts with `HAIL_RUN_MARKER` in its environment. `findByMarker` finds the processes that carry it: on Linux by reading process environments (every descendant that kept its environment, detached or not); on macOS through `ps -E` (not exercised by CI); on Windows, where another process's environment cannot be read without native code, through the job launcher's command line, which carries the marker in encoded form. Killing the launcher ends its job and with it every process of the run.

## What is guaranteed on each platform

**Windows.** Every child is started through a small launcher (`windowsJob.ts`) that uses only what ships with Windows: PowerShell and the .NET runtime it runs on. The launcher creates a job object with kill-on-close, puts itself in it, and then starts the command with the inherited standard handles. There is no native dependency.

- Guaranteed: every process the command starts is a member of the job from its first instruction, however deep and however detached, because job membership is inherited and this job does not allow breaking away. Windows kills all members when the launcher ends: after the command exited by itself, and after a tree kill (`taskkill /T /F` on the launcher). A worker that dies without killing its children leaves the launcher running; the orphan sweep then kills the launcher by its ledger row, and the job takes the rest.
- Guaranteed: the command sees exactly the environment it was given. Variables the launcher needs for itself (`SystemRoot`, a temporary directory) are lent from the host only when missing and removed again before the command starts. The same is done for the variables Node's process layer adds from the host on Windows when a child's environment lacks them (`USERPROFILE`, `USERNAME`, `USERDOMAIN`, `HOMEDRIVE`, `HOMEPATH`, `LOGONSERVER`, `PATH`, `SYSTEMDRIVE`, `SYSTEMROOT`, `WINDIR`, `TEMP`). With `windowsJob: "off"` those eleven names do reach the child from the host.
- Refused: on a host that restricts what PowerShell may call (a constrained language mode, or an application-control policy), no job can be created. The launcher then does NOT start the command; the run ends with a launch error and `onJobUnavailable` is called. Agent work never runs on Windows without a job object. `windowsJob: "best-effort"` runs the command anyway, with only the descendant log as a fallback, which can miss a descendant whose parent exited between two looks.
- The launcher's notice is a stderr line that ends with a random value made for that run and removed from the environment before the command starts. A child cannot produce it; a look-alike line is passed on as ordinary output.
- No sweep by working directory exists on Windows (another process's working directory cannot be read without native code); `sweepCwdUnder` has no effect there. The job object is the guarantee.
- Not guaranteed: a process that the command asks another, already running service to start (a scheduled task, a service call) was never a descendant and is not in the job.
- Cost: one PowerShell start per child. The launcher uses no cmdlet and compiles nothing, so this is a fraction of a second on an idle machine and more on a busy one. An agent run lasts minutes; do not use this host for sub-second helper commands.
- `windowsJob: "off"` turns the launcher off (for a host without PowerShell). Then only the fallback applies; do not run agents that way.

**Linux.** A tree is a process group; a kill is SIGTERM, a grace period, then SIGKILL, and the rest of the group is removed when the root exits by itself. A descendant that started its own session escapes the group; it is caught by the descendant log while its parent chain is visible, and, inside a configured per-job work root (`sweepCwdUnder`), by the working-directory sweep (`/proc`) even after the chain is gone. Without a per-job work root, a descendant that detached AND lost its parent chain between two looks can survive; configure `sweepCwdUnder` for agent work.

**macOS and other POSIX.** As Linux, with working directories read through `lsof`. This path has unit tests for its parser but is not exercised by CI.

## Tests

`test/runners/process/` starts real, tiny Node child processes (`fixtures/child.mjs`) on every platform CI runs. Each file ends by asserting that every pid it ever started, grandchildren included, is gone.
