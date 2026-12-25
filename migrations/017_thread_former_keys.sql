-- The keys a thread had before its repository was renamed or transferred. A
-- job that was running during the rename still works under an old key; what it
-- spends must count against the thread under its key of today.
ALTER TABLE thread ADD COLUMN IF NOT EXISTS former_keys text[] NOT NULL DEFAULT '{}';
CREATE INDEX IF NOT EXISTS thread_former_keys ON thread USING gin (former_keys);
