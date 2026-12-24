# core

**Responsibility:** the durable heart of Hail: the Postgres job queue (claim, lease, heartbeat, retry), the per-pull-request thread state machine, and the resource ledger. Typed configuration loading and validation live in [`src/config`](../config/README.md), not here; core keeps only the few settings that change at run time (`RuntimeConfigStore`).

**Allowed dependencies:** `src/util` and third-party libraries (`pg`, `zod`, `yaml`). Core depends on nothing else in this repository: it knows nothing about code hosts, agent CLIs, reviewers, webhooks or the command line.

**Rules:**

- State transitions are pure functions (`state + event -> state + effects`); SQL and clocks sit behind interfaces.
- Anything touching claim or lease SQL has an integration test against real Postgres (`*.dbtest.ts`).

Status: contracts only. The interfaces are in `types.ts` (see [docs/architecture.md](../../docs/architecture.md)); nothing is implemented yet.
