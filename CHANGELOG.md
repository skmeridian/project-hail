# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed

- Gate: an external review is required when configuration says a reviewer chain exists (`externalReviewRequired`), never because a verdict is absent; with a chain configured, no verdict routes to the external review instead of passing.
- Gate: a review thread counts as answered only with a published reply from a known author; a thread resolved without one blocks (`threads-unanswered`). Outdated threads need no reply.
- Gate: every `park` and `wait` blocker carries `expiresAt` and becomes a refusal with one notice (`<reason>-expired`) past it, so a check that never reports or a reviewer that never answers no longer waits in silence.
- Gate: the check at the merge point evaluates the same predicate list the gate evaluated, policy predicates included (`createGate`, or the new `predicates` argument of `recheckAtMerge`); `recheckSubset` is removed.
- Gate: a security scan that did not complete, or is for another commit, is a bounded wait instead of an immediate refusal.
- Command tags: a tag inside text that renders as code is no longer read as a command. A closing code fence indented four or more columns does not close the block, an indented line is never a command, and tags inside list-item fences, multi-line inline code, continued quotes and HTML comments are ignored. **Behaviour change:** a tag indented four or more columns (or by a tab) used to count and no longer does.
- Container health check: the time limit is now a total deadline for the whole probe, so a peer that keeps sending bytes cannot hold the check open.
- Azure Functions ingest wrapper: a body sent without a declared length is read in chunks and cut off at the size cap instead of being buffered whole first.

### Added

- Project foundation: repository layout, tooling, continuous integration, licence and community files, architecture decision records. No bot functionality yet.
- Observability foundation (`src/observability`): the `hail_*` metric catalogue, an in-process metrics registry with a label cardinality guard, and a framework-free Prometheus `/metrics` handler, OTLP/HTTP JSON and StatsD/DogStatsD exporters, rotating-file and OTLP sinks for the core logger, and a minimal W3C trace-context tracer. Documented in `docs/observability.md`. Nothing records metrics or spans yet.
- Observability foundation (`src/observability`): the `hail_*` metric catalogue, an in-process metrics registry with a label cardinality guard, and a framework-free Prometheus `/metrics` handler. Documented in `docs/observability.md`. Nothing records metrics yet.
- Contracts for every module (`src/*/types.ts`): job queue with fenced leases, code-host interface with capabilities, agent runners with subscription and API-key authentication, external reviewers, gate predicates, result shapes and the framework-free webhook handler. Interfaces only; no implementation yet.
- Pure helpers in `src/util`: multi-forge thread keys, hidden markers, command tags, untrusted-text quoting, secret redaction, durations.
- `docs/architecture.md`.
- Contracts, second revision (additive): effect states with a lease fence, lease tokens, transactional follow-up jobs on finish and on waits, an append-only verdict log with provenance, finding fingerprints, fix-claim verification outcomes, planned head and result file on agent runs, more facts on pull requests, comments, checks and mergeability, a `protected_branch` error kind, and new resource kinds.
- Invariants 20 to 28 ("Loop safety") in `AGENTS.md`, and `docs/design-notes/failure-modes.md`.
- Deployment shapes: a container image (`Dockerfile`), example Compose, systemd and Kubernetes files under `deploy/`, AWS Lambda and Azure Functions wrappers for webhook ingest, a container health check, and `docs/deployment.md`. The commands the manifests run are not implemented yet.
- Configuration (`src/config`): a strict schema for `hail.config.yaml` covering several forges and repositories with per-repository overrides, consent modes, CLI and direct agents with subscription or API-key authentication, budgets and the exhaustion policy, workspace and cleanup, the security gate, checks and merge settings; loading from a file or entirely from the environment (`HAIL_CONFIG`, inline or base64). Nothing consumes it yet.
- Configuration reference (`docs/configuration.md`), example configurations (`examples/minimal.yaml`, `examples/full.yaml`) and a JSON Schema for editors (`schema/hail.config.schema.json`).
- Configuration, second part: a `secrets` section with `${secret:NAME}` references accepted wherever a secret reference is, `observability` (log sinks, a metrics exporter, traces), `policy.plugins`, `markers`, `merge.allow_emulated_head_guard`, a per-repository `mode` (`live`, `shadow`, `off`), `routing.owned_repos`, `supervisor`, and the `retry` and `approve` command words. Changed before any release: `forges.<id>.automation_logins` is now `foreign_bots`, and `commands.marker_namespace` and `commands.read_namespaces` are now `markers.prefix` and `markers.read_prefixes`.

### Changed

- Merge eligibility has one rule. `planMerge` no longer evaluates consent, holds, reviews, threads, checks, the security scans, mergeability, drafts, base drift or budgets itself; it takes the gate's result (`MergeFacts.eligibility`, from `universalGate` built with `gateConfigForMerge`) and keeps only the merge-specific conditions: the kill switch, merge windows, strategy and mode, the merge queue and a merge already made or requested. **Behaviour change:** refusals for the shared conditions now carry the gate's predicate ids, reason codes and stops (for example a `changes` review routes to the fixer instead of refusing, and a draft parks without a notice). The gate's `mergeable` predicate now applies the sync policy and no longer reads "base drift not known" as up to date when an up-to-date branch is required.
- Findings have one fingerprint: the protocol module's own fingerprint type and comparison are removed in favour of the contract's `FindingFingerprint` and `sameFinding`. `judgeFixClaim` returns the contract's `FixClaimCheck`.
- Contracts: a check result that names no commit is no longer counted as current for a head; the default job payload merge removes a field the newer payload sets to `null`, and `mergePayloadDroppingHeadBound` drops head-bound fields when the head changes; `fixRounds` counts fixer runs per head instead of distinct heads.

[Unreleased]: https://github.com/skmeridian/project-hail/commits/main
