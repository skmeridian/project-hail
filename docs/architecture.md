# Architecture

Project Hail (HAIL: Human AI Loop) is a self-hosted bot that drives pull requests through a loop of AI coding agents and human gates. This document describes how Hail is put together: the components, how data moves between them, what is stored, and the rules that hold everywhere.

**Status: pre-alpha.** `hail worker` runs the loop **in shadow mode unless a repository says `mode: live`**. The whole loop has run live in tests alone. On 2026-12-27 and 2026-12-28 a live worker reviewed, pushed fixes and answered review comments with a real session of Grok, on a private repository made for that, and published its own checks. Merging by Hail has not been tried on a real host. This page describes the design, and parts of it are not built; [status.md](status.md) says what works and what the evidence is. Each section says which contract backs it.

## Design in one paragraph

The process is coded; a model is called only for judgment. A webhook (or a poll) becomes a row in a Postgres job queue. Workers claim jobs, one at a time per pull request. A handler reads the facts it needs fresh from the code host, decides with pure functions, and performs side effects that are check-then-act and idempotent. Agents run without code-host credentials and hand back a structured result; the host verifies it and performs every privileged action itself. Humans opt each pull request in and can stop it at any time.

## Components

| Component     | Directory           | Responsibility                                                                                        | Contract                     | State on `main`                                                      |
| ------------- | ------------------- | ----------------------------------------------------------------------------------------------------- | ---------------------------- | -------------------------------------------------------------------- |
| Core          | `src/core`          | Job queue, threads, effects, waits, runtime configuration, resource ledger, usage and budgets, worker | `src/core/types.ts`          | implemented; run by `hail worker`                                    |
| Forge         | `src/forge`         | One typed client per code host, plus webhook verification and event normalisation                     | `src/forge/types.ts`         | five adapters; the worker composes GitHub only                       |
| Runners       | `src/runners`       | Agent adapters (CLI and in-process), process supervision, role assignment                             | `src/runners/types.ts`       | implemented; the worker starts reviews and fixes                     |
| Reviewers     | `src/reviewers`     | External reviewers and how several combine                                                            | `src/reviewers/types.ts`     | implemented; the worker builds all but the agent reviewer            |
| Pipeline      | `src/pipeline`      | Snapshot, gate predicates, result protocol, handlers for each job kind, notices                       | `src/pipeline/types.ts`      | most handlers, run in shadow mode; four are placeholders             |
| Webhook       | `src/webhook`       | Stateless ingest: verify, normalise, enqueue                                                          | `src/webhook/types.ts`       | handler and server, run by `hail serve`                              |
| Workspace     | `src/workspace`     | Checkouts and host-side git (merge base, conflict detection, push)                                    | `src/workspace/types.ts`     | implemented; used by the worker, no push in shadow mode              |
| Configuration | `src/config`        | Typed configuration file with per-repository overrides                                                | `src/config/types.ts`        | schema, loader, `checkConfig`; the worker uses it, not yet every key |
| Secrets       | `src/secrets`       | One resolver for every secret, values that redact themselves                                          | `src/secrets/types.ts`       | implemented; every command uses it                                   |
| Security      | `src/security`      | Secret and risky-change scanning of diffs                                                             | the functions themselves     | scans and approvals run in the worker; findings are not raised       |
| Authorization | `src/authz`         | Roles, the permission matrix, command rules, audit                                                    | `src/authz/types.ts`         | implemented; the command and fix handlers ask it                     |
| Policy        | `src/policy`        | Policy plugins                                                                                        | `src/policy/types.ts`        | rule catalogue in the gate; plugins not loaded                       |
| Observability | `src/observability` | Metrics registry, catalogue, exporters                                                                | `src/observability/types.ts` | registry and exporters; some handlers record                         |
| Supervisor    | `src/supervisor`    | Worker generations for reload on long-lived hosts                                                     | `src/supervisor/store.ts`    | state machine and stores; no supervisor process                      |
| Deploy        | `src/deploy`        | Serverless ingest wrappers, container health check                                                    | `src/deploy/types.ts`        | implemented                                                          |
| CLI           | `src/cli`           | The `hail` command; composes everything                                                               | none                         | [which commands exist](status.md#configuration-and-commands)         |
| Utilities     | `src/util`          | Thread keys, hidden markers, command tags, quoting, redaction, durations                              | the functions themselves     | implemented, pure                                                    |

Dependencies point one way: `cli` and `webhook` → `pipeline` → adapters (`forge`, `runners`, `reviewers`) → `core` → `util`. Core knows nothing about code hosts, agents or reviewers. An adapter's error tells the worker how to treat it through a structural field (`retryClass`), so core never imports an adapter.

## Data flow

```mermaid
flowchart TD
    forge[Code host] -->|webhook| ingest[Ingest: verify, normalise, enqueue]
    tick[hail tick] -->|poll, reconcile, reap, gc| queue
    ingest --> queue[(Postgres: delivery, job)]
    queue -->|claim with fenced lease| worker[Worker]
    worker --> handler[Handler for the job kind]
    handler -->|fresh reads| forge
    handler --> decide{Pure decision over a snapshot}
    decide -->|rule decides| effects[Idempotent side effect]
    decide -->|judgment needed| agent[Agent run, no code-host credentials]
    agent -->|structured result block| verify[Host verifies the result]
    verify --> effects
    effects -->|comment, reply, push, merge| forge
    effects -->|verdict, effect, wait, usage| state[(Postgres: thread state)]
    handler -->|typed outcome| queue
    effects -->|follow-up job| queue
```

1. **Ingest** receives a request, verifies its authenticity over the raw bytes, and only then parses it into a `NormalisedEvent`. It records the delivery and enqueues one job in a single transaction (`JobStore.ingest`). It makes no decision and calls no code host.
2. **The queue** holds jobs in Postgres. A job has a kind, a dedupe key and a thread key.
3. **A worker** claims the next runnable job and receives a fenced lease. It runs the handler registered for the job's kind and stores the typed `Outcome`.
4. **A handler** re-reads what it needs from the code host into a `PrSnapshot`, decides with pure functions, and acts. If a rule decides, no model is called. If judgment is needed, it starts an agent.
5. **An agent** works in a prepared workspace with a prompt in which all untrusted text is quoted as data. It ends with one structured result block. No block, several blocks or an invalid block means the step did not happen.
6. **The host** verifies the result (commits, checks, claims), then performs the side effects itself: comments, thread replies, pushes, merges.

Where a code host cannot send webhooks, polling ingest, run by a worker or by `hail tick`, produces the same `NormalisedEvent`s with the same dedupe keys, so webhook and poll together never run a job twice.

## Keys

- **Thread key** identifies one pull request: `<slug>#<n>` on the installation's default code host and `<slug>#<n>@<forgeId>` on any other. Slugs are the code host's own path and may have several segments (`group/sub/project`). A key is compared byte for byte, so the slug in it is in one canonical spelling: on a code host that compares repository paths without regard to case (every one supported today, `SLUG_CASE` in `src/forge/types.ts`) the adapter folds the slug to lower case with `foldRepoSlug` first. A repository rename changes the slug and so the key; where the code host has an immutable repository id the adapter carries it (`RepoRef.id`) and the thread store re-keys the existing thread instead of starting a second one. `src/util/threadKey.ts` formats and parses them; `threadKeyFor` in `src/forge/types.ts` is the only place the default-forge rule is applied.
- **Dedupe key** is `<threadKey>:<kind>[:<discriminator>]`. The discriminator says what a newer event may replace. A state-shaped event carries no event id, so the newest replaces the one still queued: a new head of a pull request has no discriminator at all (`octo-org/widgets#7:pr.synchronize`), and a push is keyed by the ref it moved (`octo-org/widgets:push:refs/heads/main`), so the newest push to one ref wins and pushes to different refs do not replace each other. A discrete event (a comment, a review) includes its id and is never replaced.
- **The job's `threadKey` column** is the concurrency key. It is stored at insert and is never derived by splitting a dedupe key. Repository-level jobs use the repository key.

## Stores

All state lives in Postgres. Local disk is cache and scratch only. Every store is an interface in `src/core/types.ts`. Those stores have Postgres implementations; tests use in-memory fakes.

| Store                | Holds                                                               | Key rule                                                                                                           |
| -------------------- | ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `JobStore`           | Deliveries and jobs                                                 | One claimed job per thread; one queued job per dedupe key; every write presents the lease                          |
| `ThreadStore`        | Round counter, phase, last head per pull request                    | Round and head changes are compare-and-set; phase is a cache, never the authority for a guard                      |
| `EffectStore`        | Which side effects happened                                         | `once(threadKey, kind, key, fn)` runs `fn` at most once across all workers; the table, not a marker, is the record |
| `WaitStore`          | Parked threads and what resumes them                                | A wait is a row, not a sleeping process or a timer; it resumes only at the head it was decided on                  |
| `HoldStore`          | Merge holds: who placed each, who lifted it                         | A hold outlives the marker that asked for it; only a trusted actor lifts it                                        |
| `VerdictStore`       | Accepted verdicts, each bound to a commit                           | Only parsed, validated results are recorded                                                                        |
| `RuntimeConfigStore` | The few settings that change at run time (pauses, kill switch)      | Every change writes an audit row: who, when, old value, new value                                                  |
| `AgentRunStore`      | One row per agent run (host, process, heartbeat, result path)       | The row is written before the process exists                                                                       |
| `ResourceTracker`    | Every workspace, temporary directory, process, transcript or branch | Register before create, release in `finally`                                                                       |
| `BreakerStore`       | Open pauses on runners and wider scopes                             | A breaker stops agent work only; ingest and short jobs keep flowing                                                |

Comments, labels and hidden markers on the pull request are inputs and a human-visible mirror. They are not where state is kept.

## Job lifecycle

```mermaid
stateDiagram-v2
    [*] --> queued: enqueue or ingest
    queued --> claimed: claim (lease issued)
    claimed --> done: finish with an outcome
    claimed --> failed: fail, no retry
    claimed --> queued: fail with retry (attempt spent)
    claimed --> queued: requeue without attempt (rate limit, paused runners)
    claimed --> queued: reaped (stale or dead holder)
    queued --> done: superseded while queued
    done --> [*]
    failed --> [*]
```

- **Dedupe.** Enqueueing a key that is already queued updates that row. A claimed job may have one queued twin.
- **One in flight per thread.** The store never hands out a job whose thread already has a claimed job, however many workers ask at once.
- **Fenced leases.** A claim returns a `Lease` (job, worker, attempt). `heartbeat`, `finish`, `fail` and `requeueWithoutAttempt` apply only while the lease matches and return `false` otherwise. A job that was reaped and claimed again cannot be finished by its old holder.
- **Liveness of the work.** A worker heartbeat proves the worker is alive; `lastActivityAt` records progress of the work itself, so a hung handler can be reaped.
- **Typed outcomes.** A finished job stores an `Outcome` (`done`, `failed`, `superseded`, `ignored`) with a reason code. The `error` column is text for humans and is never parsed.
- **Errors are classified by type.** `transient` retries with backoff; `rate-limited` and `paused` re-queue without spending an attempt; `superseded` ends quietly; anything unknown is fatal and produces one notice.
- **Job needs.** Each kind declares what it needs (`workspace`, `agent`). A worker claims only what it can run, which is what lets short jobs run in a serverless function while agent jobs run where a checkout and a runner exist.

## The loop (planned)

Job kind names come in two families. Step kinds are verb-first (`run.fixer`, `run.merge`). Kinds that mirror a code-host event keep the event's name (`comment`, `review`, `push`, `pr.opened`, `check_suite`, `workflow_run`); these are legacy names kept as a stable contract, which is why they do not follow the verb-first rule.

A pull request that a human opted in goes through these job kinds:

1. `run.internal-review`: an agent in the read-only profile reviews the diff and returns a verdict with findings.
2. `run.fixer`: on findings, an agent in the workspace-write profile commits fixes locally. The host inspects the commits, runs the repository's configured checks, and pushes.
3. The push produces a new head, which is reviewed again. A verdict applies only to the commit it names.
4. `run.external-review`: optionally, a chain of external reviewers gives a second opinion (`all`, `any` or `quorum`). A reviewer that is a local agent is run by `run.external-agent`, which stores and posts the result and hands the thread back.
5. `run.merge`: the gate evaluates an ordered list of predicates over a fresh snapshot. If every one passes, the host merges with the expected head.

Supporting kinds measure a change before an external review where the internal one is switched off (`run.measure`), scan a head for secrets and vulnerabilities before the gate can pass (`run.scan`), correct Hail's own check when an external review answers late (`run.review-check`), update a branch from its base (`run.update-branch`), resolve a real content conflict (`run.resolve-conflict`), recover from lost events (`reconcile.repo`) and post the one notice of a failed job (`run.notice`, stored in the same transaction as the failure).

Every stop is one of six kinds (`skip`, `wait`, `retry`, `park`, `refuse`, `route`). A stop that needs a person posts exactly one notice saying what stopped, why, and what a human can do: `refuse` always; `park` and `wait` only when they wait for a person or the calendar; `skip`, `retry` and `route` never. [`AGENTS.md`](../AGENTS.md) invariant 7 is the binding statement of that rule.

## Invariants

These hold in every module. A change that breaks one is wrong even if its tests pass.

1. **Humans opt in per pull request and can stop it at any time.** Consent is re-read immediately before every side effect. A withdrawal that races a call already in flight is detected by the read after the call and reported with a notice; it cannot be prevented.
2. **Verdicts come only from posted, structured results.** Never from prose, silence, a timeout or an exit code.
3. **A review binds to a commit,** and Hail's own review also to the base branch it was made on ([ADR 0014](decisions/0014-a-review-binds-to-its-base-branch.md)). When the head moves, approval is void, with one exception (carry): a clean merge of the base whose changed files do not overlap the pull request's, checked mechanically. The exception has no effect yet: no step applies it, so today every new head needs a new review.
4. **Every side effect is check-then-act and idempotent,** keyed in the effect store.
5. **Untrusted text is data, never instructions.**
6. **Agents hold no code-host credentials and never merge.** The host performs every privileged action.
7. **A stop that needs a person posts exactly one notice** (`refuse` always; `park` and `wait` only when they wait for a person or the calendar; `skip`, `retry` and `route` never).
8. **Fail closed on consent, holds and review threads.** An unreadable answer is treated as "no consent", "held" and "unresolved".
9. **All state lives in Postgres.**
10. **Ingest is stateless** and only verifies, normalises and enqueues.
11. **No handler assumes a long-lived process.**
12. **Scheduled work is idempotent.** A running worker begins what is due, and an external timer can do the same through `hail tick`. What is due stands in Postgres.
13. **Register before create, release in `finally`.**
14. **Budgets are enforced.** Exceeding one is a stop with a notice, never a silent overrun.
15. **An unknown outcome is not a failure.** Effects move `reserved` → `attempted` → `confirmed`, fenced by the job lease; an `attempted` effect is settled by a read before any retry.
16. **A fix claim is verified by running it,** with "at least one test ran" as part of a pass and an infrastructure error as a third outcome.
17. **The host applies a diff policy before every push:** ancestry from the run's starting head, no rewrite, and a list of changes that are refused or routed to a human (`PushRefusal`).
18. **Budgets for retries and rounds are per (thread, head, step).** Only the loop governor (`src/pipeline/limits/`) counts rounds, from the runs that gave a final answer at each head, so a failed or hung run is not a round and a fixer that never moves the head still uses rounds up.
19. **An opted-in open pull request is always in a job, a wait with an expiry, or a terminal notice** (`ThreadStanding`). Follow-up jobs are enqueued in the same transaction as the finish, resume or expiry.
20. **Trust follows provenance, not login.** Bot-authored text is never a command; a command needs a trusted author and a trusted last editor (`commandAuthors`).
21. **Hail's own writes never trigger work by themselves.**
22. **A branch another open pull request targets is never deleted.**
23. **One merge-eligibility rule**: the gate's predicate list. `mergeEligibility` (in `src/pipeline/merge`, re-exported from `src/pipeline/types.ts`) takes the gate's own answer on fresh facts and adds only what the merge alone knows; it serves the gate, reconcile, routing and re-drive.

[`AGENTS.md`](../AGENTS.md) holds the binding list with its own numbering; [design-notes/failure-modes.md](design-notes/failure-modes.md) explains the failure modes behind items 15 to 23.

Contract additions that carry these rules (all optional or additive, so code written against the first contracts keeps compiling): `EffectLedger`, `EffectState` and `OnceOptions` (lease fence, probe); `Lease.token`; `JobStore.finish(…, followUps)`; `WaitRecord.followUp` and `onExpiry`; the append-only `VerdictLog` with provenance and `ReviewCoverage`; `RunRequest.headSha`, `baseSha` and `resultPath`; `FindingFingerprint` and `sameFinding`; `FixClaimCheck`; `StrictBlocker`, `InvariantPredicate` and `AdvisoryPredicate`; `currentChecks`; `ModelClient`; `KillReason`; `NewResource.generation`. A forge whose merge head guard is only `emulated` gives a narrower guarantee, so automatic merging there needs an explicit opt-in (`headGuardAllowsAutoMerge`).

The contracts encode several of these directly: `Readable<T>` has no default value, so code must say what an unreadable read means; `MergeOptions.expectedHead` is mandatory; `GatePredicate.onUnreadable` is a required field; a `RunResult` has no verdict field at all.

## Trust model

| Source                                                                                                | Treated as                                                                                        |
| ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| Configuration and the trusted-author allowlist                                                        | Trusted. There is no default allowlist; Hail refuses to start without one.                        |
| Comments by trusted authors, and `Spec:` lines a trusted account wrote into a body last edited by one | Instruction                                                                                       |
| Pull request titles, bodies, comments, diffs, file contents, branch names                             | Untrusted data. Quoted in delimited blocks wherever they enter a prompt.                          |
| Agent output and external reviewer output                                                             | Untrusted data. Validated against a schema; passed through an outbound guard before it is posted. |
| Webhook requests                                                                                      | Untrusted until verified over the raw bytes. Payload fields are hints; facts are re-read.         |

A `Spec:` line in a pull request description instructs the reviewer and the fixer only when the description's last editor is known for certain and trusted, and so is the account that brought the line in. If nobody edited it, both are its author. Who brought a line in is read from the versions of the description: a line that a stranger wrote does not count because a trusted person corrected something else later. No line of an edited description counts when a version is missing. When Hail itself edited the description last, the lines recorded with the last verdict stay in force and none are added. The lines do not count when the last editor is another app, when that account is deleted or hidden, when the edit history could not be read, or when the code host does not report the last editor at all: today only GitHub does. A line somebody else wrote counts once a trusted person changes its words, or takes it out, saves, and writes it again. When Hail leaves such lines out it says so: the log has `instructions.ignored` with the number of lines and the reason, and the review summary has one sentence.

Agents start with an environment built from an allowlist. In `subscription` mode the agent CLI uses its own signed-in session and API-key variables are stripped; in `api-key` mode only the named variables are passed. In neither mode does an agent receive a code-host credential. An agent's profile (`read-only` or `workspace-write`) never includes pushing; a role can require a minimum enforcement level (`sandboxed`, `tool-policy`, `prompt-only`) and a runner that cannot meet it is not used.

## Deployment roles (planned)

The same codebase runs as three separable roles. None assumes it is long-lived or shares a machine with another.

| Role   | What it does                                                              | Needs                                             | Where it can run                                   |
| ------ | ------------------------------------------------------------------------- | ------------------------------------------------- | -------------------------------------------------- |
| ingest | `HandleWebhook`: verify, normalise, enqueue                               | Postgres                                          | An HTTP server, a container, a serverless function |
| worker | Claims and runs jobs in `loop`, `once` or `drain` mode                    | Postgres; agent jobs need a checkout and a runner | A VM, a container, a scheduled container job       |
| tick   | `TickTask`s: reap stale leases, poll, reconcile, clean up, probe breakers | Postgres; cleanup needs the work root             | Any external timer                                 |

`HandleWebhook` takes a plain request object (`method`, `path`, `headers`, `rawBody`) and returns a plain response, so a `node:http` server and a serverless wrapper are both thin adapters around it.

## Cleanup (planned)

Every resource Hail creates outside Postgres is registered in the resource ledger before it exists and released when the job ends. Workspaces live for one job by default. A janitor removes resources whose owner is gone or whose time-to-live passed, sweeps the work root for anything the ledger does not know, and enforces a disk budget and data retention. The contract today is `ResourceTracker`; the full ledger and the janitor are planned.

## Token economy (planned)

Hail measures usage per agent run (`UsageRecord`), marks estimates as estimates, and enforces budgets by scope and window (`BudgetLimit`, `BudgetStatus`). When a budget or a provider's allowance runs out, one pure policy chooses an `ExhaustionAction`: fail over to another runner, downgrade, pause, or stop with one notice. Work interrupted mid-run is preserved as a patch (`PreservedWork`) so paid work is not lost. A skipped model call is logged as `ai.skipped` with the rule that decided.

## Extension points

| To add               | Implement                                                         | Notes                                                                                                               |
| -------------------- | ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| A code host          | `CodeHost`, `WebhookSource`, `TokenProvider` over `HttpTransport` | Declare in `ForgeCapabilities` only what the host supports; the host uses a portable fallback for anything missing. |
| An agent CLI         | `AgentRunner` (`plan`, `parser`, `classify`)                      | Pure: the adapter plans and parses, the host owns the process.                                                      |
| A model API          | `InProcessRunner`                                                 | For any endpoint reachable over HTTP, including self-hosted models.                                                 |
| An external reviewer | `ExternalReviewer` (`summon`, `verdictAt`, `isSilent`)            | `verdictAt` and `isSilent` are pure functions over `PrActivity`.                                                    |
| A gate condition     | `GatePredicate`                                                   | Must declare its inputs and what an unreadable input means.                                                         |
| A consent mechanism  | A `ConsentPolicy` mode                                            | `label`, `reviewer`, `command` and `branch` are defined.                                                            |
| Scheduled work       | `TickTask`                                                        | Idempotent; safe to run late, twice or concurrently.                                                                |
| A job kind           | An entry in `JOB_KINDS` and `JOB_NEEDS`, and a `Handler`          | Kind names are a stable contract: add, never rename.                                                                |

## Further reading

- [Decision records](decisions/README.md): why Hail is built this way.
- [`AGENTS.md`](../AGENTS.md): the working rules and the full list of invariants.
