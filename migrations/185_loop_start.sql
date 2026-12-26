-- loop_start: when a pull request was opted in for the first time, in each
-- mode. The limit on working time counts from here, so taking the opt-in back
-- and giving it again does not start the time anew (opt_in goes with it).
-- Never changed and never deleted: a time, and nothing about anybody.
CREATE TABLE IF NOT EXISTS loop_start (
  thread_key text        NOT NULL CHECK (thread_key <> ''),
  shadow     boolean     NOT NULL,
  started_at timestamptz NOT NULL,
  PRIMARY KEY (thread_key, shadow)
);

INSERT INTO loop_start (thread_key, shadow, started_at)
SELECT thread_key, shadow, opted_in_at FROM opt_in
ON CONFLICT DO NOTHING;
