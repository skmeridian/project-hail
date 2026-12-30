# migrations

Plain SQL migrations for the Postgres schema. There is no ORM and no generated SQL.

## Naming

Files are named `NNN_short_description.sql`: a three-digit number, an underscore, a lower-case description. They apply in ascending numeric order.

Numbers are handed out in blocks of ten per area, so areas built in parallel do not collide. A follow-up migration in the same area takes the next free number of its block (`130`, then `131`).

| Block       | Area                                                         |
| ----------- | ------------------------------------------------------------ |
| `100`-`109` | Resource ledger                                              |
| `110`-`119` | Usage ledger, breakers, preserved work, repository ownership |
| `120`-`129` | Worker generations (supervisor)                              |
| `130`-`139` | Authorization audit and command spend                        |
| `140`-`149` | Ingest: processed object versions, polling cursors           |
| `150`-`159` | State of the job handlers, by mode                           |
| `160`-`169` | Security scan results                                        |
| `170`-`179` | Commits of shadow mode                                       |
| `180`-`189` | Identity of the installation, scheduled work, cleanup        |
| `200`-`209` | Decisions of shadow mode                                     |
| `210`-`219` | Presence of worker processes                                 |
| `230`-`239` | Pauses after a rate limit                                    |
| `240`-`249` | When an opt-in began                                         |
| `250`-`259` | What Hail remembers about an issue it may build              |

The numbers below `100` belong to the core store (queue, threads, effects, waits, holds, runtime settings, agent runs) and are numbered one by one.

## Rules

- A migration that has been merged is never edited; changes ship as a new migration.
- **A migration must work when it arrives late.** Numbers are handed out per area, so a file with a lower number is often merged after a higher one was applied somewhere. The runner applies it then: by number among the files that are missing, after everything the database already has. A new database runs all files by number. Both must end with the same schema and the same data, so a new file
  - uses only tables and columns from files that are already merged, whatever their number;
  - has a number above every file it needs, or a new database could not run it. If the block is lower, use a number in the block of the file it needs;
  - does not change the same column, index or constraint as another file that is not merged yet;
  - does not rely on data that a higher-numbered file writes.

  `test/core/migrationOrder.dbtest.ts` runs every shipped file late and compares the schema. It cannot see the last point: say in the pull request when a migration moves data.

- **There is no way back down.** Hail has no down migrations. Undo a migration by restoring a backup from before it, never by dropping what it made: `180` for example holds the installation id, and without it no directory is known as Hail's own any more ([what to do then](../docs/cleanup.md#a-lost-installation-id)).
- Every statement is idempotent (`IF NOT EXISTS`, `ADD COLUMN IF NOT EXISTS`), so a migration can be applied more than once.
- Migrations must be safe to run against a live system where workers of the previous version may still be running.
- SQL is written by hand and reviewed as SQL.

## Migrations present

