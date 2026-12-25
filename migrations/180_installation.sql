-- installation: which installation of Hail this database belongs to. One row,
-- written once and never changed.
--
-- The id is written into the marker file of every directory Hail cleans, so
-- that two installations that are pointed at the same directory by mistake do
-- not take each other's files for leftovers.
CREATE TABLE IF NOT EXISTS installation (
  only_row    boolean     PRIMARY KEY DEFAULT true CHECK (only_row),
  id          text        NOT NULL CHECK (id <> ''),
  created_at  timestamptz NOT NULL DEFAULT now()
);

INSERT INTO installation (id) VALUES (gen_random_uuid()::text) ON CONFLICT DO NOTHING;
