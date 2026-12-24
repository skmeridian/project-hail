# Roadmap

What Project Hail intends to build, in what order, and how far each part has got.

**Status: pre-alpha. Nothing is usable yet.** There are no dates. Versions are scopes, not promises.

## How to read this page

| Status      | Meaning                                                                              |
| ----------- | ------------------------------------------------------------------------------------ |
| Done        | Code and tests are on `main`.                                                        |
| In progress | Some code and tests are on `main`, and the item is incomplete. It may not be usable. |
| Not started | Designed, perhaps under way on a branch, with nothing on `main` yet.                 |

Statuses are as of 2026-12-24 and change only when code lands. This page is updated by hand and can lag; the working log in [memory/NOTES.md](memory/NOTES.md) is the more current record, and the code is the final one.

## Foundation

| Item                                                                        | Status |
| --------------------------------------------------------------------------- | ------ |
| Repository layout, tooling, licence and community files                     | Done   |
| CI: lint, tests on three Node versions, unit tests on Windows, build        | Done   |
| Decision records 0001 to 0007                                               | Done   |
| Module contracts: interfaces and types for every module, no implementations | Done   |
| Architecture document                                                       | Done   |

## v0.1: the loop on existing pull requests

Review, fix, optional external review and merge gate, for pull requests that already exist.

### Engine

| Item                                                                                         | Status      |
| -------------------------------------------------------------------------------------------- | ----------- |
| Small pure helpers (thread key, markers, command tags, text quoting, redaction, durations)   | Done        |
| Postgres schema and migrations                                                               | Not started |
| Job queue: dedupe, claim, fenced leases, heartbeat, retry and backoff                        | Not started |
| One job in flight per pull request, proven with concurrent workers against a real Postgres   | Not started |
| Worker modes: loop, run-once, drain; workers claim only the kinds of job they can run        | Not started |
| Scheduled work as `hail tick`: reconcile, reap expired leases, sweeps                        | Not started |
| Typed configuration file with per-repository overrides; configuration from environment alone | Not started |
| Small audited set of runtime settings (pauses, concurrency, kill switch, dry run)            | Not started |
| `hail` command line                                                                          | In progress |

### Code hosts

| Item                                                                                        | Status      |
| ------------------------------------------------------------------------------------------- | ----------- |
| Code-host interface with declared capabilities (on `main`), and an in-memory fake (not yet) | In progress |
| Shared conformance tests that every adapter must pass                                       | Not started |
| GitHub adapter (the reference adapter)                                                      | Not started |
| GitLab adapter (experimental until verified against a live instance)                        | Not started |
| Azure DevOps adapter (experimental until verified against a live instance)                  | Not started |
| Bitbucket Cloud adapter (experimental until verified against a live instance)               | Not started |
| Gitea/Forgejo adapter (experimental until verified against a live instance)                 | Not started |
| Many repositories and several code hosts in one installation                                | Not started |
| Stateless webhook ingest: verify over raw bytes, deduplicate, enqueue                       | Not started |
| Polling ingest for installations that cannot receive webhooks                               | Not started |
| Consent policies: label, reviewer, command, branch                                          | Not started |

### Agents

| Item                                                                                       | Status      |
| ------------------------------------------------------------------------------------------ | ----------- |
| Process host: cross-platform spawn, process-tree kill, watchdogs, transcripts              | Not started |
| Declarative adapters for agent command-line tools                                          | Not started |
| Per-runner authentication: signed-in subscription or API key                               | Not started |
| Direct runner for OpenAI-compatible and Anthropic model APIs, including self-hosted models | Not started |
| Structured result protocol, validated per role, with one bounded repair turn               | Not started |
| Runner assignment per role, rotation and circuit breakers                                  | Not started |
| External reviewer adapters (comment pattern, native review, status check)                  | Not started |
| Prompt templates                                                                           | Not started |

### The loop

