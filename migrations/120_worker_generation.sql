-- Worker generations and reload requests for the VM supervisor (`hail supervise`).
--
-- A generation is one worker process started by a supervisor from one build.
-- The rows let any process see which generation is live and which are
-- draining, and they are how a worker learns that it must stop claiming.
--
-- Additive and re-runnable: safe while workers of the previous version run.

CREATE TABLE IF NOT EXISTS worker_generation (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  supervisor       text        NOT NULL,
  host             text        NOT NULL,
  version          text        NOT NULL,
  state            text        NOT NULL DEFAULT 'starting'
                   CHECK (state IN ('starting', 'probing', 'live', 'draining', 'exited', 'rejected')),
  pid              integer,
  started_at       timestamptz NOT NULL DEFAULT now(),
  state_changed_at timestamptz NOT NULL DEFAULT now(),
  heartbeat_at     timestamptz,
  health           jsonb,
  finished_at      timestamptz,
  exit_code        integer,
  reason           text
);

-- The supervisor and `hail status` read the few generations that are not finished.
CREATE INDEX IF NOT EXISTS worker_generation_active_idx
  ON worker_generation (supervisor, id)
  WHERE state IN ('starting', 'probing', 'live', 'draining');

-- Retention deletes finished generations by age.
CREATE INDEX IF NOT EXISTS worker_generation_finished_idx
  ON worker_generation (finished_at)
  WHERE finished_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS worker_reload_request (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  supervisor    text        NOT NULL,
  requested_by  text        NOT NULL,
  requested_at  timestamptz NOT NULL DEFAULT now(),
  completed_at  timestamptz,
  outcome       text        CHECK (outcome IN ('promoted', 'rejected')),
  generation_id bigint,
  detail        text,
  CHECK ((completed_at IS NULL) = (outcome IS NULL))
);

-- The supervisor polls for pending requests addressed to it.
CREATE INDEX IF NOT EXISTS worker_reload_request_pending_idx
  ON worker_reload_request (supervisor, id)
  WHERE completed_at IS NULL;
