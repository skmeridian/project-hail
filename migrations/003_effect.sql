-- effect: the durable record that a side effect was started and whether it
-- is known to have happened. This table, not a marker on the pull request,
-- is what makes a repeated job harmless.
--
-- state only moves forward: reserved (key taken, nothing sent) -> attempted
-- (the request may have left; outcome unknown until a read confirms it) ->
-- confirmed. A row is removed only while reserved, after a read proved an
-- attempted write did not happen, or on a trusted human retry for its head.
CREATE TABLE IF NOT EXISTS effect (
  thread_key text        NOT NULL,
  kind       text        NOT NULL,
  key        text        NOT NULL,
  state      text        NOT NULL DEFAULT 'reserved'
                         CHECK (state IN ('reserved', 'attempted', 'confirmed')),
  head       text,
  detail     jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (thread_key, kind, key)
);

-- Clearing the effects of one kind bound to a head.
CREATE INDEX IF NOT EXISTS effect_head ON effect (thread_key, kind, head) WHERE head IS NOT NULL;

-- Retention sweeps delete old confirmed effects in batches by age.
CREATE INDEX IF NOT EXISTS effect_updated_at ON effect (updated_at);
