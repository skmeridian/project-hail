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

## Using Hail

- [configuration.md](configuration.md): the reference for every setting of `hail.config.yaml`, with two checked examples under [`examples/`](../examples/README.md).

Installation and operations guides will be added with v0.1.
