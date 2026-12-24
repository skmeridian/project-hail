# Project Hail

[![CI](https://github.com/skmeridian/project-hail/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/skmeridian/project-hail/actions/workflows/ci.yml)

**Project Hail is a self-hosted, vendor-neutral bot that drives pull requests through a loop of AI coding agents and human gates.**

HAIL stands for **Human AI Loop**. An AI reviewer reviews a pull request, an AI fixer answers the findings, an optional external reviewer gives a second opinion, and a merge gate merges only when explicit, checkable conditions hold. Humans opt each pull request in and can stop it at any time.

Think of it as Renovate or Prow, but the work is done by coding agents.

> [!WARNING]
> **Status: pre-alpha, under active construction. Nothing is usable yet.**
> This repository currently contains the project foundation: layout, tooling, CI, decisions and documentation. The bot itself has not been built. Everything below describes the design being implemented, not features you can run today.

## Contents

- [How the loop works](#how-the-loop-works)
- [Design principles](#design-principles)
- [Where it runs](#where-it-runs)
- [Planned support](#planned-support)
- [Roadmap](#roadmap)
- [Documentation](#documentation)
- [How Hail compares](#how-hail-compares)
- [Quick start](#quick-start)
- [Development](#development)
- [Contributing](#contributing)
- [Security](#security)
- [License](#license)

## How the loop works

Hail is webhook-driven. Events from the code host are verified, turned into jobs in a durable Postgres queue, and handled by workers. The process itself is ordinary code; a model is called only where judgment is needed.

```mermaid
flowchart TD
    open["Pull request opened or updated"] --> consent{"Human gate: opt-in label present<br/>and author on the allowlist?"}
    consent -- no --> idle["Hail does nothing"]
    consent -- yes --> review["AI reviewer reviews the head commit"]
    review --> verdict{"Posted hand-off,<br/>bound to the commit SHA"}
    verdict -- findings --> fixer["AI fixer answers the findings"]
    fixer --> push["Fixer pushes a new commit"]
    push --> review
    verdict -- pass --> ext{"External review configured?"}
    ext -- yes --> second["External reviewer gives a second opinion"]
    second -- findings --> fixer
    second -- pass --> gate
    ext -- no --> gate{"Merge gate: are all<br/>conditions met for this SHA?"}
    gate -- yes --> merge["Hail merges"]
    gate -- no --> stop["Stop and post one clear notice"]
    stop --> human["Human gate: a trusted person rules,<br/>fixes, or removes the hold"]
    human --> gate
```

The human gates:

- **Opt-in label.** Hail acts on a pull request only while it carries the opt-in label. Removing the label stops the loop.
- **Author allowlist.** Only pull requests from allowed authors are eligible.
- **Hold markers.** A hold marker posted by a trusted person blocks the merge until it is lifted.
- **Trusted rulings.** When the reviewer and the fixer disagree, or the loop stops, a trusted person decides. Rulings count only when they come from people on the trusted list.

The merge gate does not ask a model whether to merge. It checks conditions: a passing review bound to the current head commit, no open hold, no unresolved review threads, required checks green, consent still present.

## Design principles

These are the invariants the implementation is held to. They are restated as hard rules in [AGENTS.md](AGENTS.md).

**Humans stay in control**

- Humans opt in per pull request and can stop the loop at any time.
- Fail closed on consent, holds and review threads: if Hail cannot prove a condition holds, it behaves as if it does not.
- Every stop posts one clear notice saying what stopped and what a human can do next.

**Decisions are explicit and checkable**

- Verdicts come only from posted hand-offs, never inferred from prose, silence or exit codes.
- A review binds to a commit SHA. A new commit means the earlier verdict no longer applies.
- Every side effect is check-then-act and idempotent, so a retried or duplicated job cannot do something twice.

**Agents are contained**

- Untrusted text is data, never instructions. Pull request content is quoted to agents, not obeyed.
- Agents are credential-starved and never merge. The host process holds the code-host credentials and performs every privileged action.

**Deterministic process first, AI only for judgment**

- The workflow is coded. The host does everything mechanical: fetching, diffing, checking conditions, pushing, labelling, merging.
- A model is called only to review a diff, write a fix, or resolve a real conflict, and the call is skipped when a rule already decides.
- Agents are handed pre-computed context instead of spending tokens rediscovering it. Token usage is measured per pull request and budgets are enforced. Minimising token use is a design goal.

**It cleans up after itself**

- Every resource the bot creates (workspaces, temporary directories, transcripts, processes, containers, branches) is registered in a ledger before it is created and released when the job ends, whether it succeeded or failed.
- Workspaces are ephemeral per job by default.
- A janitor (`hail gc`) reaps anything whose owner is gone, sweeps orphans, and enforces a disk budget and data retention.

## Where it runs

Hail is designed to run on a virtual machine, in containers, or on serverless infrastructure. None of this is built yet; it is the shape the implementation follows.

| Part           | Design                                                                                                                                                       |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Webhook ingest | Stateless: verify, normalise, enqueue. Runs as a small HTTP server or wrapped as a serverless function (for example AWS Lambda or Azure Functions).          |
| Workers        | Claim leased jobs from the queue and supervise agents. Three modes: loop (long-running), run-once (one job, then exit) and drain (until the queue is empty). |
| Scheduler      | No in-process timers to lose. Periodic work is an idempotent `hail tick` job that any scheduler can trigger.                                                 |
| Janitor        | `hail gc` releases leaked resources and enforces disk and retention budgets.                                                                                 |
| State          | All state lives in Postgres. Local disk is only cache and scratch space, and can be lost at any time without losing work.                                    |

Linux, macOS and native Windows are all intended hosts for the worker; the unit tests run on Windows in CI from the first commit.

## Planned support

Everything in this table is **planned**. Nothing is implemented yet.

| Area                  | Target                                                                                                  | Status                                                       |
| --------------------- | ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| Code hosts            | GitHub                                                                                                  | Planned, first (the reference adapter)                       |
| Code hosts            | GitLab, Azure DevOps, Bitbucket, Gitea/Forgejo                                                          | Planned, experimental until verified against a live instance |
| Code hosts            | Many repositories across several code hosts in one installation                                         | Planned                                                      |
| Runners               | Vendor agent command-line tools                                                                         | Planned                                                      |
| Runners               | Any other agent command-line tool, through a declarative adapter                                        | Planned                                                      |
| Runners               | Direct runner for OpenAI-compatible endpoints, including self-hosted and open-weight models             | Planned                                                      |
| Runners               | Direct runner for the Anthropic API                                                                     | Planned                                                      |
| Runner authentication | A signed-in subscription or an API key, chosen per runner                                               | Planned                                                      |
| Budgets               | Limits on tokens, cost, runs and rounds, with an exhaustion policy: fail over, downgrade, pause or stop | Planned                                                      |
| External reviewers    | Pluggable adapters for second-opinion reviewers                                                         | Planned                                                      |
| Database              | Postgres 17 or newer                                                                                    | Planned                                                      |
| Runtime               | Node.js 22.14 or newer on Linux, macOS and Windows                                                      | CI runs 22, 24, 26                                           |

Code hosts sit behind a provider interface, and any runner can be configured per role (reviewer, fixer), so the reviewer and the fixer do not have to come from the same vendor. No model name is built into the code.

## Roadmap

| Version  | Scope                                                                                                          |
| -------- | -------------------------------------------------------------------------------------------------------------- |
| **v0.1** | The loop on existing pull requests: review, fix, optional external review, merge gate.                         |
| **v0.2** | Issue to pull request: a builder role that turns an opted-in issue into a pull request, which enters the loop. |
| **v0.3** | Orchestrator: queue ranking and a work-in-progress floor and ceiling.                                          |

There are no dates. The item-by-item status is in [docs/roadmap.md](docs/roadmap.md), and the working log in [docs/memory/NOTES.md](docs/memory/NOTES.md) shows the current state.

## Documentation

| Document                                     | What it covers                                                                      |
| -------------------------------------------- | ----------------------------------------------------------------------------------- |
| [docs/HISTORY.md](docs/HISTORY.md)           | Where the project started, what the earlier system taught us, and why it was built. |
| [docs/concepts.md](docs/concepts.md)         | The vocabulary: thread, head, round, consent, verdict, gate, notice and the rest.   |
| [docs/threat-model.md](docs/threat-model.md) | What Hail protects, from whom, and what it does not defend against.                 |
| [docs/faq.md](docs/faq.md)                   | Short answers to common questions.                                                  |
| [docs/roadmap.md](docs/roadmap.md)           | v0.1, v0.2 and v0.3, with the status of each item.                                  |
| [docs/decisions/](docs/decisions/README.md)  | Architecture decision records: why Hail is built the way it is.                     |
| [docs/README.md](docs/README.md)             | The full documentation index.                                                       |

These pages describe a design under construction. User documentation (installation, configuration, operations) will come with v0.1.

## How Hail compares

Hail describes a design that is not built yet; the other columns describe categories of existing tools in general terms. If you only need one of these things, a tool from that category is probably the better choice today.

| Category                           | What it typically does                                                               | Where Hail differs (by design)                                                                                     |
| ---------------------------------- | ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------ |
| Single-vendor pull request actions | Run one vendor's agent inside the code host's CI to review or change a pull request. | Vendor-neutral: any agent CLI per role. A durable queue and stored state instead of one-shot CI runs. Self-hosted. |
| Review-only bots                   | Post AI review comments; a person does everything after that.                        | Closes the loop: findings are answered by a fixer, re-reviewed, and gated.                                         |
| Merge-only bots and merge queues   | Merge when checks and approvals are in place.                                        | The merge gate is one stage; it also requires a review verdict bound to the head commit and no open hold.          |
| Desktop multi-agent orchestrators  | Run several agents in parallel on a developer's machine, driven interactively.       | Server-side and event-driven; works from pull requests and explicit human gates rather than a local session.       |

What those tools have and Hail does not: they exist, they are mature, and many need no infrastructure of your own.

## Quick start

**Coming with v0.1.** There is nothing to install or run yet. Watch the repository or the [changelog](CHANGELOG.md) for the first usable release.

## Development

Requirements: Node.js 22.14 or newer, [pnpm](https://pnpm.io/) through corepack (`corepack enable`), and Docker for the local Postgres.

```sh
pnpm install          # install dependencies
pnpm lint             # eslint
pnpm format:check     # prettier (use `pnpm format` to fix)
pnpm typecheck        # tsc, no emit
pnpm test             # unit tests (no database)
pnpm build            # compile to dist/

pnpm db:up            # start Postgres 17 on localhost:54329 (dev-only credentials)
pnpm test:db          # integration tests; skipped unless HAIL_TEST_DATABASE_URL is set
pnpm cli --help       # run the CLI from source
```

Copy `.env.example` to `.env` for local settings. The source layout and its dependency rules are described in [src/README.md](src/README.md); the reasons behind the design are in [docs/decisions/](docs/decisions/README.md).

## Contributing

Contributions are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) first: pull requests are accepted only with agreement to the [contributor licence agreement](CLA.md), and [AGENTS.md](AGENTS.md) holds the engineering rules for both people and AI coding agents. Everyone taking part is expected to follow the [Code of Conduct](CODE_OF_CONDUCT.md).

Questions and ideas belong in [GitHub Discussions](https://github.com/skmeridian/project-hail/discussions). See [SUPPORT.md](SUPPORT.md) and [GOVERNANCE.md](GOVERNANCE.md).

## Security

Please do not report vulnerabilities in public issues. Use [private vulnerability reporting](https://github.com/skmeridian/project-hail/security/advisories/new); see [SECURITY.md](SECURITY.md) for the policy and a summary of the threat model.

## License

Hail is **source-available**, not open source.

- It is licensed under the [PolyForm Small Business License 1.0.0](LICENSE). In short, use is free for companies with fewer than 100 people and less than USD 1,000,000 in prior-year revenue (2019 dollars, adjusted for inflation), and for individuals on the same terms.
- Any other organisation needs a commercial license from SK Meridian LLC. See [COMMERCIAL-LICENSE.md](COMMERCIAL-LICENSE.md).

That summary is not the license; the [LICENSE](LICENSE) text governs.

Copyright (c) 2026 SK Meridian LLC.
