-- Resource ledger: every durable side resource the bot creates (directories,
-- files, processes, containers, branches, unpublished reviews) is recorded here BEFORE it is
-- created, so the janitor can always find and remove it.
--
-- Safe to run more than once and against a live system: it only creates
-- objects that do not exist yet.

CREATE TABLE IF NOT EXISTS resource (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  kind          text        NOT NULL
                CHECK (kind IN ('workspace', 'tempdir', 'transcript', 'process',
                                'container', 'branch', 'worktree', 'cache',
                                'job-home', 'git-lock', 'credential-file',
                                'pending-review')),
  -- Absolute path, process id, container id or "repo:branch", by kind. Empty
  -- for an intent: something about to be created whose locator is not known yet.
  locator       text        NOT NULL,
  -- Tells this resource from another with the same locator (a process start
  -- time, a random value written into a directory).
  generation    text,
  -- Stamped on the thing itself by its creator, so an intent that never got a
  -- locator can still be found.
  marker        text,
  -- The machine that created it. Local kinds are only ever removed there.
  host          text        NOT NULL CHECK (host <> ''),
  -- Who answers for it. job and run owners hold a lease; thread and host do not.
  owner_kind    text        NOT NULL CHECK (owner_kind IN ('job', 'run', 'thread', 'host')),
  owner_id      text        NOT NULL CHECK (owner_id <> ''),
  owner_lease   text,
  -- Who is using it right now, when that is not the owner. Always leased.
  holder_kind   text        CHECK (holder_kind IN ('job', 'run')),
  holder_id     text,
  holder_lease  text,
  -- A resource this one needs; the needed one is never removed first.
  depends_on    bigint      REFERENCES resource (id) ON DELETE SET NULL,
  state         text        NOT NULL DEFAULT 'active'
                CHECK (state IN ('active', 'releasing', 'released')),
  -- Incremented by every change; lets a janitor act only on what it saw.
  version       integer     NOT NULL DEFAULT 1,
  size_bytes    bigint      CHECK (size_bytes >= 0),
  created_at    timestamptz NOT NULL,
  -- Never null: nothing is immortal by accident.
  expires_at    timestamptz NOT NULL,
  last_used_at  timestamptz NOT NULL,
  updated_at    timestamptz NOT NULL,
  released_at   timestamptz,
  -- Failed removal attempts, and why the last one failed (for humans).
  attempts      integer     NOT NULL DEFAULT 0,
  error         text,
  meta          jsonb       NOT NULL DEFAULT '{}'::jsonb,
  CONSTRAINT resource_locator_or_marker CHECK (locator <> '' OR marker IS NOT NULL),
  CONSTRAINT resource_holder_complete CHECK ((holder_kind IS NULL) = (holder_id IS NULL)),
  CONSTRAINT resource_released_stamp CHECK ((state = 'released') = (released_at IS NOT NULL))
);

-- Two live resources never share a locator: removing one would remove the other.
CREATE UNIQUE INDEX IF NOT EXISTS resource_live_locator_key
  ON resource (host, kind, locator)
  WHERE state <> 'released' AND locator <> '';

-- The janitor reads every live row on each run.
CREATE INDEX IF NOT EXISTS resource_live_idx
  ON resource (host, created_at)
  WHERE state <> 'released';

-- "Does anything still need this resource?"
CREATE INDEX IF NOT EXISTS resource_depends_on_idx
  ON resource (depends_on)
  WHERE depends_on IS NOT NULL AND state <> 'released';

-- Retention deletes released rows by age.
CREATE INDEX IF NOT EXISTS resource_released_at_idx
  ON resource (released_at)
  WHERE state = 'released';

-- One row per machine that runs a janitor: when it was last seen (so rows of
-- a machine that is gone for good can be forgotten) and whether it currently
-- refuses agent jobs for lack of disk (so that is announced exactly once).
CREATE TABLE IF NOT EXISTS resource_host (
  host            text        PRIMARY KEY CHECK (host <> ''),
  last_seen_at    timestamptz NOT NULL,
  disk_blocked    text,
  disk_changed_at timestamptz
);
