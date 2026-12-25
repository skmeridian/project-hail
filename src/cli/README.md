# cli

**Responsibility:** the `hail` command: argument parsing and composition of the other modules into processes (webhook server, worker, scheduler tick, janitor).

**Allowed dependencies:** any module under `src/`. Nothing imports from `cli`.

**Layout:** `run.ts` holds pure, unit-tested command logic; `main.ts` is the only file that touches `process`.

**`compose/`** holds the pure mappers from a loaded configuration to each module's options (`toAuthzOptions`, `toTrustPolicy`, `toConsentPolicy`, `toChecksConfig`, `toMergeConfig`, `toBudgetRules`, `toExhaustionConfig`, `toReviewStages`, `toJanitorPolicy`, `toRetentionDays`, `toRetryPolicy`, `toSecretDeclarations`, `toPolicyPlugins`). They live here, not in `src/config`, because they import the modules they map to and configuration may import only `src/util` and `src/secrets`. A mapper never resolves a login to an account id and never reads a secret.

Status: only `hail --version` and `hail --help` exist as commands. The mappers are tested against `examples/full.yaml` but nothing calls them yet. There is no mapper yet for the webhook server, the worker, runners, reviewers, the security gate, observability or the supervisor.
