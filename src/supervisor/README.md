# supervisor

**Responsibility:** hot reload for long-lived hosts (a VM or a bare machine). A small supervisor process owns the worker process. On a new build it starts a new worker _generation_, checks that it is healthy, and only then tells the old generation to stop claiming jobs. The old generation finishes its in-flight jobs and exits by itself; running agents are never killed by a reload. There is no in-process module swapping.

This is opt-in and only for hosts where a process stays up. Serverless and container-job deployments upgrade by starting new workers and need none of it.

**Allowed dependencies:** `src/core` (types only), `src/runners` (types only: the `ProcessHost` contract), `src/util`, and third-party libraries (`zod`). Nothing in `core` depends on this module.

| File                      | What it provides                                                                           |
| ------------------------- | ------------------------------------------------------------------------------------------ |
| `generation.ts`           | The pure generation state machine and the state-to-claim-directive mapping                 |
| `health.ts`               | The health report a new generation gives while probed, and the helper that builds it       |
| `store.ts`                | Contracts: `GenerationStore`, `GenerationCheckIn`, `ReloadRequestStore`                    |
| `claimGate.ts`            | The drain protocol as the worker loop sees it: `ClaimGate.directive()`                     |
| `liveness.ts`             | Health after the probe: the heartbeat and drain-deadline rules, and the worker's heartbeat |
| `pgGenerationStore.ts`    | Postgres `GenerationStore` over `worker_generation`                                        |
| `pgReloadRequestStore.ts` | Postgres `ReloadRequestStore` over `worker_reload_request`                                 |
| `sql.ts`                  | The minimal SQL executor interface the stores need (a `pg.Pool` satisfies it)              |
| `supervisor.ts`           | The supervisor shell: start, reload, crash restart, stop; over the `ProcessHost` contract  |
| `managed.ts`              | Applying state-machine events through the store; adopting generations after a restart      |
| `launch.ts`               | Supervisor dependencies and options, the worker launcher, the operator notifier            |
| `probe.ts`                | The `HealthProbe` contract and the standard probe that waits for the worker's report       |
| `triggers.ts`             | Reload triggers: signal, watched version file, request row                                 |
| `wait.ts`                 | A cancellable wait on the injected clock; the restart delay                                |

**Rules:**

- A generation becomes `live` only through a health report in which every check passed. Silence, a timeout or a clean exit code is never a pass.
- A state change is a compare-and-set on the stored state, and a move the state machine does not allow cannot be written.
- A worker that cannot read its generation's state claims nothing on that poll (`hold`); it does not abandon in-flight work. Once told to drain it never claims again.
- A reload never kills a generation that is live or draining. The supervisor kills only a candidate that failed its probe, and, on its own shutdown, workers it started once a configured stop timeout has passed. It never kills by a process id read from a row.
- All supervisor state is in Postgres (`worker_generation`, `worker_reload_request`). The supervisor process holds only what it can rebuild from those rows and from the processes it can see.

## The drain protocol (for the worker loop)

Before each claim attempt the worker loop asks a `ClaimGate`:

```ts
interface ClaimGate {
  directive(): Promise<"claim" | "hold" | "drain">;
}
```

- `claim`: claim as usual.
- `hold`: claim nothing on this poll and ask again on the next one. In-flight jobs continue.
- `drain`: stop claiming for good, let in-flight jobs finish, then exit with code 0.

An unsupervised worker uses `alwaysClaim`. A supervised worker (the `HAIL_WORKER_GENERATION` environment variable is set) uses `createClaimGate`, runs its health checks with `runHealthChecks` and stores the result with `reportHealth` before it expects to be allowed to claim.

The operator's view (triggers, failure handling, systemd and Windows setup, log events) is in [docs/hot-reload.md](../../docs/hot-reload.md).

Status: everything in the table is implemented and tested; `test/supervisor/reload.test.ts` runs the supervisor over real worker processes. The `hail supervise` and `hail reload` commands and the worker loop's use of `ClaimGate` are not in the tree yet.
