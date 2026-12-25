-- agent_run: one supervised agent run, apart from the job that asked for it.
-- The row is written before the process exists and outlives the worker that
-- wrote it, so a run whose host vanished can still be found and cleaned up.
-- Token usage is not here: usage_ledger holds it under the same run id.
CREATE TABLE IF NOT EXISTS agent_run (
  id               text        PRIMARY KEY,
  job_id           text        NOT NULL,
  thread_key       text        NOT NULL CHECK (thread_key <> ''),
  -- Written while the repository was not live.
  shadow           boolean     NOT NULL,
  role             text        NOT NULL,
  runner           text        NOT NULL,
  model            text,
  host             text        NOT NULL,
  -- bigint: Windows process ids and exit codes are unsigned 32-bit numbers.
  pid              bigint,
  state            text        NOT NULL CHECK (state IN ('starting', 'running', 'exited', 'killed', 'lost')),
  started_at       timestamptz NOT NULL DEFAULT now(),
  heartbeat_at     timestamptz NOT NULL DEFAULT now(),
  last_activity_at timestamptz,
  finished_at      timestamptz,
  result_path      text,
  transcript_path  text,
  exit_code        bigint,
  failure          text,
  -- Retention goes by finished_at and the janitor by state: they must agree.
  CHECK ((finished_at IS NULL) = (state IN ('starting', 'running')))
);
CREATE INDEX IF NOT EXISTS agent_run_active_idx ON agent_run (host, started_at) WHERE finished_at IS NULL;
CREATE INDEX IF NOT EXISTS agent_run_finished_idx ON agent_run (finished_at) WHERE finished_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS agent_run_thread_idx ON agent_run (thread_key);
