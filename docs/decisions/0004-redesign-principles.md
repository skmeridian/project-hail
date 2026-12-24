# 0004. Redesign principles and stable contracts

- Status: Accepted
- Date: 2026-12-24

## Context

Project Hail is a clean-room, generic redesign of the review, fix and merge loop. The implementation is written from scratch. Experience with bots of this kind shows a recurring set of structural problems: state kept in comments and labels drifts from reality; shelling out to a code-host command-line tool is slow, hard to test and hard to make idempotent; running agents inside the process that receives webhooks couples availability to agent runtime; behaviour controlled by many loosely typed runtime settings is hard to reason about; and copies of derived facts go stale.

The redesign fixes those structural choices at the start, and separately fixes a small set of names and formats that operators, logs and other tooling will come to depend on.

## Decision

### Principles

1. **Pull request state is a host-owned state machine in the database.** Comments, labels (tags) and markers are _inputs_ to it and _outputs_ of it. They are not the state store. The bot never reconstructs what it believes by re-reading its own comments.
2. **One typed forge client.** All code-host access goes through one typed client behind the provider interface, over the host's API. No command-line subprocesses for code-host operations.
3. **Agents are supervised as leased jobs, separate from the webhook process.** Webhook ingest only verifies and enqueues. Workers claim jobs with a lease, heartbeat while an agent runs, and a lost worker's job becomes claimable again when its lease expires.
4. **A typed configuration file, few runtime keys, and an audit trail.** Behaviour is configured in one validated file. The small number of settings that can change at runtime are typed, enumerated, and every change is recorded with who made it and when.
5. **Derive at the point of use rather than materialise.** Facts that can be computed from the source of truth (for example whether a review is still current for the head commit) are computed when needed, not stored and kept in sync.

### Stable contracts

These names and formats are contracts. They may be added to; existing ones are not renamed or repurposed without a superseding ADR.

- **Job kinds** are dotted, lowercase, verb-first: `run.fixer`, `run.internal-review`, `run.external-review`, `run.merge`, `run.resolve-conflict`. (Clarification: this describes the step kinds. Kinds that mirror a code-host event, such as `comment`, `push` and `check_suite`, keep the event's name.)
- **Log events** are dotted lowercase names with structured fields, such as `job.done`.
- **Thread key:** `owner/name#n`, for example `octo-org/widgets#123`. Implemented in `src/util/threadKey.ts`.
- **Tag and marker wording is configurable**, with these defaults: the labels `bot:fix` and `bot:review`, and the hold marker `<!-- bot:hold-merge -->`.

## Consequences

- The database is the single place to look to understand a pull request's situation, and the state machine can be unit-tested as a pure function.
- Comments and labels can be edited or deleted by people without corrupting the bot's state; such edits are treated as new inputs.
- A typed client makes every code-host call fakeable in tests and makes check-then-act sequences explicit, at the cost of writing and maintaining the client.
- Separating ingest from workers allows them to be deployed and scaled independently, and requires lease, heartbeat and retry logic to be correct. That logic is tested against a real Postgres.
- Fewer runtime settings means some changes need a configuration change and a restart. This is intended.
- Deriving rather than storing costs extra reads from the code host. Correctness is preferred; caching is added only where measured.
- Because wording is configurable, no code may match the default label or marker text literally; it must go through configuration.
