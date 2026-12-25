# 0006. Policy plugins and supervised reload

- Status: Accepted
- Date: 2026-12-24

## Context

The first plan for Project Hail listed two things from the earlier internal system as not carried over: hot code reload, and policy compiled into the core (see [HISTORY.md](../HISTORY.md)). Both were dropped because of the form they took. Neither was dropped because the need had gone away.

- **Policy.** Every organisation has rules of its own: which paths need a second pair of eyes, when a change may skip a step, what a notice should say. In the earlier system those rules were written into the core, so the code served one organisation. Removing them without a replacement would leave operators with two bad options: live without their rules, or edit the core.
- **Reload.** A long-lived worker on a virtual machine has agents running for many minutes at a time. If an upgrade means stopping the worker, every upgrade either waits for a quiet moment that never comes or kills paid work. The earlier system answered this by replacing code inside the running process, which made it hard to know which code was live and which state had survived.

Nothing described here is built yet. This record states what the implementation must satisfy.

## Decision

### Policy is configuration and plugins, never compiled in

- Policy is a first-class, configurable part of Hail. Rules that belong to one organisation are supplied by the deployment.
- The extension point is a list of policy plugins named in the configuration. A plugin is a module that declares any of: gate predicates, review rules, risky-change rules, notice templates and rules that skip a model call.
- **Plugins are pure.** They are functions over a snapshot of the pull request and metadata about its diff. They receive no code-host client, no secrets and no way to perform IO.
- Plugins are loaded at start and validated: identifiers are unique, each predicate declares what an unreadable input means, and the order is deterministic. `hail policy list` shows what is loaded.
- **A plugin that throws blocks.** The result is a fail-closed stop with one notice, never a pass.
- **Plugins can add or tighten. They cannot remove or weaken a built-in invariant predicate:** consent, holds, a review bound to the head commit, and the secret check.

### Reload is a new worker generation under a supervisor

- Reload is optional and for virtual machines and other long-lived hosts only. It is not offered for serverless or run-to-completion container workers, where each invocation already starts from the current build.
- A small supervisor process, `hail supervise`, owns the worker. On a new build it starts a new worker generation. The trigger is a signal where the platform has one, the `hail reload` command, or a watched version file.
- The new generation must prove it is healthy before it takes work: migrations are compatible, the configuration is valid, and a self-test job passes.
- Only then is the old generation told to stop claiming. It finishes the jobs it holds and exits. **Running agents are not killed.**
- If the health check fails, the new generation is stopped and the old one keeps working, with one log event and one operator notice.
- Generations are recorded in Postgres, so `hail status` can show which is live and which is draining.
- **No module is swapped inside a running process.**

## Consequences

- Rules that a configuration file cannot express now have a defined place to live, so the core does not have to be edited to hold them.
- The plugin interface is a public contract. It has to stay small and stable, and changing it needs a superseding record.
- Plugins run inside the worker process and are trusted like configuration: an operator who installs one is trusted completely. Purity is enforced by what a plugin is handed, not by a sandbox.
- "Cannot weaken" must be enforced by how plugins are composed with the built-in predicates, and proven by a test.
- During a reload two generations run at once. This is safe only because claiming is already safe with many workers (fenced leases, one job in flight per pull request); the supervisor adds no new concurrency rule.
- Draining can take as long as the longest agent run. A reload is therefore not instant, and the supervisor must report a generation that has drained for too long without killing it silently.
- Stopping claims needs a signal the worker loop can observe on every platform, including Windows, which has no equivalent of the usual POSIX signals. A request recorded in the database covers that case.
- The supervisor is one more process to run and document (a service unit on Linux, a service wrapper on Windows). Deployments that do not want it lose nothing: start a new worker, stop the old one.
- The wording in `docs/HISTORY.md` and `docs/roadmap.md` changes from "not carried over" to "replaced".
