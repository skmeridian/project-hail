# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed

- Command tags: a tag inside text that renders as code is no longer read as a command. A closing code fence indented four or more columns does not close the block, an indented line is never a command, and tags inside list-item fences, multi-line inline code, continued quotes and HTML comments are ignored. **Behaviour change:** a tag indented four or more columns (or by a tab) used to count and no longer does.
- Container health check: the time limit is now a total deadline for the whole probe, so a peer that keeps sending bytes cannot hold the check open.
- Azure Functions ingest wrapper: a body sent without a declared length is read in chunks and cut off at the size cap instead of being buffered whole first.

### Added

- Project foundation: repository layout, tooling, continuous integration, licence and community files, architecture decision records. No bot functionality yet.
- Observability foundation (`src/observability`): the `hail_*` metric catalogue, an in-process metrics registry with a label cardinality guard, and a framework-free Prometheus `/metrics` handler. Documented in `docs/observability.md`. Nothing records metrics yet.
- Contracts for every module (`src/*/types.ts`): job queue with fenced leases, code-host interface with capabilities, agent runners with subscription and API-key authentication, external reviewers, gate predicates, result shapes and the framework-free webhook handler. Interfaces only; no implementation yet.
- Pure helpers in `src/util`: multi-forge thread keys, hidden markers, command tags, untrusted-text quoting, secret redaction, durations.
- `docs/architecture.md`.
- Contracts, second revision (additive): effect states with a lease fence, lease tokens, transactional follow-up jobs on finish and on waits, an append-only verdict log with provenance, finding fingerprints, fix-claim verification outcomes, planned head and result file on agent runs, more facts on pull requests, comments, checks and mergeability, a `protected_branch` error kind, and new resource kinds.
- Invariants 20 to 28 ("Loop safety") in `AGENTS.md`, and `docs/design-notes/failure-modes.md`.
- Deployment shapes: a container image (`Dockerfile`), example Compose, systemd and Kubernetes files under `deploy/`, AWS Lambda and Azure Functions wrappers for webhook ingest, a container health check, and `docs/deployment.md`. The commands the manifests run are not implemented yet.
- Contracts, second revision (additive): effect states with a lease fence, lease tokens, transactional follow-up jobs on finish and on waits, an append-only verdict log with provenance, finding fingerprints, fix-claim verification outcomes, planned head and result file on agent runs, more facts on pull requests, comments, checks and mergeability, a `protected_branch` error kind, and new resource kinds.
- Invariants 20 to 28 ("Loop safety") in `AGENTS.md`, and `docs/design-notes/failure-modes.md`.
- Core store, part 1: the database boundary, the migration runner (`migrations/`, numeric order) and the Postgres job queue with token-fenced leases, one claimed job per thread enforced by the database, typed outcomes, follow-up jobs enqueued together with `finish`, per-kind payload merge, bounded refunded re-queues, enqueues that are applied at most once, a claim-time attempts cap and claim budget per thread, head and step (a job that kills its worker is stopped with a notice job instead of looping), and an in-memory fake that passes the same test suite.
- Core store, part 2: Postgres stores for thread state, the effect ledger (reserved, attempted, confirmed; fenced by the job lease), waits (every wait expires; resume and expiry enqueue the follow-up job atomically), runtime configuration with an audit trail, and retry budgets per thread, head and step, each with an in-memory fake that passes the same test suite.
- Configuration (`src/config`): a strict schema for `hail.config.yaml` covering several forges and repositories with per-repository overrides, consent modes, CLI and direct agents with subscription or API-key authentication, budgets and the exhaustion policy, workspace and cleanup, the security gate, checks and merge settings; loading from a file or entirely from the environment (`HAIL_CONFIG`, inline or base64). Nothing consumes it yet.
- Configuration reference (`docs/configuration.md`), example configurations (`examples/minimal.yaml`, `examples/full.yaml`) and a JSON Schema for editors (`schema/hail.config.schema.json`).

[Unreleased]: https://github.com/skmeridian/project-hail/commits/main
