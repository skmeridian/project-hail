-- A tested build bundle follows its immutable issue row through a repository
-- rename and is removed with that row.
CREATE TABLE IF NOT EXISTS build_result (
  forge text NOT NULL,
  repo_id text NOT NULL,
  issue integer NOT NULL,
  round integer NOT NULL,
  commit_sha text NOT NULL,
  base_sha text NOT NULL,
  parent_sha text NOT NULL,
  plan_digest text NOT NULL,
  sha256 text NOT NULL,
  bundle bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (forge, repo_id, issue, round, commit_sha),
  CONSTRAINT build_result_issue_fk FOREIGN KEY (forge, repo_id, issue)
    REFERENCES build_item (forge, repo_id, issue) ON DELETE CASCADE,
  CONSTRAINT build_result_ids CHECK (
    commit_sha ~ '^[a-f0-9]{40,64}$' AND base_sha ~ '^[a-f0-9]{40,64}$'
    AND parent_sha ~ '^[a-f0-9]{40,64}$'
    AND plan_digest ~ '^[a-f0-9]{64}$' AND sha256 ~ '^[a-f0-9]{64}$'
  ),
  CONSTRAINT build_result_round CHECK (round > 0),
  CONSTRAINT build_result_issue CHECK (issue > 0),
  CONSTRAINT build_result_bundle_size CHECK (octet_length(bundle) <= 5242880)
);

CREATE INDEX IF NOT EXISTS build_result_retention
  ON build_result (created_at);
