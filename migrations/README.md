# migrations

Plain SQL migrations for the Postgres schema, applied in order. There is no ORM and no generated SQL.

- Files are numbered and named `NNNN_short_description.sql` (for example `0001_jobs.sql`).
- A migration that has been merged is never edited; changes ship as a new migration.
- Migrations must be safe to run against a live system where workers of the previous version may still be running.

Status: no migrations yet.
