-- opt_in: when a pull request's current opt-in began. A command counts only
-- when its comment is newer, so the time is written once and kept until the
-- opt-in ends (the row is deleted then).
--
-- shadow: the row was written while the repository was not live. In every
-- table of this block a row counts only in the mode it was written in, so a
-- repository that goes live starts with none of what shadow mode recorded.
-- The column has no default: every writer says which it is.
CREATE TABLE IF NOT EXISTS opt_in (
  thread_key  text        NOT NULL CHECK (thread_key <> ''),
  shadow      boolean     NOT NULL,
  opted_in_at timestamptz NOT NULL,
  -- Stable account id of who opted the pull request in; null when the forge named nobody.
  opted_in_by text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (thread_key, shadow)
);
