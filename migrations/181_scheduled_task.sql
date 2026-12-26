-- scheduled_task: when each kind of scheduled work was last begun, so that any
-- number of workers share one schedule and none of them keeps it in memory.
-- scope is the Hail instance the work is done for, because each instance
-- polls only the repositories it serves; '' when it has no id.
CREATE TABLE IF NOT EXISTS scheduled_task (
  task       text        NOT NULL CHECK (task <> ''),
  scope      text        NOT NULL DEFAULT '',
  started_at timestamptz NOT NULL,
  PRIMARY KEY (task, scope)
);
