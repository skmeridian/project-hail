-- Paid planner output is durable before it is interpreted. It follows the
-- immutable issue row and is removed in the same retention pass as that row.
CREATE TABLE IF NOT EXISTS plan_answer (
  run_id text PRIMARY KEY,
  nonce text NOT NULL,
  raw_answer text,
  repaired boolean NOT NULL DEFAULT false,
  failure text,
  final jsonb,
  forge text NOT NULL,
  repo_id text NOT NULL,
  issue integer NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT plan_answer_raw_size CHECK (raw_answer IS NULL OR octet_length(raw_answer) <= 1048576),
  CONSTRAINT plan_answer_issue_fk FOREIGN KEY (forge, repo_id, issue)
    REFERENCES build_item (forge, repo_id, issue) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS plan_answer_issue_created_idx
  ON plan_answer (forge, repo_id, issue, created_at DESC);
