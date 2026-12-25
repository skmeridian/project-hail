-- thread.closed_at: since when the pull request has been closed or merged, as
-- the router last read it from the code host; null while it is open and when
-- nobody has seen it closed. Retention needs it: rows that bound the loop of a
-- pull request may go only after the pull request itself has ended.
ALTER TABLE thread ADD COLUMN IF NOT EXISTS closed_at timestamptz;
