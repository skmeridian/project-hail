# Roadmap

What Project Hail intends to build, in what order, and how far each part has got.

**Status: pre-alpha. Start with a [trial in shadow mode](try-shadow-mode.md).** There are no dates. Versions are scopes, not promises.

## How to read this page

| Status      | Meaning                                                                              |
| ----------- | ------------------------------------------------------------------------------------ |
| Done        | Code and tests are on `main`, and the item needs nothing else to be what it says.    |
| In progress | Some code and tests are on `main`, and the item is incomplete. It may not be usable. |
| Not started | Designed, perhaps under way on a branch, with nothing on `main` beyond a contract.   |

Most of v0.1 is "In progress" in one particular way: `hail worker` runs the whole loop, and **no worker has pushed a fix or merged on a real code host**. In live mode the whole loop has run in tests alone; on the real GitHub a worker posted reviews on one pull request, on 2026-12-27. The handler for push events is still a placeholder. Some building blocks are tested libraries that nothing calls yet. The "On `main`" column says which; [status.md](status.md) says what the evidence is.

Statuses of v0.1 are as of 2026-12-26, and those of v0.2 and v0.3 are as of 2026-12-28. They change only when code lands. This page is updated by hand and can lag; the working log in [memory/NOTES.md](memory/NOTES.md) is the more current record, and the code is the final one.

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

