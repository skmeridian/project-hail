-- retry_budget: counters per (thread, head, step). A retry budget belongs to
-- a step of the workflow at one head commit, not to a job row: a new job for
-- the same step at the same head keeps spending the same budget, and a new
-- head starts a fresh one.
CREATE TABLE retry_budget (
  thread_key text        NOT NULL,
  head       text        NOT NULL DEFAULT '',
  step       text        NOT NULL,
  counter    text        NOT NULL,
  used       integer     NOT NULL DEFAULT 0 CHECK (used >= 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (thread_key, head, step, counter)
);

-- Retention sweeps delete old counters in batches by age.
CREATE INDEX retry_budget_updated_at ON retry_budget (updated_at);
