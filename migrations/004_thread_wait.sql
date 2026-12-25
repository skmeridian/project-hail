-- thread_wait: a parked thread. A wait is a row, not a sleeping process or a
-- timer in memory, so it survives restarts and works with run-once workers.
--
-- Every wait written by this version has an expires_at, so a wait on an event
-- that never comes cannot strand a thread. follow_up names the job to enqueue
-- when the wait ends; the store enqueues it in the same transaction that
-- removes the row.
CREATE TABLE IF NOT EXISTS thread_wait (
  thread_key text        NOT NULL,
  head       text        NOT NULL,
  reason     text        NOT NULL,
  resume_on  text[]      NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz,
  on_expiry  text        NOT NULL DEFAULT 'resume' CHECK (on_expiry IN ('resume', 'notice')),
  follow_up  jsonb,
  PRIMARY KEY (thread_key, head, reason)
);

-- The expiry sweep takes the oldest due waits first.
CREATE INDEX IF NOT EXISTS thread_wait_expires_at ON thread_wait (expires_at) WHERE expires_at IS NOT NULL;
