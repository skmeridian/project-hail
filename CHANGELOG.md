# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Project foundation: repository layout, tooling, continuous integration, licence and community files, architecture decision records. No bot functionality yet.
- Secret scanner (`src/security`): rule table with stable ids, diff and file scanning, base-branch allow-list, findings that never carry the matched value; `scripts/scan-secrets.ts` and a `secret-scan` CI job scan this repository with it.

[Unreleased]: https://github.com/skmeridian/project-hail/commits/main
