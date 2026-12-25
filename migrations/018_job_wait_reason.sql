-- The code of what a job waits for (`runners-paused`, `rate-limited`), or of
-- what it waited for when the waiting itself ended it. NULL for a job that is
-- running, and for one that waits or ended for any other reason. Whoever ends
-- a pause finds the jobs it held up by this column, not by their error text.
ALTER TABLE job ADD COLUMN IF NOT EXISTS wait_reason text;
CREATE INDEX IF NOT EXISTS job_wait_reason ON job (wait_reason) WHERE wait_reason IS NOT NULL;
