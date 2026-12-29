# History: where we started and why we built this

Project Hail (HAIL: Human AI Loop) is a redesign, not a first attempt. This page says where it came from, what the earlier system taught us, and why the result is a new codebase instead of a release of the old one.

**Status today: pre-alpha.** Hail can only be [tried in shadow mode](try-shadow-mode.md). This page describes history and intent; the [roadmap](roadmap.md) says what exists.

## Where it started

In mid-2026 SK Meridian LLC built an internal bot to keep pull requests moving on its own software with AI coding agents. The idea was simple: one agent reviews a pull request, another agent fixes what the review found, an outside reviewer gives a second opinion, and a gate merges when the conditions are met. People decide which pull requests the bot may touch, and can stop it.

The first version was small: a webhook receiver, a job queue in Postgres, and a loop that started an agent command-line tool for each job. It was rewritten once from scratch when the first design ran out of room.

## What it grew into

The bot was used every day, in production, for months. Over that time it grew to roughly fifty thousand lines of TypeScript, a few hundred test files, about thirty kinds of job, adapters for three agent command-line tools, a builder that turned issues into pull requests, and an orchestrator that decided what to work on next.

Most of that growth was reaction. Something went wrong, a rule was added so it could not go wrong the same way again, and a test was added to hold the rule. That is a good way to learn what a system like this needs. It is a poor way to arrive at a clean design.

## What worked, and is kept

These ideas survived months of daily use and are carried into Hail unchanged in spirit:

- **Webhook-driven, with a durable job queue.** Events become rows before anything acts on them. A restart loses nothing that was accepted.
- **One job in flight per pull request.** Two agents never work on the same pull request at the same time.
- **Explicit human consent.** A pull request is worked on only when a person has opted it in and its author is trusted. Removing consent stops the work.
- **A review binds to a commit.** A verdict applies to the commit it names and to nothing else.
- **Never infer a verdict.** If there is no parseable, posted result, the step did not happen. Silence, prose and exit codes are not verdicts.
- **Check-then-act idempotency.** Every side effect re-reads the fact it depends on and is harmless when repeated.
- **One notice per stop.** When the bot stops, it says so once, with the reason and what a person can do.
- **Agents cannot merge.** The host merges, after checking conditions. No model is asked whether to merge.
- **Reconcile after lost webhooks.** Deliveries go missing. A periodic pass compares the code host with what the bot believes and repairs the difference.

## What hurt

These are the reasons Hail is a redesign and not a cleaned-up release of the earlier code.

- **Pull request state lived in comments and markers.** The bot worked out what it believed by re-reading what it had posted. After every gap (a restart, a lost delivery, an edited comment) that state had to be derived again, and each derivation was a place for a mistake.
- **All code-host access went through a command-line subprocess.** Every call started a process, and errors were recognised by reading their text. It was slow, hard to fake in tests, and broke when wording changed.
- **A worker restart killed every running agent.** Agents were children of the worker loop. Deploying a fix threw away the work in progress, including work that had already been paid for.
- **Configuration sprawled.** Behaviour was controlled by well over a hundred runtime keys, loosely typed, with interactions nobody could hold in their head.
- **Organisation-specific rules were compiled in.** Policy that belonged to one team was written into the core, so the code could not be used anywhere else without editing it.
- **Vendor wording was parsed in the core.** The core recognised specific phrases printed by specific agent tools. Each tool update was a possible outage.
- **The claim logic was only safe with a single worker.** Running a second worker for capacity or resilience was not an option.
- **It did not clean up after itself.** This was the biggest operational pain. Workspaces, temporary clones, stray processes and logs accumulated until the host's disk was full, and cleanup depended on jobs ending normally.
- **It spent more tokens than it needed to.** Agents were doing work the host could have done mechanically: finding the diff, merging the base branch, working out what had changed since the last review.

## The immediate trigger

The last item above is what started this project.

Moving the mechanical work out of the agents and into the coded bot process cut the team's token usage drastically. Steps that had been prompts became functions. Agents were called only where judgment was needed and were handed the context they needed, so they stopped exploring to find it.

The saving was large enough that there was an unused allowance left over, which would otherwise have expired. That surplus was spent building Hail, by AI agents working in parallel under human direction.

So the project is two things at once: a product of the token savings, and a demonstration of the idea that produced them.

## The decision

On 2026-12-24 the decision was made to build a generic, vendor-neutral, configurable version in public:

