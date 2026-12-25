-- wait_log: the waits of a pull request that have ended. The loop's time
-- limit counts working time only, so the store must still know when a thread
-- was parked after its thread_wait row is gone.
--
-- A trigger writes the row, so every way a wait can end is covered (resume,
-- expiry, clear), also when a worker of an earlier version removes it. The
-- row commits or rolls back with the removal.
CREATE TABLE IF NOT EXISTS wait_log (
  id         bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  thread_key text        NOT NULL,
  reason     text        NOT NULL,
  started_at timestamptz NOT NULL,
  ended_at   timestamptz NOT NULL
);

CREATE INDEX IF NOT EXISTS wait_log_thread ON wait_log (thread_key);
CREATE INDEX IF NOT EXISTS wait_log_ended_at ON wait_log (ended_at);

CREATE OR REPLACE FUNCTION log_ended_wait() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO wait_log (thread_key, reason, started_at, ended_at)
  VALUES (OLD.thread_key, OLD.reason, OLD.created_at, now());
  RETURN NULL;
END
$$;

CREATE OR REPLACE TRIGGER thread_wait_ended
  AFTER DELETE ON thread_wait
  FOR EACH ROW EXECUTE FUNCTION log_ended_wait();
