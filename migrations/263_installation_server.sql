-- Which database server and database hold these tables, and when they were last
-- found on another one: they were then restored from a backup, or moved.
ALTER TABLE installation ADD COLUMN IF NOT EXISTS server text;
ALTER TABLE installation ADD COLUMN IF NOT EXISTS restored_at timestamptz;
