Added: `hail worker --mode loop|once|drain` on a composition root (`composeWorker` in `src/cli/compose`): secrets, database, the Postgres job queue and the thread, wait, effect, hold, retry-budget, opt-in, limit-grant, command-consent, verdict and step stores, the GitHub code host behind the write guard, the repository ownership lease and the handler registry. **Shadow mode only for now:** a served repository with `mode: live` is refused at start. Only GitHub is composed; job kinds without a handler end ignored, or failed with a notice job. The command exits 1 when a job it ran ended failed.

Added: A worker refuses to start unless the database schema is exactly the one its build ships (the message names `hail migrate`) and unless it can read the repository ownership lease. A job for a repository another instance holds is put back in the queue with its attempt refunded, never consumed.

Added: `RepoMeta.stableId`, an optional read of the immutable repository id, implemented for GitHub. The ownership lease is keyed by it; a worker whose code-host adapter lacks it refuses to start.

Added: Configuration keys `routing.instance_id` (required to run a worker) and `routing.lease_ttl` for the repository ownership lease, `workspace.host_root` and `workspace.accept_detection_only` for the start-up check that agents cannot write the host root, and `forges.<id>.auth.read_token` (token auth: a read-only token used for every read and clone). A worker with the `agent` capability refuses to start when the isolation check fails.

Added: An end-to-end test (`test/e2e/shadowOnce.dbtest.ts`) runs a signed webhook through ingest and `worker --mode once` in shadow mode against Postgres and checks that the write is logged as `effect.would` and nothing is sent.
