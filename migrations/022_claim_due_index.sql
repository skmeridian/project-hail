-- A claim looks for the oldest job of a repository and kind that is due. In
-- job_queued_repo_kind the jobs that were put back, for example during a
-- pause, come first: they are older and not due. Every claim read past all of
-- them, while it held the claim lock that every worker waits for.
--
-- This index leads to the due jobs alone. The older one stays: it finds the
-- repositories that have work, and the oldest job quickly where most are due.
--
-- Building it blocks writes to the job table for a moment, as in 015.
--
-- Re-runnable: IF NOT EXISTS.

CREATE INDEX IF NOT EXISTS job_queued_due ON job (repo_key, kind, available_at, id)
  WHERE state = 'queued';
