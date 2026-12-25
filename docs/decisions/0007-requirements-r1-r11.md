# 0007. Requirements R1 to R11

- Status: Accepted
- Date: 2026-12-24

## Context

On the day Project Hail was started, eleven requirements were set for it. They are referred to as R1 to R11 in the working log and in pull requests. Some are recorded in detail elsewhere: R1 to R3 in [ADR 0005](0005-deployment-cleanup-and-token-economy.md), R11 in [ADR 0006](0006-policy-plugins-and-supervised-reload.md). This record lists all eleven in one place so that the numbers mean something to a reader who was not there.

**These are requirements, not features.** Almost none of this is built. The [roadmap](../roadmap.md) says what is on `main`.

## Decision

Hail is held to the following. Each applies to every module.

### R1. Deployment shapes

Hail runs on a virtual machine, in containers, or on serverless infrastructure, from one codebase. Ingest is a stateless handler that can be wrapped as a function. Workers run in loop, run-once and drain modes and claim only the kinds of job they are able to run. Scheduled work is `hail tick`, driven by any external timer. All state is in Postgres; local disk is cache and scratch. Configuration can come from a file or entirely from the environment.

### R2. Cleanup

Every resource Hail creates is registered in a ledger before it is created and released when the job ends. Workspaces last for one job by default. A janitor, `hail gc`, removes what has lost its owner or expired, sweeps orphans, enforces a disk budget, prunes caches, applies data retention, and can report what it would remove without removing it.

### R3. Token economy

The process is coded, and a model is called only for judgment. A call is skipped whenever a rule decides, and each skip is logged with its reason. When a model is called it is handed exactly the context it needs, and a re-review covers what changed since the last one. Usage is measured per agent run and rolled up per pull request and per day.

### R4. Open models

Any role can run on an open or self-hosted model. Three kinds of runner share the same contracts: adapters for agent command-line tools; a direct runner that speaks the OpenAI-compatible chat-completions API or the Anthropic Messages API without a command-line tool; and mixtures of both. Model identifiers are always configuration. A model without tool calling still works in single-shot mode, and a missing or invalid result gets one bounded repair turn.

### R5. Budgets and exhaustion

Budgets have a scope (run, pull request, repository, runner, installation), a window and a unit (tokens, cost, agent runs, rounds, wall-clock time). A configured budget running out and a provider's allowance running out go through one exhaustion policy: fail over, downgrade, pause or stop, decided by a pure function. A stop posts exactly one notice. Work interrupted by exhaustion is preserved for the next run. Usage that a runner does not report is estimated and marked as an estimate.

### R6. Many forges

One installation serves many repositories across several code-host instances: GitHub, GitLab, Azure DevOps, Bitbucket, Gitea or Forgejo, hosted or self-hosted. The core assumes no feature of any one of them. Each mechanism (consent, review threads, approvals, checks, guarded merge, drafts, webhooks, identity) goes through a declared capability with a portable fallback. Consent is a policy with several modes. A polling ingest serves installations that cannot receive webhooks. GitHub is the reference adapter; the others are experimental until verified against a live instance.

### R7. Security gate

Hail keeps secrets and known vulnerabilities out of the pull requests it drives, with coded checks and no model call. Every diff the host is about to push and every head it reviews is scanned for secrets. A hit in an agent's commit refuses the push; a hit already in the pull request blocks the merge. A finding names the file, line and rule, never the value. Exceptions are configured only from the base branch, so a pull request cannot excuse itself. Vulnerabilities come from pluggable sources, and a pull request is blocked for what it introduces. Configured classes of risky change require a human.

### R8. Checks and merges

Checks are a typed model: a required set, a verdict per head commit, and a required check that never reported counts as missing, not as passed. An unreadable result fails closed. Reactions are coded: wait with a deadline, re-run within bounds, hand the fixer only the failing part. The merge is the most guarded side effect: every precondition is re-read at the merge point, the expected head is named, and the result is confirmed by reading, never by retrying blind. Strategy and mode are configured per repository, including a mode in which Hail marks a pull request ready and a person merges.

### R9. Observability

Logs, metrics and traces work with any backend. Logs are structured lines on standard output with stable event names, redacted. Metrics come from a small in-process registry with bounded labels, exported as Prometheus text, OTLP over HTTP or StatsD, with no vendor SDK. Gauges that describe the queue come from the database, so they are right with many workers. Traces are optional. Dashboards and alert rules ship as examples. `hail status` prints the same picture for an installation with no metrics stack.

### R10. Secret consolidation

Every secret Hail uses is declared in one place and resolved through one resolver. No module reads a secret from the environment directly. Providers cover the environment, mounted files, an operator-configured command and common secret managers over their HTTP APIs. A resolved value is wrapped in a type that redacts itself and is registered with the redactor. Values are cached in memory, rotated without a restart, never written to disk, and reach a child process only when that runner's authentication names them. `hail secrets check` and `hail secrets audit` report names and sources, never values.

### R11. Policy plugins and supervised reload

Organisation-specific policy is supplied by the deployment as configuration and pure plugins that can tighten and cannot weaken a built-in rule. On long-lived hosts an optional supervisor reloads by starting a new worker generation and draining the old one, without killing running agents. See [ADR 0006](0006-policy-plugins-and-supervised-reload.md).

## Consequences

- The scope of v0.1 is larger than the four-step loop in [ADR 0001](0001-name-and-scope.md) suggests. The loop is the product; these requirements are what make it safe to run unattended. The roadmap carries a row for each.
- Several requirements pull against "dependencies stay minimal": exporters, secret-manager clients and code-host adapters are written by hand over the platform's own HTTP and crypto modules. That is more code to maintain and a smaller supply chain.
- Adapters for code hosts and secret managers that have not been verified against a live service are labelled experimental, and their documentation says what was verified and when.
- The security gate and the checks model add stops. Each stop is one notice that says what a person can do, as invariant 7 requires.
- A requirement changes by a new record that supersedes the relevant part of this one. The numbers R1 to R11 are not reused.
