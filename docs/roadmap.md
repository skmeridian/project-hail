# Roadmap

What Project Hail intends to build, in what order, and how far each part has got.

**Status: pre-alpha. Nothing is usable yet.** There are no dates. Versions are scopes, not promises.

## How to read this page

| Status      | Meaning                                                                              |
| ----------- | ------------------------------------------------------------------------------------ |
| Done        | Code and tests are on `main`, and the item needs nothing else to be what it says.    |
| In progress | Some code and tests are on `main`, and the item is incomplete. It may not be usable. |
| Not started | Designed, perhaps under way on a branch, with nothing on `main` beyond a contract.   |

Most of v0.1 is "In progress" in one particular way: the building block exists as a tested library, and nothing calls it yet. **Nothing is composed into a runnable worker:** the Postgres job store and the job handlers that tie the blocks together are not on `main`, and the command line has no command that starts anything. The "On `main`" column says which.

Statuses are as of 2026-12-24 and change only when code lands. This page is updated by hand and can lag; the working log in [memory/NOTES.md](memory/NOTES.md) is the more current record, and the code is the final one.

## Foundation

| Item                                                                 | Status | On `main`                                                      |
| -------------------------------------------------------------------- | ------ | -------------------------------------------------------------- |
| Repository layout, tooling, licence and community files              | Done   |                                                                |
| CI: lint, tests on three Node versions, unit tests on Windows, build | Done   | Also a supply-chain check and a secret scan                    |
| Decision records 0001 to 0007                                        | Done   |                                                                |
| Contracts for every module (`src/*/types.ts`)                        | Done   | Three revisions so far; they still change as reviews find gaps |

## v0.1: the loop on existing pull requests

Review, fix, optional external review and merge gate, for pull requests that already exist.

### Engine

| Item                                                                                         | Status      | On `main`                                                                                                                                                                                                    |
| -------------------------------------------------------------------------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Small pure helpers (thread key, markers, command tags, text quoting, redaction, durations)   | Done        | `src/util`                                                                                                                                                                                                   |
| Postgres schema and migrations                                                               | In progress | Migrations for the resource ledger, usage, breakers, preserved work, worker generations and authorization audit. None yet for deliveries, jobs, threads, effects, waits or verdicts, and no migration runner |
| Job queue: dedupe, claim, fenced leases, heartbeat, retry and backoff                        | In progress | The contract, the retry and backoff decisions, and an in-memory store that passes the shared conformance suite. No Postgres store                                                                            |
| One job in flight per pull request, proven with concurrent workers against a real Postgres   | Not started |                                                                                                                                                                                                              |
| Worker modes: loop, run-once, drain; workers claim only the kinds of job they can run        | In progress | The worker engine (claim loop, job runner, heartbeats, follow-up jobs, graceful shutdown), tested against the in-memory store. No command starts it and no handler is registered                             |
| Scheduled work as `hail tick`: reconcile, reap expired leases, sweeps                        | In progress | `hail tick` polls, reaps expired leases and applies database retention. Reconcile finds pull requests nobody works on. No sweep of the disk                                                                  |
| Typed configuration file with per-repository overrides; configuration from environment alone | In progress | Schema, loader (file or environment) and per-repository resolution. Nothing consumes it                                                                                                                      |
| Small audited set of runtime settings (pauses, concurrency, kill switch, dry run)            | Not started | Contract only                                                                                                                                                                                                |
| `hail` command line                                                                          | In progress | `--version` and `--help`, and pure mappers from configuration to module options that nothing calls                                                                                                           |

### Code hosts

| Item                                                                          | Status      | On `main`                                                                                                                                         |
| ----------------------------------------------------------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Code-host interface with declared capabilities, and an in-memory fake         | Done        |                                                                                                                                                   |
| Shared conformance tests that every adapter must pass                         | Done        | Run against the fake and the GitLab, Gitea and Azure DevOps adapters; not yet against Bitbucket                                                   |
| GitHub adapter (the reference adapter)                                        | In progress | Webhook source, authentication and read operations. No writes, review threads or merge queue, so no `CodeHost`; never run against a live instance |
| GitLab adapter (experimental until verified against a live instance)          | In progress | Reads, writes and webhooks, assembled; never run against a live instance                                                                          |
| Azure DevOps adapter (experimental until verified against a live instance)    | In progress | Reads, writes and webhooks, assembled; never run against a live instance                                                                          |
| Bitbucket Cloud adapter (experimental until verified against a live instance) | In progress | Reads, writes and webhooks, assembled; never run against a live workspace                                                                         |
| Gitea/Forgejo adapter (experimental until verified against a live instance)   | In progress | Reads, writes and webhooks, assembled; never run against a live instance                                                                          |
| Many repositories and several code hosts in one installation                  | In progress | Thread keys and configuration support it. No registry that builds the code hosts                                                                  |
| Stateless webhook ingest: verify over raw bytes, deduplicate, enqueue         | In progress | The ingest function and an HTTP server. No job store to enqueue into                                                                              |
| Polling ingest for installations that cannot receive webhooks                 | In progress | The comparison, event keys and a tick task. No Postgres cursor store, and nothing schedules the task                                              |
| Consent policies: label, reviewer, command, branch                            | In progress | The decisions and the fresh reader. No handler calls them                                                                                         |
| Authorization: roles, permission matrix, command rules, audit                 | In progress | `src/authz` as a library. Nothing calls it                                                                                                        |

### Agents

