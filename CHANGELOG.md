# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed

- Label consent: a consent label counts only when the code host says who applied it and that account may opt a pull request in now (never the bot itself). An unreadable answer is no consent. New `ConsentGrant` type, `EditHistory.labelAppliedBy`, `Actor.id`, consent reason `granter-untrusted`. **Behaviour change:** the consent reader needs `labelAppliedBy`; without it `label` consent grants nothing, and no adapter implements it yet.
- Command tags: a tag inside text that renders as code is no longer read as a command. A closing code fence indented four or more columns does not close the block, an indented line is never a command, and tags inside list-item fences, multi-line inline code, continued quotes and HTML comments are ignored. **Behaviour change:** a tag indented four or more columns (or by a tab) used to count and no longer does.
- Trust: command reading and `Spec:` line reading now use the same scanner as command tags, so a tag or a `Spec:` line inside an HTML comment, an indented code block, a multi-line code span or a fenced block in a list is never an instruction. **Behaviour change:** a `Spec:` line indented four or more columns no longer counts. Hold and evidence markers are still read from every line outside a fenced block or a quote.
- Container health check: the time limit is now a total deadline for the whole probe, so a peer that keeps sending bytes cannot hold the check open.
- Azure Functions ingest wrapper: a body sent without a declared length is read in chunks and cut off at the size cap instead of being buffered whole first.

### Added

- Project foundation: repository layout, tooling, continuous integration, licence and community files, architecture decision records. No bot functionality yet.
- Observability foundation (`src/observability`): the `hail_*` metric catalogue, an in-process metrics registry with a label cardinality guard, and a framework-free Prometheus `/metrics` handler, OTLP/HTTP JSON and StatsD/DogStatsD exporters, rotating-file and OTLP sinks for the core logger, a minimal W3C trace-context tracer, read-only snapshot queries with the `hail status` text formatter, and an example Grafana dashboard and Prometheus alert rules under `deploy/observability/`. Documented in `docs/observability.md`. Nothing records metrics or spans yet, and the examples are untested against real backends.
- Observability foundation (`src/observability`): the `hail_*` metric catalogue, an in-process metrics registry with a label cardinality guard, and a framework-free Prometheus `/metrics` handler, OTLP/HTTP JSON and StatsD/DogStatsD exporters, rotating-file and OTLP sinks for the core logger, and a minimal W3C trace-context tracer. Documented in `docs/observability.md`. Nothing records metrics or spans yet.
- Observability foundation (`src/observability`): the `hail_*` metric catalogue, an in-process metrics registry with a label cardinality guard, and a framework-free Prometheus `/metrics` handler. Documented in `docs/observability.md`. Nothing records metrics yet.
- Contracts for every module (`src/*/types.ts`): job queue with fenced leases, code-host interface with capabilities, agent runners with subscription and API-key authentication, external reviewers, gate predicates, result shapes and the framework-free webhook handler. Interfaces only; no implementation yet.
- Pure helpers in `src/util`: multi-forge thread keys, hidden markers, command tags, untrusted-text quoting, secret redaction, durations.
- `docs/architecture.md`.
- Public documentation set: project history, concepts, threat model, FAQ and roadmap.
- Decision records 0006 (policy plugins and supervised reload) and 0007 (requirements R1 to R11). These record intent; none of it is implemented yet.

### Changed

