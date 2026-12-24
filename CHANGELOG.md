# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Project foundation: repository layout, tooling, continuous integration, licence and community files, architecture decision records. No bot functionality yet.
- Contracts for every module (`src/*/types.ts`): job queue with fenced leases, code-host interface with capabilities, agent runners with subscription and API-key authentication, external reviewers, gate predicates, result shapes and the framework-free webhook handler. Interfaces only; no implementation yet.
- Pure helpers in `src/util`: multi-forge thread keys, hidden markers, command tags, untrusted-text quoting, secret redaction, durations.
- `docs/architecture.md`.
- Public documentation set: project history, concepts, threat model, FAQ and roadmap.
- Decision records 0006 (policy plugins and supervised reload) and 0007 (requirements R1 to R11). These record intent; none of it is implemented yet.

### Changed

- History and roadmap no longer list hot code reload and compiled-in policy as "not carried over". They are replaced, respectively, by supervised worker generations (optional, VM-only, `hail supervise`) and by configuration and policy plugins. Both are planned.
- Roadmap statuses brought in line with `main`, with new rows for checks and merges, security, secret handling and observability.

[Unreleased]: https://github.com/skmeridian/project-hail/commits/main
