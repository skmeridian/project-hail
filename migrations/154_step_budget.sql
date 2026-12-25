-- step_budget: how often one step of the loop was spent at one head of a
-- pull request. Kept apart from retry_budget, whose counters a trusted retry
-- command clears: rounds that were run stay counted.
CREATE TABLE IF NOT EXISTS step_budget (
  thread_key text        NOT NULL CHECK (thread_key <> ''),
  shadow     boolean     NOT NULL,
  step       text        NOT NULL,
  head       text        NOT NULL,
  used       integer     NOT NULL CHECK (used >= 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (thread_key, shadow, step, head)
);
