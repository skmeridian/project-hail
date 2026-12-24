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

- **Start children only through `withTrackedProcess`.** It registers the process in the resource ledger before the spawn and releases the row in `finally`, after the whole tree is gone. If the ledger cannot record the process, nothing is started.
- **The child's environment is exactly `SpawnSpec.env`.** Nothing is inherited from the host.
- **Arguments stay an array.** On POSIX no shell is involved. On Windows a launcher shim that only starts a Node script is bypassed, another batch file goes through `cmd.exe` with every argument escaped, and a PowerShell script goes through `-File`. An argument that cannot be passed safely is refused as a launch error.
- **Every stop kills the tree,** and exactly one reason is recorded: wall clock, idle, silence after the final answer, or abort (which includes an explicit `kill`).
- **Detached descendants do not survive.** A process-group signal and `taskkill /T` reach only what is still attached, so the host also looks at the process table while the child runs, before a kill and after the exit, remembers every descendant it sees, and removes the ones still running. Inside a configured per-job work root (`sweepCwdUnder`) it additionally removes any process that started during the run and still has its working directory in the job's directory.
- **Process ids are reused.** A pid is acted on only together with a matching start time; the host, its ancestors, pid 0 and pid 1 are never signalled.

## Running an agent

`createAgentExecutor(deps).run(runner, request)` never throws for a failed run; the failure is in the result.

- **The result is a file.** The host tells the agent where to write its result (`HAIL_RESULT_FILE`, by default `hail-result.txt` in the run's scratch directory), removes any stale file first, and reads it after the run. What the agent printed is only a fallback.
- **`ok` needs a final answer.** It is never inferred from an exit code. A run that answered and was then killed for being silent is complete.
- **A kill never opens a breaker.** The adapter classifies only a run that ended by itself, or one silenced after its own final error signal. A run the host killed is a plain failure whatever it printed.
- **Credential starvation.** The child environment is an allowlist. Code-host credentials and the host's own settings never pass, even if an adapter's plan names them; other credential-shaped names or values pass only as the runner's own API key in `api-key` mode. Refused names are logged, values never.
- **Per-job home, temp and caches.** `HOME`, `TMP`/`TEMP`/`TMPDIR`, the XDG directories and common package-manager caches point inside the run's scratch directory, which is registered in the resource ledger by the caller and removed with the job. An adapter whose CLI keeps its signed-in session in the real home directory names `HOME` (or its own configuration variable) in its plan.
- **Loops end.** Besides the wall-clock and idle limits, the run is stopped at a turn cap, at the same tool call repeated in a row, or at the same output repeated in a row.
- **Paid work is offered back.** After a run is cut short (timeout, idle, abort, loop) or its provider's allowance ran out, `deps.preserveWork` is called once the process tree is gone, and its record is returned as `RunResult.preservedWork`.
- **Usage is always present.** Each `usage` event is a running total per field (the latest value wins); anything a runner did not report is estimated and the amount is marked `estimated`.

## Limits worth knowing

- Windows has no process groups and this module uses no native code, so there is no job object. The descendant log is the equivalent: it finds descendants through parent ids, which Windows keeps after a parent exits. A descendant that starts and detaches between two looks, while its own parent exits in the same interval, can be missed on Windows; on Linux and macOS the working-directory sweep still catches it when a per-job work root is configured.
- Reading another process's working directory uses `/proc` on Linux and `lsof` on other POSIX systems. Windows offers no equivalent without native code.

## Tests

`test/runners/process/` starts real, tiny Node child processes (`fixtures/child.mjs`) on every platform CI runs. Each file ends by asserting that every pid it ever started, grandchildren included, is gone.
