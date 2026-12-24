# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Project foundation: repository layout, tooling, continuous integration, licence and community files, architecture decision records. No bot functionality yet.
- Contracts for every module (`src/*/types.ts`): job queue with fenced leases, code-host interface with capabilities, agent runners with subscription and API-key authentication, external reviewers, gate predicates, result shapes and the framework-free webhook handler. Interfaces only; no implementation yet.
- Pure helpers in `src/util`: multi-forge thread keys, hidden markers, command tags, untrusted-text quoting, secret redaction, durations.
- `docs/architecture.md`.
- Worker engine in `src/core`: claim loop with `loop`, `once` and `drain` modes, capability-based claiming, concurrency caps read at run time with a separate lane for agent jobs, heartbeats on fenced leases, typed outcome mapping, retry budgets per `(thread, head, step)`, follow-up jobs recorded with the ending, graceful shutdown and a drain request. Runs against in-memory fakes; the Postgres store is not implemented yet.
- `TickTask` runner for `hail tick` with a `queue.reap` task, a JSON-lines logger that redacts every value, and a pure liveness assertion for reconciliation.
- Deployment shapes: a container image (`Dockerfile`), example Compose, systemd and Kubernetes files under `deploy/`, AWS Lambda and Azure Functions wrappers for webhook ingest, a container health check, and `docs/deployment.md`. The commands the manifests run are not implemented yet.

[Unreleased]: https://github.com/skmeridian/project-hail/commits/main
