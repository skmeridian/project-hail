-- What the last poll saw of each repository: one row per repository key.
-- Polling ingest compares the next listing with it and turns the difference
-- into the same events webhooks produce.
--
-- The cursor is written after every event of a poll was ingested, with
-- compare-and-set on `revision`. A crash in between, or two hosts polling at
-- once, replays deliveries that are already recorded and loses nothing.
--
-- Re-runnable: every statement is IF NOT EXISTS. Additive only, so workers
-- of the previous version are unaffected.

CREATE TABLE IF NOT EXISTS poll_cursor (
  -- The repository part of its thread keys (`owner/name`, forge-qualified
  -- when it is not on the default forge).
  repo_key   text PRIMARY KEY,
  -- Holds no pull request text and no credential; see RepoCursor.
  cursor     jsonb NOT NULL,
  revision   bigint NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