| Item                                                                                       | Status      | On `main`                                                                                         |
| ------------------------------------------------------------------------------------------ | ----------- | ------------------------------------------------------------------------------------------------- |
| Process host: cross-platform spawn, process-tree kill, watchdogs, transcripts              | In progress | Implemented, with the agent executor, environment policy and transcripts. No handler starts a run |
| Declarative adapters for agent command-line tools                                          | In progress | The interpreter and bundled specs; none verified against a live CLI                               |
| Per-runner authentication: signed-in subscription or API key                               | In progress | Environment planning for both modes                                                               |
| Direct runner for OpenAI-compatible and Anthropic model APIs, including self-hosted models | In progress | Single-shot and tool-loop modes; exercised only against scripted responses                        |
| Structured result protocol, validated per role, with one bounded repair turn               | In progress | Extraction, schemas, claim checks; the repair turn in the direct runner                           |
| Runner assignment per role, rotation and circuit breakers                                  | In progress | Decisions and the breaker store                                                                   |
| External reviewer adapters (comment pattern, native review, status check)                  | In progress | All three adapters, an agent reviewer, the registry and chain evaluation. No handler calls them   |
| Prompt templates                                                                           | In progress | Reviewer, fixer and resolver templates and the renderer                                           |

### The loop

| Item                                                                             | Status      | On `main`                                                                                                                                            |
| -------------------------------------------------------------------------------- | ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Event routing with consent and trusted-author checks                             | Not started | The checks exist; no router                                                                                                                          |
| Internal review bound to a commit; incremental re-review                         | Not started | Verdict acceptance and skip rules exist; no handler                                                                                                  |
| Fixer: agent commits locally, host verifies and pushes                           | Not started | Fix-claim checks, adoption of agent commits and the guarded push exist as libraries; no handler                                                      |
| External review step                                                             | Not started | Chain evaluation exists; no handler                                                                                                                  |
| Merge gate as ordered predicates over a fresh snapshot; merge with expected head | In progress | Gate predicates and their evaluation, merge preconditions, plan and executor, as libraries. No handler                                               |
| Approval carry across a clean, disjoint base merge                               | Not started | The carry decision and the reader of its facts exist in `src/workspace`; no handler                                                                  |
| Conflict resolution and branch update; lockfiles regenerated, never text-merged  | Not started | Host-side base merge, merge prediction and lockfile regeneration exist in `src/workspace`; no handler                                                |
| Notices: exactly one per stop that needs a person                                | In progress | Notice building and keys. Nothing posts                                                                                                              |
| Reconcile after lost webhooks                                                    | In progress | An hourly look for opted-in pull requests without a job, a wait or a notice, which plans them again; closings that were lost. Tested with fakes only |
| Outbound guard: secret redaction, length caps, defanging of model-written text   | In progress | Implemented. Nothing posts through it yet                                                                                                            |
| Secret and risky-change scanning of what is pushed and reviewed                  | In progress | `src/security`, with a vulnerability policy and gate predicates. No handler runs them                                                                |
| Policy plugins                                                                   | In progress | `src/policy` as a library. Not loaded from configuration                                                                                             |

### Operations

| Item                                                                             | Status      | On `main`                                                                                                                                                           |
| -------------------------------------------------------------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Workspaces: ephemeral per job, shared git object cache, host-side git operations | In progress | Workspaces, cache, git runner, base merge, the push policy and guarded push, preserved-work capture. No handler acquires one                                        |
| Resource ledger: register before create, release on every exit path              | In progress | Ledger, Postgres store and tracking helpers                                                                                                                         |
| Janitor (`hail gc`): orphan sweep, disk budget, retention, dry-run report        | In progress | Implemented as a library. No command                                                                                                                                |
| Usage ledger and `hail usage` report                                             | In progress | Ledger and store. No command                                                                                                                                        |
| Budgets per run, pull request, repository, runner and installation               | In progress | Decisions and the reservation ledger                                                                                                                                |
| Exhaustion policy: fail over, downgrade, pause, stop; interrupted work preserved | In progress | The policy, the preserved-work store and patch capture. No handler applies them                                                                                     |
| Secrets: one resolver, self-redacting values, audit                              | In progress | `src/secrets`. Not wired into configuration or the command line                                                                                                     |
| Metrics: registry, catalogue, exporters                                          | In progress | Registry, Prometheus, OTLP and StatsD exporters, log sinks, a tracer, status snapshot queries. Nothing records yet                                                  |
| Worker replacement on long-lived hosts (`hail supervise`)                        | In progress | Generation state machine, stores, the supervisor shell, triggers and health probe. No `hail supervise` command, and the worker loop does not consult the claim gate |
| Container image and documented topologies: VM, containers, serverless ingest     | In progress | Image, example manifests, Lambda and Functions wrappers. The commands they run do not exist yet                                                                     |
| User documentation: installation, configuration, operations                      | In progress | Configuration and operations pages, written ahead of the code. No installation guide                                                                                |

## v0.2: issue to pull request

A builder role turns an opted-in issue into a pull request, which then enters the v0.1 loop. [ADR 0008](decisions/0008-issue-to-pull-request-builder.md) proposes how; it is not accepted, and nothing is built.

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
- Swapping code inside a running worker, and policy compiled into the core. An upgrade is a new worker generation while the old one drains ([hot-reload.md](hot-reload.md)); organisation policy is a plugin ([policy.md](policy.md)). See [ADR 0006](decisions/0006-policy-plugins-and-supervised-reload.md) and [HISTORY.md](HISTORY.md).

## Open questions

Tracked in the working log: the distribution name of the package, a trademark check on the name, legal review of the commercial licence and the contributor agreement, and which serverless platforms can host which kinds of work.
