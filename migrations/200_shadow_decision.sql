-- shadow_decision: what Hail would have done with a pull request in shadow
-- mode. One row per pull request and pushed head: a later decision replaces
-- an earlier one and keeps when the first was made and how many there were.
--
-- shadow is always true, and checked, so that no row can ever stand for a
-- decision of a live repository. Nothing reads this table to decide anything.
-- The JSON holds codes and text of the host, commits and reviewer names; no
-- text of the pull request.
CREATE TABLE IF NOT EXISTS shadow_decision (
  thread_key text        NOT NULL CHECK (thread_key <> ''),
  -- The head on the code host.
  head_sha   text        NOT NULL CHECK (head_sha ~ '^[0-9a-f]{40,64}$'),
  -- The commit that was judged: the head, or a stored fix built on it.
  commit_sha text        NOT NULL CHECK (commit_sha ~ '^[0-9a-f]{40,64}$'),
  shadow     boolean     NOT NULL DEFAULT true CHECK (shadow),
  outcome    text        NOT NULL
             CHECK (outcome IN ('would-merge', 'would-merge-if', 'would-not-merge', 'undecided')),
  -- because, onlyIf, review, external, resolvedByFix, notice.
  detail     jsonb       NOT NULL,
  first_at   timestamptz NOT NULL,
  decided_at timestamptz NOT NULL,
  decisions  integer     NOT NULL DEFAULT 1 CHECK (decisions > 0),
  PRIMARY KEY (thread_key, head_sha)
);

-- An operator lists the newest first; retention deletes by age.
CREATE INDEX IF NOT EXISTS shadow_decision_decided ON shadow_decision (decided_at);
