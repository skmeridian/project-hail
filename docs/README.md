# Documentation

The documentation of Project Hail (HAIL: Human AI Loop). Hail is pre-alpha: `hail worker` runs in shadow mode unless a repository says `mode: live`, and the whole loop has run live in tests alone. Hail has read pull requests of a real repository on GitHub in shadow mode, reviewed and fixed them with real sessions of Claude Code and Codex, and sent nothing. The write calls of the GitHub adapter were tried on 2026-12-26 by a developer script on a private repository made for that. On 2026-12-27 and 2026-12-28 a live worker reviewed, pushed fixes and answered review comments with a real session of Grok, on a private repository made for that, and published its own checks. On 2026-12-27 it also posted a notice and the answer to an `off`. Merging by Hail has not been tried on a real host. Many of these pages describe more than that, and say so. [status.md](status.md) says what is confirmed to work and on what evidence; [roadmap.md](roadmap.md) says what is planned.

## Start here

- [try-shadow-mode.md](try-shadow-mode.md): **your first trial**, from nothing to the first result on one machine. Hail writes nothing to GitHub.
- [setup.md](setup.md): **the permanent install**, from an empty Linux machine to a service that can go live on GitHub. The short trial stays on the page above.
- [setup-more.md](setup-more.md): platform and deployment variants for the permanent install.
- [HISTORY.md](HISTORY.md): where the project started, what the earlier system taught us, and why Hail is a redesign.
- [architecture.md](architecture.md): components, data flow, stores, job lifecycle, invariants, trust model and extension points, as the contracts define them. `hail worker` connects them.
- [concepts.md](concepts.md): the vocabulary (thread, head, round, consent, verdict, gate, notice and the rest).
- [metrics.md](metrics.md): how to look at Hail with Prometheus and Grafana, or with any OTLP receiver.
- [observability.md](observability.md): the metric catalogue, label rules and exporters. Vendor-neutral; not every module records yet.
- [faq.md](faq.md): short answers to common questions.
- [design-notes/failure-modes.md](design-notes/failure-modes.md): failure modes a bot of this kind must be designed for, and how Hail answers each.
- [status.md](status.md): **what is confirmed to work, and what is not**: an evidence level, the backing test or document and the known limits for every part of Hail. Read this before relying on anything.
- [roadmap.md](roadmap.md): what is planned for v0.1, v0.2 and v0.3, and the honest status of each item.

## Operating and configuring

These pages describe behaviour as designed. Each says which parts are on `main` and which are not.

- [recommendations.md](recommendations.md): how to set Hail up well, for people who have never run an agent loop, with starting configurations. Advice from experience.
- [ask-hail.md](ask-hail.md): `hail status`, the account that can only read, and the skill for your own AI assistant.
- [deployment.md](deployment.md): topologies (a VM, containers, serverless ingest with container workers), the container image and the example manifests under [`../deploy/`](../deploy/README.md).
- [configuration.md](configuration.md): the configuration file, key by key.
- [building.md](building.md): from an issue to a pull request: how to start one, answer a question, and stop it.
- [stages.md](stages.md): which stages a repository runs (internal review, external review, fixer, merge), and every combination of them.
- [coexistence.md](coexistence.md): sharing a forge with another bot, the ownership lease that keeps two Hail instances off one repository, and shadow mode for migration.
- [consent.md](consent.md): the consent policy and its modes (label, reviewer, command, branch).
- [checks.md](checks.md): how check results are read, required and reacted to.
- [merging.md](merging.md): merge preconditions, strategies, modes and base drift.
- [reviewers.md](reviewers.md): external reviewers: whether you want one, which exist, a quick and a full setup, and the reference for how they work inside.
- [runners.md](runners.md) and [open-models.md](open-models.md): agent runners, and running roles on self-hosted or open-weight models.
- [protocol.md](protocol.md): the structured result every agent role returns.
- [limits.md](limits.md): size limits and loop bounds: every limit, its default, its hard ceiling, what it does when reached and what a person can do.
- [budgets.md](budgets.md) and [token-economy.md](token-economy.md): limits, what happens when one runs out, and how token use is kept down.
- [cleanup.md](cleanup.md): the resource ledger and the janitor.
- [secrets.md](secrets.md): where secrets come from and the least privilege each needs.
- [rules.md](rules.md): the optional rules a repository can switch on, and how they differ from the hard invariants, limits and policy plugins.
- [policy.md](policy.md): policy plugins.
- [hot-reload.md](hot-reload.md): replacing workers on a long-lived host without stopping running agents.
- Code hosts: [forges/github.md](forges/github.md) (every call, its documentation, permissions and what was verified live), [forges/gitlab.md](forges/gitlab.md), [forges/gitea.md](forges/gitea.md), [forges/azure-devops.md](forges/azure-devops.md), [forges/bitbucket.md](forges/bitbucket.md): what each experimental adapter was checked against.

## Security

- [threat-model.md](threat-model.md): what Hail protects, from whom, and what it does not defend against.
- [authorization.md](authorization.md): who may make Hail do work: roles, the permission matrix, command rules, forks, rate limits and the audit trail.
- [security-gate.md](security-gate.md): how Hail keeps secrets and known vulnerabilities out of the pull requests it drives.
- [supply-chain.md](supply-chain.md): the supply-chain rules, which of them CI enforces, and how to add a dependency.
- [../SECURITY.md](../SECURITY.md): how to report a vulnerability.

## For contributors and maintainers

- [decisions/](decisions/README.md): architecture decision records (ADRs) 0001 to 0010, the durable record of why Hail is built the way it is.
- [live-check.md](live-check.md): the tool that tries every kind of write on the real GitHub, in a test repository made for nothing else.
- [memory/NOTES.md](memory/NOTES.md): the dated working log for maintainers and agents: current state, next steps, open questions.
- [../AGENTS.md](../AGENTS.md): the working rules for people and AI coding agents, with the module layout and what each module may import.
- [../src/README.md](../src/README.md): the source layout; each module directory has its own README with its status.
- [../migrations/README.md](../migrations/README.md): how migrations are named and which exist.
- [../prompts/README.md](../prompts/README.md): the prompt templates.
- [../examples/README.md](../examples/README.md): example configurations, reviewer definitions and policy plugins.
- [../test/README.md](../test/README.md): how the tests are organised.
- [../CONTRIBUTING.md](../CONTRIBUTING.md): how to contribute.

[setup.md](setup.md) is the installation guide. The units in `deploy/systemd` ran in an empty container with systemd, not on a real host. A transient systemd unit did run a shadow poll; it is not those files.
