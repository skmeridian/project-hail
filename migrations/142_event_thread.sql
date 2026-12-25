-- processed_event.thread_key: the pull request the comment or review belongs
-- to, as the job about it names it. Retention needs it: the record that a
-- command was already taken in may go only after the pull request has ended.
--
-- Null for a row that an older worker wrote. Nobody can tell whether its pull
-- request is open, so retention keeps it.
ALTER TABLE processed_event ADD COLUMN IF NOT EXISTS thread_key text;
