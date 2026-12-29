-- Since when the host has not been able to find out whether a build is good.
-- It is apart from the wait for facts about the issue, which other looks end.
ALTER TABLE build_item ADD COLUMN IF NOT EXISTS unchecked_since timestamptz;
