-- agent_run.account: the vendor sign-in a run uses, so that the runs of one
-- sign-in can be counted and limited. A name from the configuration
-- (`name:<account>`) or the sign-in directory's variable (`dir:<NAME>`), never
-- a path or a credential. NULL: a run without a shared sign-in, and every run
-- recorded before this column existed.
ALTER TABLE agent_run ADD COLUMN IF NOT EXISTS account text CHECK (account <> '');
