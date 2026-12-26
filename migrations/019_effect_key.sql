-- Effects by key across threads: "did one of our agents push this commit",
-- asked for the commits of a pull request whichever pull request they were
-- pushed for.
CREATE INDEX IF NOT EXISTS effect_kind_key ON effect (kind, key);