| Item                                                                                         | Status      | On `main`                                                                                                                                                                                              |
| -------------------------------------------------------------------------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Small pure helpers (thread key, markers, command tags, text quoting, redaction, durations)   | Done        | `src/util`                                                                                                                                                                                             |
| Postgres schema and migrations                                                               | In progress | The schema and the migration runner, `hail migrate` ([details](status.md#core-engine))                                                                                                                 |
| Job queue: dedupe, claim, fenced leases, heartbeat, retry and backoff                        | In progress | The Postgres job store, used by `hail worker` ([details](status.md#core-engine))                                                                                                                       |
| One job in flight per pull request, proven with concurrent workers against a real Postgres   | Done        | Enforced in the claim, tested with concurrent claimers on a real Postgres                                                                                                                              |
| Worker modes: loop, run-once, drain; workers claim only the kinds of job they can run        | In progress | The worker engine (claim loop, job runner, heartbeats, follow-up jobs, graceful shutdown), started by `hail worker`. All three modes run over Postgres in end-to-end tests, the loop only for its stop |
| Scheduled work as `hail tick`: reconcile, reap expired leases, sweeps                        | In progress | `hail tick` polls, reaps expired leases and applies database retention. Reconcile finds pull requests nobody works on. No sweep of the disk                                                            |
| Typed configuration file with per-repository overrides; configuration from environment alone | In progress | Schema, loader (file or environment) and per-repository resolution. `hail worker` uses it                                                                                                              |
| Small audited set of runtime settings (pauses, concurrency, kill switch, dry run)            | In progress | The stop for all merging (`hail kill-switch`) and the pauses of agents (`hail breaker`), both with an audit row. No command for concurrency or a dry run                                               |
| `hail` command line                                                                          | In progress | `hail worker` and the commands around it; [status.md](status.md#configuration-and-commands) lists which exist and which are only planned                                                               |

### Code hosts

| Item                                                                          | Status      | On `main`                                                                                                                                                                                                                                                                                                                     |
| ----------------------------------------------------------------------------- | ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Code-host interface with declared capabilities, and an in-memory fake         | Done        |                                                                                                                                                                                                                                                                                                                               |
| Shared conformance tests that every adapter must pass                         | Done        | Run against the fake, GitHub, GitLab, Gitea/Forgejo and Azure DevOps; not yet against Bitbucket                                                                                                                                                                                                                               |
| GitHub adapter (the reference adapter)                                        | In progress | Reads, writes, webhooks and sign-in, assembled. The write calls of the GitHub adapter were tried on 2026-12-26 by a developer script on a private repository made for that. On 2026-12-27 a worker posted reviews on one pull request on GitHub; no worker has pushed a fix or merged there ([details](status.md#code-hosts)) |
| GitLab adapter (experimental until verified against a live instance)          | In progress | Reads, writes and webhooks, assembled; never run against a live instance                                                                                                                                                                                                                                                      |
| Azure DevOps adapter (experimental until verified against a live instance)    | In progress | Reads, writes and webhooks, assembled; never run against a live instance                                                                                                                                                                                                                                                      |
| Bitbucket Cloud adapter (experimental until verified against a live instance) | In progress | Reads, writes and webhooks, assembled; never run against a live workspace                                                                                                                                                                                                                                                     |
| Gitea/Forgejo adapter (experimental until verified against a live instance)   | In progress | Reads, writes and webhooks, assembled; never run against a live instance                                                                                                                                                                                                                                                      |
| Many repositories and several code hosts in one installation                  | In progress | One worker serves many repositories. The worker composes the GitHub adapter only                                                                                                                                                                                                                                              |
| Stateless webhook ingest: verify over raw bytes, deduplicate, enqueue         | In progress | The ingest function and an HTTP server, run by `hail serve`. No real delivery received yet                                                                                                                                                                                                                                    |
| Polling ingest for installations that cannot receive webhooks                 | In progress | Run by the worker, `hail tick` and `hail poll --once`, with the cursor in Postgres. GitHub only                                                                                                                                                                                                                               |
| Consent policies: label, reviewer, command, branch                            | In progress | The decisions and the fresh reader, used by the worker                                                                                                                                                                                                                                                                        |
| Authorization: roles, permission matrix, command rules, audit                 | In progress | `src/authz`, used by the worker for every command                                                                                                                                                                                                                                                                             |

### Agents

| Item                                                                                                                         | Status      | On `main`                                                                                                                                                                                |
| ---------------------------------------------------------------------------------------------------------------------------- | ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Process host: cross-platform spawn, process-tree kill, watchdogs, transcripts                                                | In progress | Implemented, with the agent executor, environment policy and transcripts. The worker runs agents through it ([details](status.md#runners))                                               |
| Declarative adapters for agent command-line tools                                                                            | In progress | The interpreter and bundled specs. Which were run with a real CLI: [status page](status.md#runners)                                                                                      |
| Per-runner authentication: signed-in subscription or API key                                                                 | In progress | Environment planning for both modes. Only the signed-in subscription was tried with a real CLI                                                                                           |
| Direct runner for OpenAI-compatible and Anthropic model APIs, including self-hosted models                                   | In progress | Single-shot and tool-loop modes; exercised only against scripted responses                                                                                                               |
| Structured result protocol, validated per role, with one bounded repair turn                                                 | In progress | Extraction, schemas, claim checks, used by the review and fix handlers, with the repair turn                                                                                             |
| Runner assignment per role, rotation and circuit breakers                                                                    | In progress | Built from the configuration by the worker; a used-up allowance opens a pause                                                                                                            |
| External reviewer adapters (comment pattern, native review, status check)                                                    | In progress | The worker builds all three. Nothing launches the agent reviewer yet                                                                                                                     |
| Isolation of agents: another system user or a container, without the App's key, the database address and the other checkouts | Planned     | Agents run as the worker's user. A start for a `live` repository refuses agents that can read outside their checkout ([details](runners.md#what-an-agent-can-read-outside-its-checkout)) |
| Prompt templates                                                                                                             | In progress | Reviewer, fixer and resolver templates and the renderer. No handler uses the resolver template yet                                                                                       |

### The loop

| Item                                                                             | Status      | On `main`                                                                                                                                            |
| -------------------------------------------------------------------------------- | ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Event routing with consent and trusted-author checks                             | In progress | The router, run by the worker ([details](status.md#pipeline))                                                                                        |
| Internal review bound to a commit; incremental re-review                         | In progress | The handler, run by the worker in shadow mode ([details](status.md#pipeline))                                                                        |
| Fixer: agent commits locally, host verifies and pushes                           | In progress | The handler, run by the worker in shadow mode: a fix is made, checked and stored, never pushed ([details](status.md#pipeline))                       |
| External review step                                                             | In progress | The handler, run by the worker in shadow mode ([details](status.md#pipeline))                                                                        |
| Merge gate as ordered predicates over a fresh snapshot; merge with expected head | In progress | The gate and the merge step, run by the worker in shadow mode: it says what it would merge ([details](status.md#pipeline))                           |
| Approval carry across a clean, disjoint base merge                               | Not started | The carry decision and the reader of its facts exist in `src/workspace`; no handler                                                                  |
| Conflict resolution and branch update; lockfiles regenerated, never text-merged  | In progress | The worker updates a branch; an agent settles a conflict, and a command of the operator rebuilds a lockfile                                          |
| Notices: exactly one per stop that needs a person                                | In progress | Notice building, keys and the handler. In shadow mode a notice is logged, not posted                                                                 |
| Reconcile after lost webhooks                                                    | In progress | An hourly look for opted-in pull requests without a job, a wait or a notice, which plans them again; closings that were lost. Tested with fakes only |
| Outbound guard: secret redaction, length caps, defanging of model-written text   | In progress | Implemented, in the path of what the handlers post. In shadow mode nothing is posted                                                                 |
| Secret and risky-change scanning of what is pushed and reviewed                  | In progress | The worker scans each head for secrets and vulnerabilities before the gate passes ([details](status.md#security-gate))                               |
| Policy plugins                                                                   | In progress | `src/policy` with a rule catalogue the gate can use. Plugins are not loaded from configuration                                                       |

### Operations

| Item                                                                             | Status      | On `main`                                                                                                                                                                                                                                                                                                                                 |
| -------------------------------------------------------------------------------- | ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Workspaces: ephemeral per job, shared git object cache, host-side git operations | In progress | Used by the worker for reviews, fixes and scans. The write calls of the GitHub adapter were tried on 2026-12-26 by a developer script on a private repository made for that. On 2026-12-27 a worker posted reviews on one pull request on GitHub; no worker has pushed a fix or merged there ([details](status.md#other-building-blocks)) |
| Resource ledger: register before create, release on every exit path              | In progress | Ledger, Postgres store and tracking helpers, used by the worker                                                                                                                                                                                                                                                                           |
| Janitor (`hail gc`): orphan sweep, disk budget, retention, dry-run report        | In progress | Workers clean their own host and the database when that is due; `hail gc` does it on demand, with `--dry-run`. Branches are not cleaned                                                                                                                                                                                                   |
| Usage ledger and `hail usage` report                                             | In progress | Ledger and store, written by the worker. No `hail usage` command                                                                                                                                                                                                                                                                          |
| Budgets per run, pull request, repository, runner and installation               | In progress | Decisions and the reservation ledger, used by the review handler                                                                                                                                                                                                                                                                          |
| Exhaustion policy: fail over, downgrade, pause, stop; interrupted work preserved | In progress | The policy, pauses and stored patches of interrupted work (`hail patch`). Nothing applies a patch again, and a downgrade has no effect yet                                                                                                                                                                                                |
| Secrets: one resolver, self-redacting values, audit                              | In progress | `src/secrets`, used by every command. No `hail secrets` command                                                                                                                                                                                                                                                                           |
| Metrics: registry, catalogue, exporters                                          | In progress | Registry, Prometheus, OTLP and StatsD exporters, log sinks, a tracer, status snapshot queries. `observability.metrics` selects the exporter; few modules record yet                                                                                                                                                                       |
| Worker replacement on long-lived hosts (`hail supervise`)                        | In progress | Generation state machine, stores, the supervisor shell, triggers and health probe. No `hail supervise` command, and the worker loop does not consult the claim gate                                                                                                                                                                       |
| Container image and documented topologies: VM, containers, serverless ingest     | In progress | Image, example manifests, Lambda and Functions wrappers. No manifest was ever started ([details](status.md#deployment-shapes))                                                                                                                                                                                                            |
| User documentation: installation, configuration, operations                      | In progress | Configuration and operations pages, and [a guide to a trial](try-shadow-mode.md). No installation guide                                                                                                                                                                                                                                   |

## v0.2: issue to pull request

A builder turns an opted-in issue into a pull request, which then enters the v0.1 loop. [ADR 0008](decisions/0008-issue-to-pull-request-builder.md) is accepted. The pure rules are on `main` and nothing calls them. A website to look at issues and pull requests, to change checked settings and to change the order is planned, and so are the roles `plan` and `build`. None of that is built.

| Item                                     | Status      | On `main`                                                                                                                                              |
| ---------------------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Consent and trust rules for issues       | In progress | `mayBuild` in `src/pipeline/build`. Nothing calls it. Building is off until a repository switches it on.                                               |
| What Hail remembers about an issue       | In progress | `build_item` (migration 250) and `decidePullStart`. Nothing calls them.                                                                                |
| Reading issues, and the parts of a split | In progress | `issueSource` and `issueParts` for GitHub. `run.build-look` has no handler and the intake is off.                                                      |
| Order, the cap and the split             | In progress | `rankBuilds`, `mayStartNext`, `judgePlan`, `judgeBeforePush`, `judgeRun`, `concerns`, `judgeProof`, `mayClose` and `judgeAttempt`. Nothing calls them. |
| Builder role and its result protocol     | Not started | The roles `plan` and `build`, each with its own agent, model and effort, are planned. They are not roles yet.                                          |
| Pull request creation by the host        | Not started | Planned. The host does not create a pull request from an issue.                                                                                        |
| Budgets and notices for builder threads  | Not started | Planned. `build.attempts` and the split notice are settings nothing reads.                                                                             |
| Read-only status and a website           | Not started | Planned. One read-only source for issues and pull requests, and a website to look, to change checked settings and to change the order. Not built.      |

## v0.3: orchestrator

Deciding what to work on next across many pull requests and issues. The order of opted-in issues is a pure rule of the builder and nothing calls it. Ranking across repositories is not started.

| Item                                 | Status      | On `main`                                                                                          |
| ------------------------------------ | ----------- | -------------------------------------------------------------------------------------------------- |
| Queue ranking                        | In progress | `rankBuilds` orders opted-in issues. Nothing calls it. Ranking across repositories is not started. |
| Work-in-progress floor and ceiling   | In progress | `mayStartNext` allows one build at a time, up to `build.max_open_prs`. Nothing calls it.           |
| Reporting on what is queued, and why | Not started | A read-only status source and a website are planned. Not built.                                    |

## Not planned

- A hosted service. Hail is self-hosted.
- An IDE or desktop tool.
- A general workflow engine.
- A model or an agent of its own. Hail supervises agents and calls models that others build.
- Swapping code inside a running worker, and policy compiled into the core. An upgrade is a new worker generation while the old one drains ([hot-reload.md](hot-reload.md)); organisation policy is a plugin ([policy.md](policy.md)). See [ADR 0006](decisions/0006-policy-plugins-and-supervised-reload.md) and [HISTORY.md](HISTORY.md).

## Open questions

Tracked in the working log: the distribution name of the package, a trademark check on the name, legal review of the commercial licence and the contributor agreement, and which serverless platforms can host which kinds of work.
