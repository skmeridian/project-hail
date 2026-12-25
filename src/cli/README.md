# cli

**Responsibility:** the `hail` command: argument parsing and composition of the other modules into processes (webhook server, worker, scheduler tick, janitor).

**Allowed dependencies:** any module under `src/`. Nothing imports from `cli`.

**Layout:** `main.ts` is the only file that touches `process`: it hands the arguments, the environment, the file system and the output sinks to `runCli` in `run.ts`. `args.ts` is the argument parser (pure, no dependency). `commands.ts` holds the command type, the lookup and the help text; each command is one file under `commands/` and is listed in `COMMANDS` in `run.ts` in the pull request that makes it work, so help never names a command that does not exist.

**Exit codes:** 0 success, 1 the command ran and reports a failure, 2 usage error.

**Rules for a command:** it takes everything from its `CliContext` and never reads `process`; it never prints an option's value, an environment value or the text of an unexpected error (the parser echoes option names only, and `runCli` reports an unexpected failure by its kind).

**`compose/`** holds the pure mappers from a loaded configuration to each module's options (`toAuthzOptions`, `toTrustPolicy`, `toConsentPolicy`, `toChecksConfig`, `toMergeConfig`, `toPushPolicy`, `toBudgetRules`, `toExhaustionConfig`, `toReviewStages`, `toLoopLimits`, `toGateReviewConfig`, `toJanitorPolicy`, `toRetentionDays`, `toRetryPolicy`, `toSecretDeclarations`, `toPolicyPlugins`). They live here, not in `src/config`, because they import the modules they map to and configuration may import only `src/util` and `src/secrets`. A mapper never resolves a login to an account id and never reads a secret.

`compose/checkouts.ts` joins the workspace module to the review and fix handlers' checkout ports (`composeCheckouts`). It asks for the push credential inside `push`, every time, and never at checkout time. Without a cross-process lock every checkout is ephemeral and fetched from the remote. Without an injected test runner no fix claim is verified.

`compose/agentStep.ts` builds everything the agent-step handlers need (`composeAgentStep`): the configured agents as runners (`runners.ts`), role settings (`agentSettings.ts`), the exhaustion policy (`exhaustion.ts`), fenced budget reservations, the process executor and the checkouts. It refuses to start when an agent's settings cannot be honoured, or when an agent would be given a code host's credential or a `HAIL_` variable. Only the review role is composed: reading the settings of an enabled fix role throws, so its jobs fail with a notice, and its checkouts reject. No breaker probes run, so a pause that waits for one ends at the probe's time. No command calls it yet.

Status: `hail --version`, `hail --help`, `hail config check [<file>] [--strict]` `hail migrate [--schema <name>]`, `hail breaker list` and `hail breaker clear <scope>` exist as commands. `hail migrate` reads the connection string from `HAIL_DATABASE_URL` and prints migration names and counts only; a failure is reported by error class and SQLSTATE, never by the driver's message. The mappers are tested against `examples/full.yaml` but nothing calls them yet. There is no mapper yet for the webhook server, the worker, runners, reviewers, the security gate, observability or the supervisor.
