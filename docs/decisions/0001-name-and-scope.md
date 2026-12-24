# 0001. Name and scope

- Status: Accepted
- Date: 2026-12-24

## Context

The project needs a name, a one-sentence description, and a boundary, so that contributors can tell what belongs in it and in what order it will be built.

## Decision

**Name.** The project is called **Project Hail**, or **Hail** for short; the command, the package and the configuration file are `hail`. HAIL stands for **Human AI Loop**: the work moves around a loop of AI coding agents, and humans hold the gates. The repository is `skmeridian/project-hail`.

**What it is.** A self-hosted, configurable, vendor-neutral bot that drives pull requests through a loop of AI coding agents and human gates:

1. an AI reviewer reviews the pull request;
2. an AI fixer answers the findings;
3. an optional external reviewer gives a second opinion;
4. a merge gate merges only when explicit, checkable conditions hold.

It is webhook-driven with a durable Postgres job queue. Any agent CLI can be configured per role. GitHub is the first supported code host, behind a provider interface. Humans stay in the loop through explicit consent gates: an opt-in label per pull request, an author allowlist, hold markers, and rulings from trusted people.

Positioning: Renovate or Prow, but the work is done by coding agents.

**Roadmap.**

| Version | Scope                                                                            |
| ------- | -------------------------------------------------------------------------------- |
| v0.1    | Review, fix, optional external review and merge gate, on existing pull requests. |
| v0.2    | Issue to pull request: a builder role.                                           |
| v0.3    | Orchestrator: queue ranking and a work-in-progress floor and ceiling.            |

**Out of scope.** Hail is not a hosted service, not an IDE or desktop tool, not a general workflow engine, and not a model or an agent. It supervises agents that others build.

## Consequences

- v0.1 is deliberately narrow. Work that serves only v0.2 or v0.3 waits, except where a v0.1 contract would otherwise have to be broken later.
- "Vendor-neutral" is a constraint on design: no feature may depend on one agent vendor or one code host in the core.
- A trademark check on the name has not been done, and the bare package name is taken on the npm registry. Both are open questions tracked in the working log; the name may need a qualifier for distribution.
