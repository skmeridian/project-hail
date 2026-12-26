-- Which worker processes exist, so that "nobody runs" can be told from
-- "everybody is busy". An idle worker holds no job and left no other trace.
--
-- One row per process, renewed about once a minute while it lives. A clean
-- stop writes its end. The last two processes of each kind stay, so that a
-- restart can be told from a worker that is gone, and the usual time between
-- two `once` or `drain` runs is known. A starting process sweeps the rest.
--
-- Nothing is decided by a row alone: it holds no job and no lease.

CREATE TABLE IF NOT EXISTS worker_presence (
  worker_id    text        PRIMARY KEY CHECK (worker_id <> ''),
  instance_id  text        NOT NULL,
  host         text        NOT NULL,
  mode         text        NOT NULL CHECK (mode IN ('loop', 'once', 'drain')),
  -- The needs of a job this process can meet: 'agent', 'workspace', or neither.
  capabilities text[]      NOT NULL,
  version      text        NOT NULL,
  started_at   timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  ended_at     timestamptz
);
