-- limit_grant: one row per comment by which an authorised human raised the
-- loop limits of a pull request at one head. The grantor is recorded by the
-- forge's stable account id; the login is for display only.
CREATE TABLE IF NOT EXISTS limit_grant (
  thread_key       text        NOT NULL CHECK (thread_key <> ''),
  shadow           boolean     NOT NULL,
  comment_id       text        NOT NULL CHECK (comment_id <> ''),
  head             text        NOT NULL,
  granted_by_id    text        NOT NULL,
  granted_by_login text        NOT NULL,
  granted_at       timestamptz NOT NULL DEFAULT now(),
  -- Id of the call that wrote the row, so a call whose answer was lost can
  -- tell its own row from another caller's.
  write_id         text        NOT NULL,
  -- What the grant was spent on, all null until then. A grant is spent once:
  -- the limit it raised, by how much, and how long the review history was.
  used_limit       text,
  used_amount      integer     CHECK (used_amount > 0),
  used_history     integer     CHECK (used_history >= 0),
  used_at          timestamptz,
  use_write_id     text,
  PRIMARY KEY (thread_key, shadow, comment_id),
  CHECK (num_nonnulls(used_limit, used_amount, used_history, used_at, use_write_id) IN (0, 5))
);
