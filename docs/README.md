# Documentation

The documentation of Project Hail (HAIL: Human AI Loop). Hail is pre-alpha: most of these pages describe a design that is still being built.

## Start here

- [HISTORY.md](HISTORY.md): where the project started, what the earlier system taught us, and why Hail is a redesign.
- [architecture.md](architecture.md): components, data flow, stores, job lifecycle, invariants, trust model and extension points, as the contracts define them. Most of it is planned, not built.
- [concepts.md](concepts.md): the vocabulary (thread, head, round, consent, verdict, gate, notice and the rest).
- [observability.md](observability.md): the metric catalogue, label rules and exporters. Vendor-neutral; the instrumented modules are still being built.
- [faq.md](faq.md): short answers to common questions.
- [design-notes/failure-modes.md](design-notes/failure-modes.md): failure modes a bot of this kind must be designed for, and how Hail answers each.
- [roadmap.md](roadmap.md): what is planned for v0.1, v0.2 and v0.3, and the honest status of each item.

## Operating and configuring

These pages describe behaviour as designed. Each says which parts are on `main` and which are not.

- [deployment.md](deployment.md): topologies (a VM, containers, serverless ingest with container workers), the container image and the example manifests under [`../deploy/`](../deploy/README.md).
- [configuration.md](configuration.md): the configuration file, key by key.
- [coexistence.md](coexistence.md): sharing a forge with another bot, the ownership lease that keeps two Hail instances off one repository, and shadow mode for migration.
- [consent.md](consent.md): the consent policy and its modes (label, reviewer, command, branch).
- [checks.md](checks.md): how check results are read, required and reacted to.
- [merging.md](merging.md): merge preconditions, strategies, modes and base drift.
- [reviewers.md](reviewers.md): external reviewers and how a chain combines them.
- [runners.md](runners.md) and [open-models.md](open-models.md): agent runners, and running roles on self-hosted or open-weight models.
- [protocol.md](protocol.md): the structured result every agent role returns.
- [budgets.md](budgets.md) and [token-economy.md](token-economy.md): limits, what happens when one runs out, and how token use is kept down.
- [cleanup.md](cleanup.md): the resource ledger and the janitor.
- [secrets.md](secrets.md): where secrets come from and the least privilege each needs.
- [policy.md](policy.md): policy plugins.
- [hot-reload.md](hot-reload.md): replacing workers on a long-lived host without stopping running agents.
- Code hosts: [forges/gitlab.md](forges/gitlab.md), [forges/gitea.md](forges/gitea.md), [forges/azure-devops.md](forges/azure-devops.md), [forges/bitbucket.md](forges/bitbucket.md): what each experimental adapter was checked against.

## Security

- [threat-model.md](threat-model.md): what Hail protects, from whom, and what it does not defend against.
- [authorization.md](authorization.md): who may make Hail do work: roles, the permission matrix, command rules, forks, rate limits and the audit trail.
- [security-gate.md](security-gate.md): how Hail keeps secrets and known vulnerabilities out of the pull requests it drives.
- [supply-chain.md](supply-chain.md): the supply-chain rules, which of them CI enforces, and how to add a dependency.
- [../SECURITY.md](../SECURITY.md): how to report a vulnerability.

## For contributors and maintainers

- [decisions/](decisions/README.md): architecture decision records (ADRs), the durable record of why Hail is built the way it is.
- [memory/NOTES.md](memory/NOTES.md): the dated working log for maintainers and agents: current state, next steps, open questions.
- [../AGENTS.md](../AGENTS.md): the working rules for people and AI coding agents.
- [../CONTRIBUTING.md](../CONTRIBUTING.md): how to contribute.

An installation guide will be added with v0.1.
