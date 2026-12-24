# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Project foundation: repository layout, tooling, continuous integration, licence and community files, architecture decision records. No bot functionality yet.
- Observability foundation (`src/observability`): the `hail_*` metric catalogue, an in-process metrics registry with a label cardinality guard, and a framework-free Prometheus `/metrics` handler. Documented in `docs/observability.md`. Nothing records metrics yet.
- Contracts for every module (`src/*/types.ts`): job queue with fenced leases, code-host interface with capabilities, agent runners with subscription and API-key authentication, external reviewers, gate predicates, result shapes and the framework-free webhook handler. Interfaces only; no implementation yet.
- Pure helpers in `src/util`: multi-forge thread keys, hidden markers, command tags, untrusted-text quoting, secret redaction, durations.
- `docs/architecture.md`.
- Contracts, second revision (additive): effect states with a lease fence, lease tokens, transactional follow-up jobs on finish and on waits, an append-only verdict log with provenance, finding fingerprints, fix-claim verification outcomes, planned head and result file on agent runs, more facts on pull requests, comments, checks and mergeability, a `protected_branch` error kind, and new resource kinds.
- Invariants 20 to 28 ("Loop safety") in `AGENTS.md`, and `docs/design-notes/failure-modes.md`.
- Worker engine in `src/core`: claim loop with `loop`, `once` and `drain` modes, capability-based claiming, concurrency caps read at run time with a separate lane for agent jobs, heartbeats on fenced leases, typed outcome mapping, retry budgets per `(thread, head, step)`, follow-up jobs and the failure-notice job (`run.notice`, a new job kind) stored in the same transaction as the ending, graceful shutdown and a drain request. The worker refuses to start on a store without transactional follow-ups. Runs against the in-memory fake, which passes the shared job store conformance suite; the Postgres store is not implemented yet.
- `TickTask` runner for `hail tick` with a `queue.reap` task, a JSON-lines logger that redacts every value, and a pure liveness assertion for reconciliation.
- Deployment shapes: a container image (`Dockerfile`), example Compose, systemd and Kubernetes files under `deploy/`, AWS Lambda and Azure Functions wrappers for webhook ingest, a container health check, and `docs/deployment.md`. The commands the manifests run are not implemented yet.
- Configuration (`src/config`): a strict schema for `hail.config.yaml` covering several forges and repositories with per-repository overrides, consent modes, CLI and direct agents with subscription or API-key authentication, budgets and the exhaustion policy, workspace and cleanup, the security gate, checks and merge settings; loading from a file or entirely from the environment (`HAIL_CONFIG`, inline or base64). Nothing consumes it yet.
- Configuration reference (`docs/configuration.md`), example configurations (`examples/minimal.yaml`, `examples/full.yaml`) and a JSON Schema for editors (`schema/hail.config.schema.json`).

[Unreleased]: https://github.com/skmeridian/project-hail/commits/main
