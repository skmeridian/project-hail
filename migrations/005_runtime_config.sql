-- runtime_config: the small set of settings that change while the system
-- runs. Every change writes a runtime_config_audit row in the same
-- transaction; there is no unaudited write path.
CREATE TABLE runtime_config (
  key        text        PRIMARY KEY CHECK (key <> ''),
  value      jsonb       NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE runtime_config_audit (
  id        bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  key       text        NOT NULL,
  actor     text        NOT NULL,
  at        timestamptz NOT NULL DEFAULT now(),
  old_value jsonb,
  new_value jsonb
);

CREATE INDEX runtime_config_audit_key ON runtime_config_audit (key, id DESC);
CREATE INDEX runtime_config_audit_at ON runtime_config_audit (at);