- start with fresh history, fresh prompts and fresh fixtures, written from scratch;
- fix the structural problems at the start instead of patching them later;
- keep the contracts that had proven themselves (job kinds, the thread key, the queue's shape, log event names), so that the original deployment can migrate onto Hail one repository at a time.

The structural choices are recorded in [ADR 0004](decisions/0004-redesign-principles.md), [ADR 0005](decisions/0005-deployment-cleanup-and-token-economy.md) and [ADR 0006](decisions/0006-policy-plugins-and-supervised-reload.md).

## The name

HAIL stands for Human AI Loop. The name is the design in three words:

- **Human.** People decide what may be worked on and can stop it at any point.
- **AI.** A model is called only for judgment: reviewing a diff, writing a fix, resolving a real conflict.
- **Loop.** A coded process does the mechanical work and carries each pull request around the loop until a gate lets it through or a person is needed.

The project is called Project Hail. The command, the package and the configuration file are `hail`.

## What came out of it

**Principles.** Each pain above became a rule. State is owned by the host and stored in the database. One typed client talks to the code host. Agents are supervised separately from the worker loop. Configuration is one validated file. Policy is configuration, not code. Every resource is registered before it is created, and a janitor can remove all of it. The process is coded, and a model is called only for judgment. The full list is in the [README](../README.md#design-principles), stated as rules in [AGENTS.md](../AGENTS.md), with the reasons in the [decision records](decisions/README.md).

**Licence.** Hail is source-available under the PolyForm Small Business License: free for individuals and small companies, with paid commercial licences for larger organisations. The aim is that the people who can least afford it pay nothing, and that organisations which benefit most help fund the work. Permissive and copyleft licences were considered and do not do that. The cost is that Hail is not open source and must not be described as such. See [ADR 0002](decisions/0002-license.md).

**Replaced, not dropped.** Two parts of the earlier system answered a real need in a form that could not be kept. The need stays; the form changes. Both replacements are planned and neither is on `main` yet.

- Hot code reload inside a running worker was replaced by supervised worker generations (optional, VM-only: `hail supervise`). A supervisor starts a new worker generation, checks that it is healthy, and lets the old one finish its jobs and exit. No module is swapped inside a live process, and running agents are not killed.
- Organisation-specific policy compiled into the code was replaced by configuration and policy plugins. A deployment supplies its own rules as plugins that can add or tighten conditions and cannot weaken a built-in one.

The reasons are in [ADR 0006](decisions/0006-policy-plugins-and-supervised-reload.md). The requirements gathered on the day of the decision are summarised in [ADR 0007](decisions/0007-requirements-r1-r11.md).

## Timeline

| When                | What                                                                                            |
| ------------------- | ----------------------------------------------------------------------------------------------- |
| Mid-2026            | An internal bot is built: webhook, Postgres queue, agent command-line loop.                     |
| Later in 2026       | It is rewritten once from scratch.                                                              |
| Second half of 2026 | Months of daily production use. The system grows to about fifty thousand lines of TypeScript.   |
| Late 2026           | Mechanical work moves from the agents into coded process. Token usage drops sharply.            |
| 2026-12-24          | Decision to build a generic version in public. Foundation commit of Project Hail.               |
| 2026-12-26          | A developer script writes on github.com, including a merge. A shadow poll of github.com starts. |
| 2026-12-26 to 28    | That poll runs about two days, as a transient systemd unit, and stops on SIGINT.                |
| 2026-12-27 and 28   | A live worker reviews, pushes fixes, answers review comments and publishes its own checks.      |
| Next                | v0.1: the loop on existing pull requests. See the [roadmap](roadmap.md). No dates are promised. |

## Status today

Pre-alpha. A worker runs the loop in shadow mode. Hail has read pull requests of a real repository on GitHub in shadow mode, reviewed and fixed them with real sessions of Claude Code and Codex, and sent nothing. The write calls of the GitHub adapter were tried on 2026-12-26 by a developer script on a private repository made for that. On 2026-12-27 and 2026-12-28 a live worker reviewed, pushed fixes and answered review comments with a real session of Grok, on a private repository made for that, and published its own checks. On 2026-12-27 it also posted a notice and the answer to an `off`. Merging by Hail has not been tried on a real host. Polling github.com with a GitHub App ran for about two days, from 2026-12-26 to 2026-12-28, in shadow mode on private repositories, as a transient systemd unit under a Linux user of its own, with a Postgres 17 container bound to 127.0.0.1. It stopped cleanly on SIGINT. The units in `deploy/systemd` ran on 2026-12-28 in an empty Ubuntu 24.04 container with systemd, by the steps of `docs/setup.md`, with an invented App and no agent signed in; they have not run on a real host. Webhooks from github.com, Windows, macOS and API-key mode have not been tried on a real host. There is no release, and nothing on this page should be read as a description of software you can run today.
