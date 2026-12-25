-- conflict_try: one row per attempt of a model to resolve a merge conflict,
-- written before the model starts, so a crash cannot lose it. The rows are
-- the only count behind limits.update.max_attempts_per_file and the conflict
-- rounds of limits.update.max_rounds_per_pr.
--
-- made_head is set only when the host has confirmed on the code host that the
-- resolved merge of exactly (head, base) arrived. That clears the files of the
-- row, and of earlier rows, from the count per file. returned_at is set when
-- the model provably never started: the row then does not count for its files,
-- but still for the pull request. No row is ever removed or changed for
-- another reason: a new head or a moved base clears nothing.
CREATE TABLE IF NOT EXISTS conflict_try (
  id         bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  thread_key text        NOT NULL CHECK (thread_key <> ''),
  shadow     boolean     NOT NULL,
  -- The commit of the pull request and the commit of the base branch that were merged.
  head       text        NOT NULL,
  base       text        NOT NULL,
  -- [{ path, renamedFrom?, otherPr? }]: the files that conflicted. Never lockfiles, never empty.
  files      jsonb       NOT NULL CHECK (jsonb_array_length(files) > 0),
  -- The limit grant (its comment id) this attempt used up, when it was one more than allowed.
  extension  text,
  started_at timestamptz NOT NULL DEFAULT now(),
  made_head  text,
  settled_at timestamptz,
  returned_at timestamptz,
  CHECK ((made_head IS NULL) = (settled_at IS NULL)),
  CHECK (made_head IS NULL OR returned_at IS NULL)
);

CREATE INDEX IF NOT EXISTS conflict_try_thread ON conflict_try (thread_key, shadow, id);
