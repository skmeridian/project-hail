-- Preserved work: the uncommitted and unpushed changes of an interrupted agent
-- run, kept as a patch so paid work is never lost. The patch lives in the
-- database because local disk is only a cache: the next run may be on another
-- host.
--
-- Re-runnable: every statement is IF NOT EXISTS.

CREATE TABLE IF NOT EXISTS preserved_work (
  id         text PRIMARY KEY,
  thread_key text NOT NULL,
  -- The head commit the interrupted run was working on.
  head_sha   text NOT NULL,
  -- The commit the patch applies to; checked before the patch is offered.
  base_sha   text NOT NULL,
  -- The run that produced it. One patch per run.
  run_id     text NOT NULL UNIQUE,
  bytes      bigint NOT NULL CHECK (bytes >= 0),
  -- SHA-256 of the patch, hex; verified on read.
  sha256     text NOT NULL,
  patch      bytea NOT NULL,
  created_at timestamptz NOT NULL,
  -- Set once a later run has taken the patch.
  taken_at   timestamptz,
  taken_by   text
);

CREATE INDEX IF NOT EXISTS preserved_work_thread_idx ON preserved_work (thread_key, created_at);
CREATE INDEX IF NOT EXISTS preserved_work_created_idx ON preserved_work (created_at);
