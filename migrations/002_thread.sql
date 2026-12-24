-- thread: one row per pull request the bot has seen.
--
-- cycle only moves by compare-and-set. phase is a cache of derived state for
-- dashboards and routing hints, never the authority for a guard, and is
-- deliberately not constrained: a new phase ships with the code that uses it.
CREATE TABLE thread (
  thread_key text        PRIMARY KEY CHECK (thread_key <> ''),
  repo       text        NOT NULL,
  pr         integer     NOT NULL,
  cycle      integer     NOT NULL DEFAULT 0 CHECK (cycle >= 0),
  phase      text        NOT NULL DEFAULT 'idle',
  head_sha   text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Listing threads, most recently updated first, optionally for one repository.
CREATE INDEX thread_updated_at ON thread (updated_at DESC);
CREATE INDEX thread_repo_updated_at ON thread (repo, updated_at DESC);
