# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Project foundation: repository layout, tooling, continuous integration, licence and community files, architecture decision records. No bot functionality yet.
- Contracts for every module (`src/*/types.ts`): job queue with fenced leases, code-host interface with capabilities, agent runners with subscription and API-key authentication, external reviewers, gate predicates, result shapes and the framework-free webhook handler. Interfaces only; no implementation yet.
- Pure helpers in `src/util`: multi-forge thread keys, hidden markers, command tags, untrusted-text quoting, secret redaction, durations.
- `docs/architecture.md`.
- Contracts, second revision (additive): effect states with a lease fence, lease tokens, transactional follow-up jobs on finish and on waits, an append-only verdict log with provenance, finding fingerprints, fix-claim verification outcomes, planned head and result file on agent runs, more facts on pull requests, comments, checks and mergeability, a `protected_branch` error kind, and new resource kinds.
- Invariants 20 to 28 ("Loop safety") in `AGENTS.md`, and `docs/design-notes/failure-modes.md`.
- Deployment shapes: a container image (`Dockerfile`), example Compose, systemd and Kubernetes files under `deploy/`, AWS Lambda and Azure Functions wrappers for webhook ingest, a container health check, and `docs/deployment.md`. The commands the manifests run are not implemented yet.
- Observability foundation (`src/observability`): the `hail_*` metric catalogue, an in-process metrics registry with a label cardinality guard, and a framework-free Prometheus `/metrics` handler, OTLP/HTTP JSON and StatsD/DogStatsD exporters, a redacting JSON-lines logger with file and OTLP sinks, and a minimal W3C trace-context tracer. Documented in `docs/observability.md`. Nothing records metrics or spans yet.

[Unreleased]: https://github.com/skmeridian/project-hail/commits/main
