-- work_log: when a job of a pull request was running. The loop's time limit
-- counts only that time, so time in the queue, behind a capacity limit or in
-- a wait never uses it up. A job row keeps only its latest claim and is
-- pruned, so each finished stretch is written here.
--
-- A trigger writes the row, so every way a claim can end is covered (done,
-- failed, retried, requeued, reaped), also when a worker of an earlier
-- version ends it. The row commits or rolls back with the job's change.
--
-- A worker that is alive refreshes heartbeat_at many times within ten
-- minutes. An older heartbeat means the worker was gone, so the stretch ends
-- there: the time until somebody recovered the job is not work.
CREATE TABLE IF NOT EXISTS work_log (
  id         bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  thread_key text        NOT NULL,
  kind       text        NOT NULL,
  started_at timestamptz NOT NULL,
  ended_at   timestamptz NOT NULL
);

CREATE INDEX IF NOT EXISTS work_log_thread ON work_log (thread_key);
CREATE INDEX IF NOT EXISTS work_log_ended_at ON work_log (ended_at);

CREATE OR REPLACE FUNCTION log_ended_claim() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO work_log (thread_key, kind, started_at, ended_at)
  VALUES (OLD.thread_key, OLD.kind, OLD.claimed_at,
          CASE WHEN OLD.heartbeat_at < now() - interval '10 minutes'
               THEN GREATEST(OLD.heartbeat_at, OLD.claimed_at)
               ELSE now() END);
  RETURN NULL;
END
$$;

CREATE OR REPLACE TRIGGER job_claim_ended
  AFTER UPDATE ON job
  FOR EACH ROW
  WHEN (OLD.state = 'claimed' AND NEW.state <> 'claimed' AND OLD.claimed_at IS NOT NULL)
  EXECUTE FUNCTION log_ended_claim();
