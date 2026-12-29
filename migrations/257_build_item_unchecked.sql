-- Since when the host has not been able to find out whether a build is good.
-- It is apart from the wait for facts about the issue, which other looks end.
ALTER TABLE build_item ADD COLUMN IF NOT EXISTS unchecked_since timestamptz;
-- How often it tried since a turn of the builder last began. A busy machine restarts the time, never this.
ALTER TABLE build_item ADD COLUMN IF NOT EXISTS unchecked_tries integer NOT NULL DEFAULT 0
  CHECK (unchecked_tries >= 0);
