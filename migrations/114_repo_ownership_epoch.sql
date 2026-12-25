-- Fencing epoch of the ownership lease. It starts at 1 and goes up by one each
-- time the lease is newly taken (a takeover, or a fresh start after the lease
-- expired or was released); extending a held lease leaves it alone. A write
-- decided under one epoch is refused once the row carries another.
--
-- NOT NULL, so no two absent values can ever compare as "the same epoch".
--
-- A row must never be deleted: a new row would start at 1 again and a stale
-- holder's epoch would look current. Releasing a lease ends it by expires_at.
--
-- Safe beside an instance of the previous version, which does not write the
-- column: the fence compares the instance id as well as the epoch.
--
-- Re-runnable: the statement is IF NOT EXISTS.

ALTER TABLE repo_ownership
  ADD COLUMN IF NOT EXISTS epoch bigint NOT NULL DEFAULT 1 CHECK (epoch > 0);
