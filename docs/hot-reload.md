# Hot reload on long-lived hosts

Project Hail can replace its worker with a new build without interrupting the work in progress. This page explains how, when to use it, and how to run it under systemd or as a Windows service.

**Status.** The supervisor is implemented as a library in [`src/supervisor`](../src/supervisor/README.md) and is tested, including with real worker processes. The `hail supervise` and `hail reload` commands that will start it from the command line, and the worker's use of the drain protocol, are not in the tree yet. The service definitions below describe the intended setup and have not been verified on a live host.

## When to use it

Hot reload is opt-in and only for hosts where a process stays up: a virtual machine or a bare machine.

Do not use it for serverless workers or container jobs. There an upgrade is simply a new worker started from the new image; the old one finishes and exits, and no supervisor is needed.

A reload is never an in-process module swap. It is always a new process.

## How a reload works

A _generation_ is one worker process started from one build. A small supervisor process owns the worker and moves generations through these states:

```mermaid
stateDiagram-v2
    [*] --> starting: row written, then process spawned
    starting --> probing: process started
    starting --> rejected: could not start
    probing --> live: health report, every check passed
    probing --> rejected: failed check, exit, or no report in time
    live --> draining: a newer generation is live, or the supervisor stops
    live --> exited: process ended by itself
    draining --> exited: in-flight jobs finished
    exited --> [*]
    rejected --> [*]
```

