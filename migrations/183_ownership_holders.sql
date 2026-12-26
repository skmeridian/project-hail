-- repo_ownership.holders: which processes of the instance use the lease, as
-- { process id: { "since": time, "until": time } }. A process that ends takes
-- out its own entry only, and the lease ends with the last one that is live.
-- An entry whose "until" has passed counts for nothing and goes at the next
-- claim. In the same row as the lease, so that one row lock decides both.
--
-- Re-runnable: the statement is IF NOT EXISTS.
ALTER TABLE repo_ownership ADD COLUMN IF NOT EXISTS holders jsonb NOT NULL DEFAULT '{}'::jsonb;