- History and roadmap no longer list hot code reload and compiled-in policy as "not carried over". They are replaced, respectively, by supervised worker generations (optional, VM-only, `hail supervise`) and by configuration and policy plugins. Both are planned.
- Roadmap statuses brought in line with `main`, with new rows for checks and merges, security, secret handling and observability.
- Contracts, second revision (additive): effect states with a lease fence, lease tokens, transactional follow-up jobs on finish and on waits, an append-only verdict log with provenance, finding fingerprints, fix-claim verification outcomes, planned head and result file on agent runs, more facts on pull requests, comments, checks and mergeability, a `protected_branch` error kind, and new resource kinds.
- Invariants 20 to 28 ("Loop safety") in `AGENTS.md`, and `docs/design-notes/failure-modes.md`.
- Deployment shapes: a container image (`Dockerfile`), example Compose, systemd and Kubernetes files under `deploy/`, AWS Lambda and Azure Functions wrappers for webhook ingest, a container health check, and `docs/deployment.md`. The commands the manifests run are not implemented yet.
- Configuration (`src/config`): a strict schema for `hail.config.yaml` covering several forges and repositories with per-repository overrides, consent modes, CLI and direct agents with subscription or API-key authentication, budgets and the exhaustion policy, workspace and cleanup, the security gate, checks and merge settings; loading from a file or entirely from the environment (`HAIL_CONFIG`, inline or base64). Nothing consumes it yet.
- Configuration reference (`docs/configuration.md`), example configurations (`examples/minimal.yaml`, `examples/full.yaml`) and a JSON Schema for editors (`schema/hail.config.schema.json`).
- Configuration, second part: a `secrets` section with `${secret:NAME}` references accepted wherever a secret reference is, `observability` (log sinks, a metrics exporter, traces), `policy.plugins`, `markers`, `merge.allow_emulated_head_guard`, a per-repository `mode` (`live`, `shadow`, `off`), `routing.owned_repos`, `supervisor`, and the `retry` and `approve` command words. Changed before any release: `forges.<id>.automation_logins` is now `foreign_bots`, and `commands.marker_namespace` and `commands.read_namespaces` are now `markers.prefix` and `markers.read_prefixes`.
- Configuration: a per-repository `authz` section (roles from explicit logins, forge teams and the forge's permission levels; a permission matrix with safe defaults; fork policy; command rate limits). `trust.maintainers` and `trust.command_authors` remain as shorthand and are folded into the roles. A repository now needs at least one source of maintainers, which no longer has to be `trust.maintainers`. **Accounts are stable ids:** `trust.maintainers`, `trust.command_authors`, `authz.roles.<role>.users`, `authz.blocked` and `forges.<id>.foreign_bots` take the forge's account id, or `{ id, login }` with the login for display only; a bare login is refused. `forges.<id>.bot_id` names the bot account. Also `budgets.unpriced_reservation_usd`.
- `checkConfig`, the logic of `hail config check`: refuses unknown keys, reports every problem and warning, and lists the effective value of every setting per repository without showing secret-like values. The command is not wired into the CLI yet. A `pnpm schema:write` script regenerates the JSON Schema, and the examples use declared secrets. `reviewers.<id>.logins` is now `reviewers.<id>.accounts` and takes stable account ids like every other trusted account; a bare login is refused.

### Changed

- Events: every `comment` job carries `commandKey`, one effect key per comment id shared by webhook and polling ingest, so a command runs once however the comment arrived; event payloads carry `authorId`, and the self-event guard compares account ids first and logins without the `[bot]` suffix otherwise.
- Contracts, third revision. **Breaking for implementers and callers:** `Reviews.approve` requires `expectedHead`; `ThreadStore.setHead` is compare-and-set (takes the expected previous head, returns whether it applied); `WaitStore.resume` takes the current head and drops waits decided on another; `JobStore.reapDeadHolders` takes the host's exact worker ids instead of a prefix; `CiPipelines.rerun` moved to the separate write capability `CodeHost.ciReruns`; a `head_moved` error now classifies as `replan` (a new retry class and error disposition) instead of fatal.
- Contracts, third revision, additive: `HoldStore` (durable merge holds), `JobStore.reap` can also reap on work inactivity, `Readable` keeps a rate limit's reset time, `checkReviewerChain` validates a quorum, `RepoRef.id` and thread re-keying on rename, slug case folding per code host, `webhookAuthenticatesBody` and `checkWebhookAuth`, and payload `author`/`body` marked as hints with a test that keeps decision code from reading them.
- Contracts: a check result that names no commit is no longer counted as current for a head; the default job payload merge removes a field the newer payload sets to `null`, and `mergePayloadDroppingHeadBound` drops head-bound fields when the head changes; `fixRounds` counts fixer runs per head instead of distinct heads.
- Checks: a required check must name its producer id and is satisfied only by that producer; results with no producer id are never collapsed; a result that names no commit is stale; `checks.ignore` never drops a check the code host requires. `fixRounds` takes the fixer runs per head as a required argument.
- Merge planning: a parked wait on checks or external reviewers carries an expiry and the notice posted at that expiry; a transient unreadable fact is a retry; a missing merge-queue entry is unknown until the pull request was read again and the entry was missing twice in a row; an unknown merge outcome is no longer retried automatically; whether external review is required comes from configuration; `mergeEligibility` is the one eligibility rule and is exported from `src/pipeline/types.ts`.

[Unreleased]: https://github.com/skmeridian/project-hail/commits/main
