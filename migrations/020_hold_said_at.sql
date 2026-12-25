-- When the comment that asked for a hold was written, in the code host's time.
-- A command that lifts holds may only lift older ones, and `placed_at` is this
-- database's time, which can be much later. Null: not known.
ALTER TABLE hold ADD COLUMN IF NOT EXISTS said_at timestamptz;
