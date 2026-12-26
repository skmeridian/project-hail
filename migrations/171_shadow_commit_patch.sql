-- shadow_patch: what a commit of shadow mode changes, as text for a person.
-- The bundle in shadow_commit is for the next step of the loop and goes with
-- it. People compare after they have merged by hand, so this row stays until
-- the pull request has been closed for a while (retention).
--
-- It holds content of the repository. shadow is always true, as in shadow_commit.
CREATE TABLE IF NOT EXISTS shadow_patch (
  thread_key text        NOT NULL CHECK (thread_key <> ''),
  -- The commit a push would have sent.
  head_sha   text        NOT NULL CHECK (head_sha ~ '^[0-9a-f]{40,64}$'),
  -- Its first parent: the commit the round started from, or one the round made.
  parent_sha text        NOT NULL CHECK (parent_sha ~ '^[0-9a-f]{40,64}$'),
  -- The head on the code host. The patch leads from there to head_sha.
  remote_sha text        NOT NULL CHECK (remote_sha ~ '^[0-9a-f]{40,64}$'),
  shadow     boolean     NOT NULL DEFAULT true CHECK (shadow),
  -- [{"path", "added", "deleted"}], the first of them only; file_count has them all.
  files      jsonb       NOT NULL CHECK (jsonb_typeof(files) = 'array'),
  file_count integer     NOT NULL CHECK (file_count >= 0),
  -- Both null when the patch is larger than what is stored.
  patch      bytea,
  sha256     text,
  created_at timestamptz NOT NULL,
  PRIMARY KEY (thread_key, head_sha),
  CHECK ((patch IS NULL) = (sha256 IS NULL))
);

-- Retention deletes by age.
CREATE INDEX IF NOT EXISTS shadow_patch_created ON shadow_patch (created_at);
