-- Repository ownership: which Hail instance may act on a repository, and
-- until when. One row per repository, so two instances whose configuration
-- overlaps cannot both act on it. A lease is taken over only after it expired.
--
-- Every comparison with expires_at uses the database clock, so instances on
-- hosts with different clocks agree on who holds a lease.
--
-- Re-runnable: the statement is IF NOT EXISTS.

CREATE TABLE IF NOT EXISTS repo_ownership (
  -- Forge base URL plus the repository's immutable id (or its slug).
  repo_id     text PRIMARY KEY CHECK (repo_id <> ''),
  instance_id text NOT NULL CHECK (instance_id <> ''),
  -- When the current holder first took the lease; renewals leave it alone.
  claimed_at  timestamptz NOT NULL,
  expires_at  timestamptz NOT NULL,
  CHECK (expires_at > claimed_at)
);
