# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Project foundation: repository layout, tooling, continuous integration, licence and community files, architecture decision records. No bot functionality yet.
- Deployment shapes: a container image (`Dockerfile`), example Compose, systemd and Kubernetes files under `deploy/`, AWS Lambda and Azure Functions wrappers for webhook ingest, a container health check, and `docs/deployment.md`. The commands the manifests run are not implemented yet.

[Unreleased]: https://github.com/skmeridian/project-hail/commits/main