1. Something asks for a reload (see [Triggers](#triggers)).
2. The supervisor records a new generation and starts its worker beside the old one.
3. The new worker runs its health checks (migrations compatible with this build, configuration valid, a self-test job) and writes the report to its generation row. While it is being probed it claims no jobs.
4. **Healthy:** the new generation becomes `live` and starts claiming. Only then is the old generation marked `draining`. The old worker reads that on its next poll, stops claiming, finishes the jobs it holds, and exits by itself. Running agents are not killed and no time limit is put on them.
5. **Not healthy:** the new worker is stopped, its generation is recorded as `rejected` with the reason, and the old generation keeps working as if nothing happened. There is one log event (`supervisor.generation.rejected`) and one operator notice, delivered through the notifier the installation configured. The rejected build is not retried until a new reload is asked for.

A generation becomes live only on a report in which every check passed. A timeout, a clean exit code, an empty report or a malformed report is a rejection.

For a short time around a promotion two generations run. That is safe: the job queue already supports many workers, and one-job-per-pull-request is enforced by the queue, not by there being a single worker.

## Triggers

| Trigger      | How to use it                                                                                         | Platforms          |
| ------------ | ----------------------------------------------------------------------------------------------------- | ------------------ |
| Signal       | Send `SIGHUP` to the supervisor process                                                               | Linux, macOS       |
| Version file | Write the new version string to the watched file as the last step of a deployment                     | All                |
| Request row  | A row in `worker_reload_request` addressed to the supervisor by name; this is what `hail reload` adds | All, incl. Windows |

Several triggers at once produce one reload. A request row is answered with the outcome (`promoted` or `rejected`, the generation, and the reason), so whoever asked can read what happened.

The version file is a doorbell only. Nothing is stored in it that matters: if it disappears, no reload happens and nothing is lost. A change that only differs in whitespace or line endings is not a change.

## What happens when things go wrong

| Situation                                    | What the supervisor does                                                                                                                                                                                                                                                                                                                                                                                                                    |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The live worker dies                         | Records it as `exited`, logs `supervisor.generation.crashed`, and starts a new generation after a delay that doubles on repeated failure up to a cap. Jobs the dead worker held become claimable again when their leases expire.                                                                                                                                                                                                            |
| The live worker stops heartbeating           | A worker whose process is still there but which has not checked in for the heartbeat timeout (five minutes by default) is treated as wedged. The supervisor logs `supervisor.generation.unresponsive` and starts a replacement exactly as a reload would: the silent worker stays live until the new one is healthy, then is told to drain. It is not killed. If the replacement is rejected, the next attempt waits for the restart delay. |
| A drain outlasts the drain deadline          | Once per generation: logs `supervisor.generation.drain-overdue` and sends one operator notice (default deadline six hours). The worker is left running unless `killAfterDrainDeadline` is set, and even then only a worker this supervisor started is killed.                                                                                                                                                                               |
| A new generation fails while nothing is live | Rejects it, notifies once, and tries again after the delay.                                                                                                                                                                                                                                                                                                                                                                                 |
| The database is unreachable during a poll    | Logs `supervisor.step.failed` and tries again on the next poll. Workers keep running.                                                                                                                                                                                                                                                                                                                                                       |
| A worker cannot read its generation row      | It claims nothing on that poll and asks again. It does not abandon in-flight jobs and does not exit.                                                                                                                                                                                                                                                                                                                                        |
| The supervisor itself dies or is restarted   | Workers keep running. On start the supervisor reads the generation rows: a worker that is still running stays live until a fresh generation is healthy, then drains. Restarting the supervisor is therefore itself a reload.                                                                                                                                                                                                                |
| The supervisor is stopped                    | It marks every generation `draining` and waits for the workers to finish. Workers are killed only if a stop timeout is configured and passes.                                                                                                                                                                                                                                                                                               |

The probe is a start-up check, not the last word on health: the heartbeat watch is what notices a generation that passed its probe and stopped working an hour later. Set `heartbeatTimeoutMs` well above the worker's heartbeat interval (thirty seconds by default) and above any clock difference between the supervisor's host and the database. The drain deadline is counted from the generation row's own state change, so it survives a supervisor restart; the "told once" memory does not, so a restarted supervisor may tell the operator once more about a drain that is still overdue.

The supervisor never kills a process by an id it read from a row, because the operating system may have reused the id. A worker left by an earlier supervisor is only ever asked to drain.

## Seeing what is live

Generations are rows in `worker_generation`, so any process can read which one is live and which are draining:

```sql
SELECT id, version, state, pid, host, started_at, heartbeat_at, reason
  FROM worker_generation
 WHERE state IN ('starting', 'probing', 'live', 'draining')
 ORDER BY id;
```

`heartbeat_at` is updated each time the worker polls, so a `live` row with an old heartbeat points to a worker that is gone or stuck.

## Log events

These names are a stable contract.

| Event                                       | Meaning                                                                        |
| ------------------------------------------- | ------------------------------------------------------------------------------ |
| `supervisor.started`                        | The supervisor started and adopted what it found                               |
| `supervisor.generation.adopted`             | A generation from an earlier supervisor process was taken over                 |
| `supervisor.generation.starting`            | A new generation was recorded and its worker is being started                  |
| `supervisor.generation.live`                | A generation passed its probe and now claims jobs                              |
| `supervisor.generation.draining`            | A generation was told to stop claiming                                         |
| `supervisor.generation.exited`              | A draining generation's worker finished and exited                             |
| `supervisor.generation.rejected`            | A new generation failed to start or failed its probe                           |
| `supervisor.generation.crashed`             | The live worker ended without being asked to                                   |
| `supervisor.generation.killed`              | A worker was killed because a configured stop timeout or drain deadline passed |
| `supervisor.generation.unresponsive`        | The live generation stopped heartbeating; a replacement is started             |
| `supervisor.generation.drain-overdue`       | A generation drained past the drain deadline; the operator is told             |
| `supervisor.generation.left-running`        | On stop timeout, an adopted worker was left running                            |
| `supervisor.generation.conflict`            | A generation row did not hold the expected state; the row wins                 |
| `supervisor.reload.failed`                  | A reload could not begin (the build version could not be read)                 |
| `supervisor.trigger.failed`                 | A trigger could not be polled or answered                                      |
| `supervisor.notice.failed`                  | The operator notice could not be delivered                                     |
| `supervisor.step.failed`                    | One poll failed; it is retried                                                 |
| `supervisor.stopping`, `supervisor.stopped` | The supervisor is draining, then done                                          |
| `generation.drain`                          | (worker) The worker was told to drain                                          |
| `generation.checkin.failed`                 | (worker) The worker could not read its generation row on this poll             |

## Running under systemd

The important point is that stopping or restarting the _service_ must not take the workers and their agents down with it. By default systemd signals every process of a unit; `KillMode=process` limits the stop signal to the supervisor, which then drains the workers itself.

```ini
[Unit]
Description=Project Hail worker supervisor
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=hail
WorkingDirectory=/opt/hail/current
ExecStart=/usr/bin/env hail supervise
ExecReload=/bin/kill -HUP $MAINPID
# Signal only the supervisor; it drains the workers and waits for them.
KillMode=process
# A drain lasts as long as the longest running agent. Do not cut it short.
TimeoutStopSec=infinity
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
```

Then `systemctl reload hail` asks for a reload. With `KillMode=process`, workers also survive a crash of the supervisor and are adopted when it starts again. Check these directives against the documentation of the systemd version you run.

A typical deployment unpacks the new build next to the old one, switches the `current` link, and then either runs `systemctl reload hail` or writes the version file.

## Running as a Windows service

Windows has no reload signal, so use the version file or `hail reload`.

Node programs are not Windows services by themselves. Run the supervisor through a service wrapper of your choice, or as a scheduled task that starts at boot, and configure it so that:

- the wrapper starts `hail supervise` with the working directory of the current build;
- the stop action gives the supervisor time to drain (set the wrapper's stop timeout at least as long as your longest agent run), and does not terminate the whole process tree at once;
- the wrapper restarts the supervisor if it exits unexpectedly.

If the wrapper does terminate the process tree, no decision is lost: the jobs the workers held become claimable again when their leases expire. The agent work in progress is lost, which is what a graceful drain avoids.

## Migrations: expand, then contract

During every reload two builds run against one database: the new generation is probed and goes live while the old one is still finishing its jobs, for as long as its longest agent run. A rejected reload leaves the old build running against whatever the new build's migrations already did. A schema change must therefore be safe for the build before it:

1. **Expand** in the release that needs the change. Add tables, add nullable columns or columns with a default, add indexes. Do not drop, rename or retype anything the previous build reads or writes, and do not add a constraint its writes would violate. Both builds must work on the expanded schema.
2. **Migrate data** in the background if needed, in steps that are safe to repeat. New code writes the new shape and still reads the old one.
3. **Contract** in a later release, only when no generation of an older build is `live` or `draining` (the query under "Seeing what is live" shows this) and a rollback to that build is no longer wanted. Only then drop the old column or table, or tighten the constraint.

A rename is an expand (add the new name, write both), then a contract (drop the old name) one release later. A migration that cannot be written this way is not a hot reload: stop the supervisor, let the drain finish, migrate, and start again.

The health check `migrations` reports whether the build's migrations are applied; it cannot tell whether they are compatible with the generation still draining. That is this rule's job, and a reviewer's.

## For authors of a worker

A supervised worker is started with the environment variable `HAIL_WORKER_GENERATION` set to its generation id. It must:

1. run its health checks and store the report once (`runHealthChecks`, `GenerationCheckIn.reportHealth`);
2. ask the claim gate before every claim attempt (`ClaimGate.directive()`): `claim` proceeds, `hold` skips this poll, `drain` means stop claiming for good, let in-flight jobs finish, and exit with code 0;
3. keep heartbeating for as long as the process lives, while live and while draining (`runGenerationHeartbeat`), on the same event loop as its work. A worker that only checks in when it polls for a job looks dead during a long job; one that heartbeats from a separate process looks alive when it is wedged.

A worker without that variable is not supervised and always claims.
