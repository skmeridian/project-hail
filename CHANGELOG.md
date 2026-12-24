# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Project foundation: repository layout, tooling, continuous integration, licence and community files, architecture decision records. No bot functionality yet.
- Contracts for every module (`src/*/types.ts`): job queue with fenced leases, code-host interface with capabilities, agent runners with subscription and API-key authentication, external reviewers, gate predicates, result shapes and the framework-free webhook handler. Interfaces only; no implementation yet.
- Pure helpers in `src/util`: multi-forge thread keys, hidden markers, command tags, untrusted-text quoting, secret redaction, durations.
- `docs/architecture.md`.
- Observability foundation (`src/observability`): the `hail_*` metric catalogue, an in-process metrics registry with a label cardinality guard, and a framework-free Prometheus `/metrics` handler, OTLP/HTTP JSON and StatsD/DogStatsD exporters, a redacting JSON-lines logger with file and OTLP sinks, a minimal W3C trace-context tracer, read-only snapshot queries with the `hail status` text formatter, and an example Grafana dashboard and Prometheus alert rules under `deploy/observability/`. Documented in `docs/observability.md`. Nothing records metrics or spans yet, and the examples are untested against real backends.

[Unreleased]: https://github.com/skmeridian/project-hail/commits/main
