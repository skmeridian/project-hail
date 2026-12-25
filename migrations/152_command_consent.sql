-- command_consent: the newest consent command of a pull request, for the
-- `command` consent mode. stale = true means a refresh began and has not
-- finished: the reader treats that as "no consent". A row without a state is
-- a completed refresh that found no command.
--
-- generation numbers the refreshes of a pull request, across both modes. A
-- refresh stores its result only while its generation is the newest, so a
-- slow one cannot restore an "on" that a later one found withdrawn.
CREATE TABLE IF NOT EXISTS command_consent (
  thread_key   text        NOT NULL CHECK (thread_key <> ''),
  shadow       boolean     NOT NULL,
  stale        boolean     NOT NULL,
  generation   bigint      NOT NULL CHECK (generation > 0),
  state        text        CHECK (state IN ('on', 'off')),
  by_id        text,
  by_login     text,
  comment_id   text,
  commented_at timestamptz,
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (thread_key, shadow),
  CHECK (num_nonnulls(state, by_id, by_login, comment_id, commented_at) IN (0, 5))
);
