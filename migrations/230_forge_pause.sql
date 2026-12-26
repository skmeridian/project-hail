-- forge_pause: until when an account sends nothing, or no writes, to a code
-- host after that refused a request because of a rate limit. All processes on
-- this database read it, so a refusal of one stops the others too.
-- forge is the base URL of the API, not the id from the configuration, which
-- two instances may choose differently. holder names an account or an
-- installation by its public ids; it holds no credential.
CREATE TABLE IF NOT EXISTS forge_pause (
  forge         text        NOT NULL CHECK (forge <> ''),
  holder        text        NOT NULL CHECK (holder <> ''),
  bucket        text        NOT NULL CHECK (bucket <> ''),
  scope         text        NOT NULL CHECK (scope IN ('primary', 'secondary')),
  blocked_until timestamptz NOT NULL,
  PRIMARY KEY (forge, holder, bucket)
);
