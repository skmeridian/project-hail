-- shadow_commit: the commits a fix made in shadow mode and nobody received.
-- They exist nowhere but here, and hold content of the repository: rows are
-- removed by age (retention) and when the remote head they build on is left.
--
-- shadow is always true. It is a column so that the row says what it is, and
-- a check so that no live commit can ever be put here.
CREATE TABLE IF NOT EXISTS shadow_commit (
  thread_key text        NOT NULL CHECK (thread_key <> ''),
  -- The commit a push would have sent.
  head_sha   text        NOT NULL CHECK (head_sha ~ '^[0-9a-f]{40,64}$'),
  -- Its first parent.
  parent_sha text        NOT NULL CHECK (parent_sha ~ '^[0-9a-f]{40,64}$'),
  -- The head on the code host. The bundle holds what this commit does not reach.
  remote_sha text        NOT NULL CHECK (remote_sha ~ '^[0-9a-f]{40,64}$'),
  shadow     boolean     NOT NULL DEFAULT true CHECK (shadow),
  sha256     text        NOT NULL,
  bundle     bytea       NOT NULL,
  created_at timestamptz NOT NULL,
  PRIMARY KEY (thread_key, head_sha)
);

-- Retention deletes by age.
CREATE INDEX IF NOT EXISTS shadow_commit_created ON shadow_commit (created_at);
