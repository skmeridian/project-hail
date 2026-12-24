# 0005. Deployment targets, cleanup and token economy

- Status: Accepted
- Date: 2026-12-24

## Context

Three requirements shape the architecture enough that they must be fixed before the core is written.

1. **Project Hail must run anywhere**: on a virtual machine, in containers, or on serverless infrastructure. Self-hosters differ, and a design that assumes one long-lived machine excludes many of them.
2. **Hail must clean up after itself.** A bot that supervises agents creates workspaces, temporary directories, transcripts, processes, containers and branches at a high rate. When jobs crash or hosts restart, whatever was not tracked is leaked. Leaked resources fill disks, leave stray processes, and clutter repositories. Cleanup that depends on the happy path does not work.
3. **Deterministic process first, AI only for judgment.** Letting an agent drive the whole workflow is expensive and unpredictable: tokens are spent on mechanical steps that ordinary code does faster, cheaper and the same way every time.

Nothing described here is built yet. This record states what the implementation must satisfy.

## Decision

### Runs anywhere

- **Webhook ingest is stateless.** It verifies, normalises and enqueues, and does nothing else. It runs as a small HTTP server and can be wrapped as a serverless function such as AWS Lambda or Azure Functions.
- **Workers have three modes:** _loop_ (long-running, for a virtual machine or a container), _run-once_ (claim one job, finish it, exit) and _drain_ (work until the queue is empty, then exit). The same handlers run in every mode.
- **Scheduled work is `hail tick`:** an idempotent job that any external scheduler can trigger. It is safe to run late, twice, or concurrently. No in-process timer holds state.
- **All state lives in Postgres.** Local disk is only cache and scratch space. Any process may be stopped and any disk lost at any moment without losing work or a decision.

### Cleans up after itself

- **A resource ledger.** Every resource the bot creates (workspace, temporary directory, transcript, process, container, branch) is registered in a ledger in the database _before_ it is created, with its owner (the job and its lease), and released in `finally` when the job ends, on success and on failure.
- **Workspaces are ephemeral per job by default.** Reusing a workspace is an explicit, configured exception.
- **A janitor, `hail gc`,** reaps every resource whose owner is gone, sweeps orphans that exist without a ledger entry, and enforces a disk budget and data retention periods. It is idempotent and safe to run at any time.

### Deterministic process first

- **The workflow is coded.** The host does everything mechanical: fetching, diffing, evaluating gate conditions, pushing, labelling, merging.
- **A model is called only for judgment:** to review a diff, to write a fix, or to resolve a real conflict.
- **A call is skipped when a rule decides.** If the outcome can be computed, no agent is started.
- **Agents receive pre-computed context** (the diff, the findings, the relevant files) so they do not spend tokens rediscovering it.
- **Token usage is measured per pull request and budgets are enforced.** Reaching a budget stops the loop with a notice.
- **Minimising token use is a design goal.**

## Consequences

- No handler may rely on in-memory state between jobs, on a long-lived process, or on local files surviving. This rules out some simple caching and makes handlers restartable by construction.
- Run-once and serverless workers are constrained by the execution limits of where they run. Agent runs can be long, so some deployment targets will suit ingest and `hail tick` better than agent work. Which combinations are supported will be documented when they are tested, not before.
- "Register before create" costs a database write for every resource and means a crash can leave a ledger entry for something that was never created. The janitor must treat releasing a missing resource as success.
- Sweeping orphans requires every resource to be discoverable: created under known roots and with recognisable names. Code that creates resources elsewhere is a bug.
- Deleting branches and other remote resources is a side effect like any other: check-then-act, idempotent, and limited to what the ledger shows the bot created.
- Retention applies to transcripts and logs, which may contain repository content. Defaults must be conservative and configurable.
- Measuring tokens depends on what each agent CLI reports. Where a CLI reports nothing, usage is recorded as unknown, never as zero, and budget enforcement for that agent falls back to limits the host can measure, such as run time and number of runs.
- Coding the workflow means more code to write than a single large prompt would need. In exchange, behaviour is testable and repeatable, and cost scales with the judgment required rather than with the length of the process.
- These requirements are restated as hard rules in `AGENTS.md`.
