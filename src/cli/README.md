# cli

**Responsibility:** the `hail` command: argument parsing and composition of the other modules into processes (webhook server, worker, scheduler tick, janitor).

**Allowed dependencies:** any module under `src/`. Nothing imports from `cli`.

**Layout:** `main.ts` is the only file that touches `process`: it hands the arguments, the environment, the file system and the output sinks to `runCli` in `run.ts`. `args.ts` is the argument parser (pure, no dependency). `commands.ts` holds the command type, the lookup and the help text; each command is one file under `commands/` and is listed in `COMMANDS` in `run.ts` in the pull request that makes it work, so help never names a command that does not exist.

**Exit codes:** 0 success, 1 the command ran and reports a failure, 2 usage error.

**Rules for a command:** it takes everything from its `CliContext` and never reads `process`; it never prints an option's value, an environment value or the text of an unexpected error (the parser echoes option names only, and `runCli` reports an unexpected failure by its kind).

**`compose/`** holds the pure mappers from a loaded configuration to each module's options (`toAuthzOptions`, `toTrustPolicy`, `toConsentPolicy`, `toChecksConfig`, `toMergeConfig`, `toBudgetRules`, `toExhaustionConfig`, `toReviewStages`, `toGateReviewConfig`, `toJanitorPolicy`, `toRetentionDays`, `toRetryPolicy`, `toSecretDeclarations`, `toPolicyPlugins`). They live here, not in `src/config`, because they import the modules they map to and configuration may import only `src/util` and `src/secrets`. A mapper never resolves a login to an account id and never reads a secret.

**Composition root (`compose/root.ts`):** `composeWorker(config, runtime, options)` builds the worker's whole graph and starts nothing until `run()`: `secrets.ts` (the secret resolver and the one redaction registry, which every log line passes through), `forges.ts` (the GitHub code host, always behind `guardWrites` with the mode read from `routeRepo` at each write; the unguarded host never leaves that function), `handlerDeps.ts` (the handler bundle: ownership read from the lease store on every call, settings from the loaded configuration, consent read fresh), then the handler registry and the core worker. `runtime.ts` is the `HostRuntime` seam: the environment, file system, network, clock, database driver and stop signals all arrive as values from `main.ts`. It refuses rather than degrade (`ComposeError`, which names settings and never a value): no `routing.instance_id`, no database URL, a database schema that is not exactly current (`assertSchemaCurrent`), a live repository (shadow mode only for now), an ownership lease that cannot be read, a failed workspace isolation check, a forge kind that is not composed.

**Stores.** Jobs, threads, waits, effects, holds, retry budgets, runtime settings, ownership, audit and command spend are the Postgres stores. Opt-in times, limit grants and command consent have none yet; `compose/unavailableStores.ts` stands in for them and fails closed (a read is "unreadable", a write throws), so nothing is ever kept in memory. `ComposeWorkerOptions.stores` lets a test pass working ones.

**Loop bound and agent steps.** The loop governor is one injected function (`ComposeWorkerOptions.loopGovernor`); the default, `interimGovernor.ts`, is the configured `review.max_rounds` over the rounds in the thread store, and it takes no counter from its caller. `unavailableAgentStep.ts` stands in for the agent-step ports: its settings are null, so nothing is run, and every other port rejects.

**Ownership.** `ownershipOf` in `handlerDeps.ts` is the one ownership decision; the handlers' `mayAct` and the worker's `preflight` (`ownedJobs.ts`) both ask it. A job for a repository this instance serves but does not hold right now is re-queued with its attempt refunded. `startChecks.ts` holds the refusals made before anything is claimed (schema currency, workspace isolation).

Not composed yet: the runner registry and agent steps, reviewers, the security gate, policy plugins, budgets, the janitor, tick tasks, the supervisor heartbeat, metric exporters and log sinks other than standard output, secret providers that need the network, a live permission lookup, and any forge but GitHub.

**Shared base (`compose/base.ts`):** the secrets, logger, guarded code hosts and schema-checked database that every composed command stands on. `compose/scheduled.ts` builds scheduled work on it; `hail poll --once` runs the polling pass (it takes no ownership lease, because it decides nothing and records each delivery once).

Status: `hail worker --mode loop|once|drain` and `hail poll --once` exist as described above. `hail --version`, `hail --help`, `hail config check [<file>] [--strict]` and `hail migrate [--schema <name>]` exist as commands. `hail migrate` reads the connection string from `HAIL_DATABASE_URL` and prints migration names and counts only; a failure is reported by error class and SQLSTATE, never by the driver's message. The mappers are tested against `examples/full.yaml`; the worker uses some of them. There is no mapper yet for the webhook server, runners, reviewers, the security gate, observability or the supervisor.
