CREATE TABLE IF NOT EXISTS site_change (
  id uuid PRIMARY KEY,
  raw text NOT NULL CHECK (octet_length(raw) BETWEEN 1 AND 16384),
  signature text NOT NULL CHECK (length(signature) BETWEEN 1 AND 128),
  received_at timestamptz NOT NULL DEFAULT now(),
  state text NOT NULL DEFAULT 'waiting' CHECK (state IN ('waiting', 'applied', 'refused')),
  reason text,
  settled_at timestamptz,
  account text,
  applied_revision bigint,
  CHECK ((state = 'waiting' AND settled_at IS NULL) OR (state <> 'waiting' AND settled_at IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS site_change_waiting_received_idx
  ON site_change (received_at, id) WHERE state = 'waiting';
