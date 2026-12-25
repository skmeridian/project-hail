# migrations

Plain SQL migrations for the Postgres schema. There is no ORM and no generated SQL.

- Files are named `<number>_<short_description>.sql`, lowercase with underscores (for example `001_queue.sql`). A `.sql` file with any other name stops the runner.
- **Order is numeric**, by the leading number (`2_x` runs before `10_y`, `099_a` before `100_b`); the file name breaks ties. Every `.sql` file in this directory is applied.
- Numbers below 100 are the core store (queue, threads, effects, waits, runtime configuration, agent runs, verdicts). Other modules take a block from 100 upwards.
- Each file is applied in its own transaction together with the `schema_migration` row that records it: completely or not at all. A database-wide lock serialises runners, so several processes may migrate at once; a file already recorded is skipped. Running the migrations again is a no-op.
- A file with a lower number that appears after higher ones were applied is still applied (once). Do not rely on that for anything but independent tables.
- A migration that has been merged is never edited; changes ship as a new migration.
- Migrations must be safe to run against a live system where workers of the previous version may still be running.
- Do not constrain open vocabularies (job kinds, phases) with `CHECK`: a new value then needs a migration before the code that uses it can start.

The runner is `migrate` in [`src/core/migrate.ts`](../src/core/migrate.ts).

| File                     | Creates                                                                                                                                                             |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `001_queue.sql`          | `delivery` (idempotent ingest per forge instance), `job` (the queue, its dedupe and one-per-thread indexes) and `retry_budget` (counters per thread, head and step) |
| `002_thread.sql`         | `thread`: per-pull-request state (phase, head, cycle, bot comment ids)                                                                                              |
| `003_effect.sql`         | `effect`: the effect ledger (`reserved`, `attempted`, `confirmed`)                                                                                                  |
| `004_thread_wait.sql`    | `thread_wait`: parked threads with their expiry, expiry action and follow-up job                                                                                    |
| `005_runtime_config.sql` | `runtime_config` and its audit trail `runtime_config_audit`                                                                                                         |
| `006_hold.sql`           | `hold`: durable merge holds with who placed and who lifted them                                                                                                     |
