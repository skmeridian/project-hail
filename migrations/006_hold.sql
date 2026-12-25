-- hold: durable merge holds. A marker in a pull request description is how a
-- trusted actor asks for a hold; this table is where the hold lives, so
-- editing the marker out does not lift it. Rows are never deleted while the
-- thread is open: a lifted hold stays as an audit record.
--
-- Actors are recorded by the forge's stable account id. The login is kept for
-- display only.
CREATE TABLE IF NOT EXISTS hold (
  thread_key      text        NOT NULL,
  id              text        NOT NULL,
  reason          text        NOT NULL,
  placed_by_id    text        NOT NULL,
  placed_by_login text        NOT NULL,
  placed_at       timestamptz NOT NULL DEFAULT now(),
  lifted_by_id    text,
  lifted_by_login text,
  lifted_at       timestamptz,
  PRIMARY KEY (thread_key, id),
  CHECK ((lifted_at IS NULL) = (lifted_by_id IS NULL))
);

-- The gate reads the holds in force on one thread.
CREATE INDEX IF NOT EXISTS hold_active ON hold (thread_key) WHERE lifted_at IS NULL;
