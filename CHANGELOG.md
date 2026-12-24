# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Project foundation: repository layout, tooling, continuous integration, licence and community files, architecture decision records. No bot functionality yet.
- Contracts for every module (`src/*/types.ts`): job queue with fenced leases, code-host interface with capabilities, agent runners with subscription and API-key authentication, external reviewers, gate predicates, result shapes and the framework-free webhook handler. Interfaces only; no implementation yet.
- Pure helpers in `src/util`: multi-forge thread keys, hidden markers, command tags, untrusted-text quoting, secret redaction, durations.
- `docs/architecture.md`.
- Deployment shapes: a container image (`Dockerfile`), example Compose, systemd and Kubernetes files under `deploy/`, AWS Lambda and Azure Functions wrappers for webhook ingest, a container health check, and `docs/deployment.md`. The commands the manifests run are not implemented yet.
- Secret scanner (`src/security`): rule table with stable ids, diff and file scanning, base-branch allow-list, findings that never carry the matched value; `scripts/scan-secrets.ts` and a `secret-scan` CI job scan this repository with it.
- Security gate logic (`src/security`): pluggable vulnerability sources with a declarative audit-output mapping and presets for `pnpm audit`, `npm audit` and `osv-scanner`; an introduced-versus-pre-existing policy; risky-change path rules; the gate predicates `secrets-clean`, `vulns-within-policy` and `risky-changes-approved`. Not yet wired into a pipeline. See `docs/security-gate.md`.

[Unreleased]: https://github.com/skmeridian/project-hail/commits/main