| File                             | Creates or changes                                                                                                                                                                                | Used by                                                 |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| `001_queue.sql`                  | `delivery` (idempotent ingest per forge instance), `job` (the queue, its dedupe and one-per-thread indexes), `retry_budget` (counters per thread, head and step)                                  | `src/core/queue.ts`                                     |
| `002_thread.sql`                 | `thread`: per-pull-request state and its rename-proof identity                                                                                                                                    | `src/core/threads.ts`                                   |
| `003_effect.sql`                 | `effect`: the effect ledger (`reserved`, `attempted`, `confirmed`)                                                                                                                                | `src/core/effects.ts`                                   |
| `004_thread_wait.sql`            | `thread_wait`: parked threads with expiry, expiry action and follow-up job                                                                                                                        | `src/core/waits.ts`                                     |
| `005_runtime_config.sql`         | `runtime_config`, `runtime_config_audit`                                                                                                                                                          | `src/core/runtimeConfig.ts`                             |
| `006_hold.sql`                   | `hold`: durable merge holds                                                                                                                                                                       | `src/core/holds.ts`                                     |
| `010_thread_cycle_op.sql`        | Adds `thread.cycle_op`: the call that last moved the cycle, for replay-safe cycle writes                                                                                                          | `src/core/threads.ts`                                   |
| `011_agent_run.sql`              | `agent_run`: one supervised agent run, recorded before its process exists                                                                                                                         | `src/core/agentRunsPg.ts`                               |
| `015_fair_claims.sql`            | Adds `job.repo_key` (generated from `thread_key`) and its index over queued jobs; creates `claim_turn`: when each repository was last served, per lane                                            | `src/core/claimSql.ts`                                  |
| `017_thread_former_keys.sql`     | Adds `thread.former_keys`: the keys a thread had before a rename                                                                                                                                  | `src/core/threadNames.ts`                               |
| `018_job_wait_reason.sql`        | Adds `job.wait_reason`: what a job waits for, or what it waited for when that ended it                                                                                                            | `src/core/queue.ts`, `src/core/breakerClear.ts`         |
| `019_effect_key.sql`             | Adds an index on `effect` by kind and key                                                                                                                                                         | `PgEffectLedger.list`                                   |
| `020_hold_said_at.sql`           | Adds `hold.said_at`: when the comment that asked for a hold was written, in the code host's time                                                                                                  | `src/core/holds.ts`                                     |
| `021_job_age_from.sql`           | Adds `job.age_from`: from when the age of a job counts, after a wait that is not counted                                                                                                          | `src/core/queue.ts`, `src/core/jobRunner.ts`            |
| `022_claim_due_index.sql`        | Adds an index over queued jobs by repository, kind and due time, so a claim does not read past the jobs that wait for later                                                                       | `src/core/claimSql.ts`                                  |
| `100_resource.sql`               | `resource`, `resource_host`: the resource ledger and the hosts that own resources                                                                                                                 | `src/core/resourcesPg.ts`                               |
| `110_usage.sql`                  | `usage_ledger`: one row per agent run, reserved before the run and settled after                                                                                                                  | `src/core/usageStore.ts`                                |
| `111_breakers.sql`               | `breaker`, `breaker_audit`: durable pauses of agent work per scope                                                                                                                                | `src/core/breakerStore.ts`                              |
| `112_artifacts.sql`              | `preserved_work`: the patch of an interrupted agent run                                                                                                                                           | `src/core/artifacts.ts`                                 |
| `113_repo_ownership.sql`         | `repo_ownership`: the lease that lets one instance act on a repository                                                                                                                            | `src/core/ownershipPg.ts`                               |
| `114_repo_ownership_epoch.sql`   | Adds `repo_ownership.epoch`, the fencing epoch (`NOT NULL`)                                                                                                                                       | `src/core/ownershipPg.ts`, `src/core/ownershipFence.ts` |
| `115_breaker_repo_id.sql`        | `repo_name`: which repository has a name now; adds `breaker.forge` and `breaker.repo_id`                                                                                                          | `src/core/repoNames.ts`, `src/core/breakerStore.ts`     |
| `120_worker_generation.sql`      | `worker_generation`, `worker_reload_request`                                                                                                                                                      | `src/supervisor/pg*.ts`                                 |
| `130_audit.sql`                  | `audit` (append-only), and `authz_counter`, which `131` drops                                                                                                                                     | `src/authz/pgStores.ts`                                 |
| `131_authz_account_ids.sql`      | Adds `audit.actor_id`; creates `authz_command_spend` for sliding-window command rate limits; drops `authz_counter`                                                                                | `src/authz/pgStores.ts`                                 |
| `141_poll_cursor.sql`            | `poll_cursor`: what the last poll saw of each repository                                                                                                                                          | `src/pipeline/poll/pgCursorStore.ts`                    |
| `142_event_thread.sql`           | Adds `processed_event.thread_key`: the pull request a comment or review belongs to, for its retention                                                                                             | `src/core/processedEventsPg.ts`                         |
| `150_opt_in.sql`                 | `opt_in`: when a pull request's current opt-in began                                                                                                                                              | `src/pipeline/stores/optIns.ts`                         |
| `151_limit_grant.sql`            | `limit_grant`: raises of the loop limits, one per comment, and what each was spent on                                                                                                             | `src/pipeline/stores/limitGrants.ts`                    |
| `152_command_consent.sql`        | `command_consent`: the newest consent command, and whether a refresh is unfinished                                                                                                                | `src/pipeline/stores/commandConsent.ts`                 |
| `153_verdict.sql`                | `verdict`: the append-only log of review verdicts, each bound to a commit                                                                                                                         | `src/core/verdictsPg.ts`                                |
| `154_step_budget.sql`            | `step_budget`: how often a step was spent at a head                                                                                                                                               | `src/pipeline/stores/stepLedger.ts`                     |
| `155_merge_line.sql`             | An index over the rows of `effect` that are places in the merge line, per repository                                                                                                              | `src/pipeline/stores/mergeLine.ts`                      |
| `156_work_log.sql`               | `work_log`: when a job of a pull request was running, written by a trigger on `job`                                                                                                               | `src/core/workLog.ts`                                   |
| `157_conflict_try.sql`           | `conflict_try`: every attempt of a model to resolve a merge conflict, with its files, and whether the result is confirmed                                                                         | `src/pipeline/stores/conflictTries.ts`                  |
| `158_thread_closed.sql`          | Adds `thread.closed_at`: since when the pull request has been closed, for retention                                                                                                               | `src/core/threads.ts`                                   |
| `159_thread_checked.sql`         | Adds `thread.checked_at`: when `hail tick` last asked the code host about an open pull request that had been silent                                                                               | `src/pipeline/poll/unseen.ts`                           |
| `160_scan_result.sql`            | `scan_result`: the newest conclusive secret and vulnerability scan of a pull request, bound to head, base and settings                                                                            | `src/core/scanResultsPg.ts`                             |
| `161_scan_result_scripts.sql`    | Allows a third kind of row in `scan_result`: whether a pull request changes a script that CI calls                                                                                                | `src/core/scanResultsPg.ts`                             |
| `170_shadow_commit.sql`          | `shadow_commit`: the commits a fix made in shadow mode, as git bundles                                                                                                                            | `src/core/shadowCommits.ts`                             |
| `171_shadow_commit_patch.sql`    | `shadow_patch`: what those commits change, as a patch for a person                                                                                                                                | `src/core/shadowCommits.ts`                             |
| `180_installation.sql`           | `installation`: the id of the installation this database belongs to; written once                                                                                                                 | `src/core/installation.ts`                              |
| `181_scheduled_task.sql`         | `scheduled_task`: when each kind of scheduled work was last begun, per instance                                                                                                                   | `src/core/tickSchedule.ts`                              |
| `182_drop_cleanup_job.sql`       | Removes queued jobs of the kind `run.cleanup-workspace`, which no longer exists. Later ones are ended by the queue (`RETIRED_JOB_KINDS`)                                                          | nothing                                                 |
| `183_ownership_holders.sql`      | Adds `repo_ownership.holders`: the share each worker process of the instance has in the lease                                                                                                     | `src/core/ownershipPg.ts`                               |
| `185_loop_start.sql`             | `loop_start`: when a pull request was opted in for the first time, in each mode                                                                                                                   | `src/pipeline/stores/optIns.ts`                         |
| `200_shadow_decision.sql`        | `shadow_decision`: what Hail would have done with a pull request in shadow mode, one row per pull request and head                                                                                | `src/core/shadowDecisions.ts`                           |
| `210_worker_presence.sql`        | `worker_presence`: one row per worker process with its last sign of life, and the last two of each kind that are gone                                                                             | `src/core/workerPresence.ts`                            |
| `211_worker_settings.sql`        | Adds `worker_presence.settings`: hashes of the settings each worker runs with. Deletes the one entry per instance in `runtime_config` that they replace                                           | `src/core/workerPresence.ts`                            |
| `212_scan_result_merges.sql`     | Allows a fourth kind of row in `scan_result`: whether a merge of the base left out a change of it. Adds `kept`: what is known about each merge                                                    | `src/core/scanResultsPg.ts`                             |
| `220_agent_run_activity.sql`     | Adds `agent_run.tool`, `tool_since`, `idle_limit_ms` and `ended`: what an agent is doing now and why its run ended                                                                                | `src/core/agentRunsPg.ts`                               |
| `230_forge_pause.sql`            | `forge_pause`: until when an account sends nothing, or no writes, to a code host after a rate limit                                                                                               | `src/core/forgePauses.ts`                               |
| `240_opt_in_stated.sql`          | Adds `opt_in.at_stated`: whether the code host stated the time of the opt-in, or it is Hail's own clock                                                                                           | `src/pipeline/stores/optIns.ts`                         |
| `250_build_item.sql`             | `build_item`: one row per issue Hail may build, keyed by repository id; keeps part, round history, question, notices, retry and issue-state facts. Compare-and-set. Edited before release; unused | `src/core/buildItemsPg.ts`                              |
| `251_agent_run_effort.sql`       | Adds `agent_run.effort`: the effort a run was given, next to its model. Null on a row written before the column                                                                                   | `src/core/agentRunsPg.ts`                               |
| `252_build_item_plan_memory.sql` | Adds durable numbered plan, accepted answer and split progress; permits `ready` and `split` and enforces one `planning` row per repository.                                                       | `src/core/buildItemsPg.ts`                              |
| `253_plan_answer.sql`            | Stores the bounded raw and final planner answer by stable run id; follows the immutable build item and its retention.                                                                             | `src/core/planAnswers.ts`                               |
| `255_build_result.sql`           | Stores checked build bundles by immutable issue, round and commit; verifies their digest and removes them with finished build items.                                                              | `src/core/buildResultsPg.ts`                            |
| `258_build_item_pull.sql`        | Index on the pull request of a build, for the gate and the usage ledger.                                                                                                                          | `src/core/buildItemsPg.ts`                              |
| `259_event_arrival.sql`          | `event_arrival`: whether the events of each code host arrive; kept as long as deliveries                                                                                                          | `src/core/eventArrivalStore.ts`                         |
| `260_site_change.sql`            | `site_change`: signed website messages waiting for a later decision, bounded raw data and a partial waiting index                                                                                 | `src/core/siteChanges.ts`                               |
| `261_thread_order.sql`           | `thread`: the place in the merge line that a person gave a pull request, and who gave it                                                                                                          | `src/core/siteChanges.ts`, `stores/mergeLine.ts`        |
| `262_build_item_place.sql`       | Stores the current place of each startable issue in its repository line; null outside the line.                                                                                                   | `src/core/buildItemsPg.ts`                              |

## Status

- **The runner is `migrate` in [`src/core/migrate.ts`](../src/core/migrate.ts).** It applies every `.sql` file in this directory in numeric order, each in its own transaction together with the `schema_migration` row that records it and its checksum. One database-wide lock is held for the whole run, so runners never interleave. `hail migrate` calls it.
- **An applied migration is never edited.** The runner records a SHA-256 of each file (line endings normalised, so a Windows checkout matches) and refuses to run, changing nothing, when an applied file's content differs from the shipped one. It also refuses when the database records a migration this build does not have: the database was migrated by a newer build.
- `schemaStatus` in the same file compares the database with the shipped migrations without changing anything (`current`, `behind`, `ahead`, `changed`). A process that must not migrate uses it to refuse to start on a schema that is not exactly current.
- A file with a lower number that appears after higher ones were applied is applied once, on the next run (see the rule above). `hail migrate` prints it like any other; nothing is refused for its number.
- **Every table of block `150`, and `agent_run`, has a `shadow` column** saying whether the row was written while the repository was not live. The stores of block `150` read only the rows of the current mode, so a repository that goes live starts with none of what shadow mode recorded.
