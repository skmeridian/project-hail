# runners/process

**Responsibility:** the process boundary for agent CLIs. It starts a child, supervises it and guarantees that nothing the child started outlives the run.

**Allowed dependencies:** `src/core` (types only), `src/util`, and the contracts in `src/runners/types.ts`.

| File                 | What it does                                                                                         |
| -------------------- | ---------------------------------------------------------------------------------------------------- |
| `nodeProcessHost.ts` | The real `ProcessHost`: spawn, stdin delivery, line delivery, watchdogs, abort, stray removal        |
| `command.ts`         | Pure: how to start a command on Windows when it is a `.cmd`, `.bat` or `.ps1` shim                   |
| `tree.ts`            | Process-tree kill (process group and SIGTERM then SIGKILL; `taskkill /T /F`) and the process table   |
| `strays.ts`          | Pure: remembers descendants across looks at the process table; working-directory sweep helpers       |
| `lineSplitter.ts`    | Pure: chunks to lines, LF and CRLF, bounded memory                                                   |
| `tracked.ts`         | `withTrackedProcess`: the ledger row is written before the spawn and released after the tree is gone |

## Rules

- **Start children only through `withTrackedProcess`.** It registers the process in the resource ledger before the spawn and releases the row in `finally`, after the whole tree is gone. If the ledger cannot record the process, nothing is started.
- **The child's environment is exactly `SpawnSpec.env`.** Nothing is inherited from the host.
- **Arguments stay an array.** On POSIX no shell is involved. On Windows a launcher shim that only starts a Node script is bypassed, another batch file goes through `cmd.exe` with every argument escaped, and a PowerShell script goes through `-File`. An argument that cannot be passed safely is refused as a launch error.
- **Every stop kills the tree,** and exactly one reason is recorded: wall clock, idle, silence after the final answer, or abort (which includes an explicit `kill`).
- **Detached descendants do not survive.** A process-group signal and `taskkill /T` reach only what is still attached, so the host also looks at the process table while the child runs, before a kill and after the exit, remembers every descendant it sees, and removes the ones still running. Inside a configured per-job work root (`sweepCwdUnder`) it additionally removes any process that started during the run and still has its working directory in the job's directory.
- **Process ids are reused.** A pid is acted on only together with a matching start time; the host, its ancestors, pid 0 and pid 1 are never signalled.

## Limits worth knowing

- Windows has no process groups and this module uses no native code, so there is no job object. The descendant log is the equivalent: it finds descendants through parent ids, which Windows keeps after a parent exits. A descendant that starts and detaches between two looks, while its own parent exits in the same interval, can be missed on Windows; on Linux and macOS the working-directory sweep still catches it when a per-job work root is configured.
- Reading another process's working directory uses `/proc` on Linux and `lsof` on other POSIX systems. Windows offers no equivalent without native code.

## Tests

`test/runners/process/` starts real, tiny Node child processes (`fixtures/child.mjs`) on every platform CI runs. Each file ends by asserting that every pid it ever started, grandchildren included, is gone.