| Item                                                                             | Status      |
| -------------------------------------------------------------------------------- | ----------- |
| Event routing with consent and trusted-author checks                             | Not started |
| Internal review bound to a commit; incremental re-review                         | Not started |
| Fixer: agent commits locally, host verifies and pushes                           | Not started |
| External review step                                                             | Not started |
| Merge gate as ordered predicates over a fresh snapshot; merge with expected head | Not started |
| Approval carry across a clean, disjoint base merge                               | Not started |
| Conflict resolution and branch update; lockfiles regenerated, never text-merged  | Not started |
| Notices: exactly one per stop                                                    | Not started |
| Reconcile after lost webhooks                                                    | Not started |
| Policy plugins: deployment-supplied rules that add or tighten, never weaken      | Not started |
| Outbound guard: secret redaction, length caps, defanging of model-written text   | Not started |

### Checks and merges

| Item                                                                                               | Status      |
| -------------------------------------------------------------------------------------------------- | ----------- |
| Typed checks model: required set, a verdict per head commit, a missing check is not a pass         | Not started |
| Coded reactions to checks: wait with a deadline, bounded re-run, trimmed failure log for the fixer | Not started |
| Hail's own status on the pull request, so branch protection can require it                         | Not started |
| Merge strategies and modes: direct, native auto-merge, merge queue, manual, dry run                | Not started |
| Merge verified by re-reading; merge windows, freezes and a kill switch                             | Not started |

### Security

| Item                                                                                                   | Status      |
| ------------------------------------------------------------------------------------------------------ | ----------- |
| Secret scan of every diff before the host pushes it, and of every head it reviews                      | Not started |
| Vulnerability check from pluggable sources; blocks on what the pull request introduces                 | Not started |
| Risky-change rules by path class                                                                       | Not started |
| One secret resolver: environment, file, command and secret-manager providers; rotation without restart | Not started |
| `hail secrets check` and `hail secrets audit`, reporting names and sources, never values               | Not started |

### Operations

| Item                                                                                                      | Status      |
| --------------------------------------------------------------------------------------------------------- | ----------- |
| Workspaces: ephemeral per job, shared git object cache, host-side git operations                          | Not started |
| Resource ledger: register before create, release on every exit path                                       | Not started |
| Janitor (`hail gc`): orphan sweep, disk budget, retention, dry-run report                                 | Not started |
| Usage ledger and `hail usage` report                                                                      | Not started |
| Budgets per run, pull request, repository, runner and installation                                        | Not started |
| Exhaustion policy: fail over, downgrade, pause, stop; interrupted work preserved                          | Not started |
| Container image and documented topologies: VM, containers, serverless ingest                              | Not started |
| Supervised worker generations for VMs (`hail supervise`, optional): reload without killing running agents | Not started |
| Structured logs to stdout with optional sinks                                                             | Not started |
| Metrics registry with Prometheus, OTLP and StatsD exporters; `hail status` for no metrics stack           | Not started |
| Optional traces; example dashboard and alert rules                                                        | Not started |
| User documentation: installation, configuration, operations                                               | Not started |

## v0.2: issue to pull request

A builder role turns an opted-in issue into a pull request, which then enters the v0.1 loop.

| Item                                    | Status      |
| --------------------------------------- | ----------- |
| Consent and trust rules for issues      | Not started |
| Builder role and its result protocol    | Not started |
| Pull request creation by the host       | Not started |
| Budgets and notices for builder threads | Not started |

## v0.3: orchestrator

Deciding what to work on next across many pull requests and issues.

| Item                                 | Status      |
| ------------------------------------ | ----------- |
| Queue ranking                        | Not started |
| Work-in-progress floor and ceiling   | Not started |
| Reporting on what is queued, and why | Not started |

## Not planned

- A hosted service. Hail is self-hosted.
- An IDE or desktop tool.
- A general workflow engine.
- A model or an agent of its own. Hail supervises agents and calls models that others build.
- Swapping code inside a running worker. Hot code reload inside a running worker was replaced by supervised worker generations (optional, VM-only: `hail supervise`), listed above under Operations.
- Rules for one organisation written into the core. Organisation-specific policy compiled into the code was replaced by configuration and policy plugins, listed above under The loop. See [ADR 0006](decisions/0006-policy-plugins-and-supervised-reload.md).

## Open questions

Tracked in the working log: the distribution name of the package, a trademark check on the name, legal review of the commercial licence and the contributor agreement, and which serverless platforms can host which kinds of work.
