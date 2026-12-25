-- Fair claiming across repositories: which repository a job belongs to, and
-- when each repository was last served.
--
-- repo_key is generated from thread_key, so a job inserted by a worker of the
-- previous version has it too, and a renamed repository's jobs move with
-- their thread_key. It is the thread key without its number: `owner/name#7`
-- and `owner/name#7@forge` give `owner/name` and `owner/name@forge`; a
-- repository-level key is already in that form.
--
-- Adding a stored generated column rewrites the table under an exclusive
-- lock. Workers wait for it and carry on; on a large job table that is a
-- pause of seconds.
--
-- Re-runnable: every statement is IF NOT EXISTS.

ALTER TABLE job
  ADD COLUMN IF NOT EXISTS repo_key text NOT NULL
  GENERATED ALWAYS AS (regexp_replace(thread_key, '#[0-9]+', '')) STORED;

-- The claim reads the first job of each repository and kind. Without this
-- index it would walk one busy repository's whole backlog to find the others.
CREATE INDEX IF NOT EXISTS job_queued_repo_kind ON job (repo_key, kind, id) WHERE state = 'queued';

-- When a repository was last given a claim, per lane, as a position in one
-- sequence. A repository without a row has never been served and goes first.
-- Rows are few (repositories times lanes) and losing them only resets whose
-- turn it is, so a renamed repository's old row is harmless.
CREATE SEQUENCE IF NOT EXISTS claim_turn_seq;
CREATE TABLE IF NOT EXISTS claim_turn (
  repo_key text    NOT NULL,
  lane     text    NOT NULL,
  served   bigint  NOT NULL,
  -- Whether that claim went to a priority thread. The next one is then first
  -- in, first out, so a busy priority thread cannot starve its repository.
  priority boolean NOT NULL DEFAULT false,
  PRIMARY KEY (repo_key, lane)
);
