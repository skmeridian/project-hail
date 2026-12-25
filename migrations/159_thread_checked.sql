-- thread.checked_at: when `hail tick` last asked the code host whether an open
-- pull request that nothing had touched for long is still open; null when it
-- never had to. Written before the question is asked, so two hosts do not ask
-- about the same pull request and one that cannot be read does not hold up
-- the others.
ALTER TABLE thread ADD COLUMN IF NOT EXISTS checked_at timestamptz;
