# migrations

Plain SQL migrations for the Postgres schema. There is no ORM and no generated SQL.

## Naming

Files are named `NNN_short_description.sql`: a three-digit number, an underscore, a lower-case description. They apply in ascending numeric order.

Numbers are handed out in blocks of ten per area, so areas built in parallel do not collide. A follow-up migration in the same area takes the next free number of its block (`130`, then `131`).

| Block       | Area                                   |
| ----------- | -------------------------------------- |
| `100`-`109` | Resource ledger                        |
| `110`-`119` | Usage ledger, breakers, preserved work |
| `120`-`129` | Worker generations (supervisor)        |
| `130`-`139` | Authorization audit and command spend  |
| `140`-`149` | Ingest: processed object versions      |

The numbers below `100` are kept free for the job queue, thread, effect, wait and verdict tables, which are not written yet.

## Rules

- A migration that has been merged is never edited; changes ship as a new migration.
- Every statement is idempotent (`IF NOT EXISTS`, `ADD COLUMN IF NOT EXISTS`), so a migration can be applied more than once.
- Migrations must be safe to run against a live system where workers of the previous version may still be running.
- SQL is written by hand and reviewed as SQL.

## Migrations present

| File                        | Creates or changes                                                                                                 | Used by                    |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------ | -------------------------- |
| `100_resource.sql`          | `resource`, `resource_host`: the resource ledger and the hosts that own resources                                  | `src/core/resourcesPg.ts`  |
| `110_usage.sql`             | `usage_ledger`: one row per agent run, reserved before the run and settled after                                   | `src/core/usageStore.ts`   |
| `111_breakers.sql`          | `breaker`, `breaker_audit`: durable pauses of agent work per scope                                                 | `src/core/breakerStore.ts` |
| `112_artifacts.sql`         | `preserved_work`: the patch of an interrupted agent run                                                            | `src/core/artifacts.ts`    |
| `120_worker_generation.sql` | `worker_generation`, `worker_reload_request`                                                                       | `src/supervisor/pg*.ts`    |
| `130_audit.sql`             | `audit` (append-only), and `authz_counter`, which `131` drops                                                      | `src/authz/pgStores.ts`    |
| `131_authz_account_ids.sql` | Adds `audit.actor_id`; creates `authz_command_spend` for sliding-window command rate limits; drops `authz_counter` | `src/authz/pgStores.ts`    |

## Status

- **There is no migration runner.** No `hail` command applies these files and nothing records which have been applied. Each integration test (`test/**/*.dbtest.ts`) applies the files it needs itself.
- **The core schema is missing.** There are no tables yet for deliveries, jobs, threads, effects, waits, verdicts, holds or runtime settings, so the Postgres job store does not exist either.
- `src/core/leasesPg.ts` and the status queries in `src/observability/snapshotQueries.ts` read tables (`job`, `agent_run` and others) that no migration here creates yet.
