-- When the last wait of a job that says nothing about the job itself ended: its
-- repository was missing from the configuration file, or a budget was used up.
-- The job's age is measured from then, not from created_at, where attempts are no longer refunded to an
-- old job. NULL for a job that never waited like that.
ALTER TABLE job ADD COLUMN IF NOT EXISTS age_from timestamptz;
