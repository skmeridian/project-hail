-- thread: one row per pull request the bot has seen.
--
-- cycle only moves by compare-and-set. phase is a cache of derived state for
-- dashboards and routing hints, never the authority for a guard, and is
-- deliberately not constrained: a new phase ships with the code that uses it.
CREATE TABLE IF NOT EXISTS thread (
  thread_key text        PRIMARY KEY CHECK (thread_key <> ''),
  repo       text        NOT NULL,
  pr         integer     NOT NULL,
  cycle      integer     NOT NULL DEFAULT 0 CHECK (cycle >= 0),
  phase      text        NOT NULL DEFAULT 'idle',
  head_sha   text,
  -- Id of the call that last moved the cycle, so a call whose answer was lost
  -- can tell its own write from another caller's.
  cycle_op   text,
  -- Identity that survives a rename: the forge instance (the part of the key
  -- after '@', empty for the default forge) and the forge's immutable
  -- repository id, where the adapter reports one.
  forge      text        NOT NULL DEFAULT '',
  repo_id    text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Listing threads, most recently updated first, optionally for one repository.
CREATE INDEX IF NOT EXISTS thread_updated_at ON thread (updated_at DESC);
CREATE INDEX IF NOT EXISTS thread_repo_updated_at ON thread (repo, updated_at DESC);

-- One thread per pull request of one repository, whatever the repository is called today.
CREATE UNIQUE INDEX IF NOT EXISTS thread_identity ON thread (forge, repo_id, pr) WHERE repo_id IS NOT NULL;
