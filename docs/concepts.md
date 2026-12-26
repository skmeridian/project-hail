# Concepts

The vocabulary of Project Hail, in the order you are likely to meet it. Each term has one meaning throughout the code and the documentation.

Hail is pre-alpha. These definitions describe the design being built. They do not mean the feature exists yet; the [roadmap](roadmap.md) tracks that.

## The loop

### Thread

One pull request, as Hail sees it. Everything Hail knows and does about a pull request belongs to its thread.

A thread is identified by a **thread key**: the repository's path on its code host, `#`, and the pull request number, for example `octo-org/widgets#123`. When an installation serves more than one code host, threads on the additional hosts carry a suffix naming the host.

At most one job runs for a thread at any moment. This is enforced in the database, not by convention, so it holds with many workers on many machines.

### Head

The commit at the tip of the pull request's branch, named by its SHA. Almost every decision Hail makes is about a specific head. When the head moves, facts about the old head stop being facts about the pull request.

### Round

One pass around the loop: a review of a head, then, if the review found something, a fix that produces a new head. The number of rounds per thread is bounded by configuration. Reaching the bound is a stop with a notice, not another round.

### Job

A unit of work in the queue: route an event, run a review, run the fixer, evaluate the gate, merge. Jobs are rows in Postgres. A job has a kind (for example `run.internal-review`), a payload, and a dedupe key that makes a duplicate request collapse into the job already queued.

### Lease

A worker's time-limited claim on a job. The worker renews the lease with a heartbeat while it works. If the worker disappears, the lease expires and another worker may claim the job.

Leases are **fenced**: a worker that lost its lease cannot finish, fail or re-queue the job afterwards. Work done by a worker that was presumed dead is discarded, not applied late.

## Who may ask for what

### Consent

A person's explicit statement that Hail may work on this pull request. By default it is an opt-in label on the pull request. Where a code host has no labels on pull requests, other policies express the same thing, such as adding the bot as a reviewer or a trusted person posting a command.

Consent is per pull request, never global. It is read fresh from the code host before Hail acts, never taken from a webhook payload, and it fails closed: if Hail cannot read it, it is treated as absent. Withdrawing consent stops the loop.

### Trusted author

A person on the installation's allowlist. Two things depend on it:

- Hail works only on pull requests whose author is trusted.
- Only text written by a trusted author can act as an instruction to Hail: a command, a hold, a ruling.

There is no default allowlist. Hail refuses to start without one.

Text from anyone else is **untrusted**: it is shown to agents as quoted data and is never obeyed. This includes pull request descriptions, comments, diffs, file contents, branch names, commit messages, and everything a model writes.

## Decisions

### Verdict

The outcome of a review of one head: pass, or findings. A verdict exists only when a reviewer produced a structured result that Hail could parse and validate. Hail never infers a verdict from prose, from silence, from a timeout or from an exit code. No result means the review did not happen, and it is run again, a bounded number of times.

A verdict names the commit it applies to. It says nothing about any other commit.

### Approval

The state "this head has passed review". It follows from a passing verdict for the current head. A code host's own approval feature (an approving review, an approval rule, a vote) is treated as an input and a mirror of this state, not as the state itself.

When the head moves, approval is void, with one exception: carry.

### Carry

Keeping an approval across a head move that provably did not change what was reviewed. The only case is a clean merge of the base branch into the pull request, where the files the base changed do not overlap the files the pull request changes. Hail checks this mechanically. If the proof fails or cannot be made, approval is void and the new head is reviewed.

Carry exists so that keeping a branch up to date does not cost a full review each time.

### Gate

The decision to merge. The gate is an ordered list of predicates over a fresh snapshot of the pull request: consent is present, the author is trusted, the current head is approved, no hold is open, no review thread is unresolved, required checks are green, and so on.

The predicates are plain code. No model is asked whether to merge. Each predicate states what it does when its input cannot be read, and the inputs that protect people's control (consent, holds, review threads) fail closed. The merge itself names the head it expects, so a commit pushed at the last moment cannot be merged unreviewed.

### Hold

An instruction not to merge: placed by a trusted person's command, or written as a marker in the description. The gate stays closed until it is lifted. The fixer does not start on a held pull request, and a hold placed while it runs stops its push: the work is kept as a patch, and one notice says how to lift the hold. Reviews still run. If Hail cannot tell whether a hold is present, it behaves as if one is.

## Acting on the world

### Effect

A side effect Hail performs on the code host: a comment, a label change, a push, a merge. Every effect is check-then-act (the fact it depends on is re-read immediately before acting) and idempotent (it is recorded under a key, so a retried or duplicated job does not perform it twice).

Agents perform no effects. An agent returns a structured result, and the host decides what to do with it.

### Notice

The message Hail posts when it stops and needs a person. A notice says what stopped, why, and what someone can do next. Exactly one notice is posted for a given reason at a given head (when jobs fail, one for each step that failed): not zero, so nobody is left guessing, and not several, so nobody learns to ignore them.

### Runner

The thing that executes an agent for a role (reviewer, fixer, conflict resolver). A runner can be a vendor's agent command-line tool, another agent tool pointed at any backend, or a direct call to a model API, including a model you host yourself. Which runner serves which role is configuration.

### Forge

A code host: the service that holds repositories and pull requests. Hail talks to forges through one interface. Each forge adapter declares which capabilities it has, and each workflow mechanism has a fallback for forges that lack one.

## Staying healthy

### Resource ledger

The record of everything Hail creates outside the database: workspaces, temporary directories, transcripts, processes, containers, branches. A resource is registered in the ledger before it is created, with its owner and an expiry, and released when the job ends, whether the job succeeded or failed.

### Janitor

`hail gc`. It removes every ledger resource whose owner is gone or whose time has passed, sweeps the work directory for anything that is not in the ledger, and enforces the disk budget and data retention. A resource the janitor cannot find or remove is a bug in the code that created it. A worker does the same for its own host when it is due.

### Budget

A configured limit on what Hail may spend: tokens, cost, agent runs, rounds or time, for a run, a pull request, a repository, a runner or the whole installation. Reaching a budget is handled by an explicit policy (fail over to another runner, downgrade, pause, or stop with one notice). It is never a silent overrun and never a silent loop.

### Tick

`hail tick`. Periodic work (reconciling after lost webhooks, reaping expired leases) is an idempotent job that any external scheduler can trigger. It is safe to run late, twice or concurrently. It polls, takes back the jobs of dead workers, finds closings nobody saw, queues the look for lost work and applies database retention. A worker does the same by itself when it is due.
