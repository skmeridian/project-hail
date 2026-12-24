# Working notes

A dated working log for maintainers and AI coding agents. Agents start each session without memory; this file is where the current state lives.

**How to use it**

- Read the newest entry before starting work.
- Add a new entry at the top when you finish something that changes the project's state. Do not rewrite old entries; correct them with a new one.
- Keep entries short: what the state is, what comes next, what is undecided.
- Decisions with lasting effect belong in an ADR under [`../decisions/`](../decisions/README.md); link to it from here.
- This file is public. No names, addresses, tokens or internal identifiers.

---

## 2026-12-24: Requirements and decisions recorded

### Current state of `main`

- Foundation: layout, tooling, CI, licence and community files.
- Public docs set: [`HISTORY.md`](../HISTORY.md), [`concepts.md`](../concepts.md), [`threat-model.md`](../threat-model.md), [`faq.md`](../faq.md), [`roadmap.md`](../roadmap.md), [`architecture.md`](../architecture.md).
- Contracts for every module in `src/<module>/types.ts`, with type-level tests, and the pure helpers in `src/util` with unit tests. A CLI stub (`hail --version`, `hail --help`).
- Decision records 0001 to 0007.
- **Still no bot functionality.** No store, worker, adapter, handler, migration or prompt is on `main`. Several modules are being built on branches; none is described as existing until it merges.

### What changed in this entry

- [ADR 0006](../decisions/0006-policy-plugins-and-supervised-reload.md): hot code reload and compiled-in policy are no longer listed as "not carried over". Reload inside a running worker is replaced by supervised worker generations (optional, VM-only, `hail supervise`); organisation-specific policy is replaced by configuration and policy plugins. Both are planned, not built.
- [ADR 0007](../decisions/0007-requirements-r1-r11.md): the eleven requirements R1 to R11 in one place: deployment shapes, cleanup, token economy, open models, budgets and exhaustion, many forges, security gate, checks and merges, observability, secret consolidation, policy plugins and supervised reload.
- The roadmap gained rows for checks and merges, security, secret handling, observability, policy plugins and supervised reload, all "Not started". Module contracts and the `src/util` helpers are marked "Done"; the code-host interface is "In progress" because its in-memory fake is not on `main`.

### Next steps

- Unchanged from the Contracts entry below: stores on Postgres with fakes that pass the same suite, then the worker loop.
- Update the roadmap status of an item in the pull request that lands its code and tests, not before.

### Open questions

- AGENTS.md lists the module layout without the planned `src/config`, `src/workspace`, `src/policy` and `src/supervisor` directories. It should gain each one in the pull request that creates it.
- The open questions in the Foundation entry below all still stand.

---

## 2026-12-24: Contracts

### Current state

- Every module has its contracts in `src/<module>/types.ts` (re-exporting `src/<module>/types/*.ts`), with a doc comment on each export stating the invariant it protects. `test/contracts/*.test.ts` builds a minimal object for each main interface, so a breaking contract change fails the type check.
- `src/util` gained `markers`, `tags`, `quote`, `redact` and `duration`; `threadKey` now accepts multi-segment slugs and an optional `@<forgeId>` suffix and formats dedupe keys.
- `test/fakes` has a manual `FakeClock` and a `MemoryLogger`.
- [`docs/architecture.md`](../architecture.md) describes the design the contracts encode. **Still no bot functionality:** nothing implements the interfaces yet.

### Things a contract decided

- Handlers return a typed `Outcome`; the worker classifies thrown errors by a structural `retryClass` field, so core never imports an adapter's error class.
- Agent profiles are `read-only` and `workspace-write` only. No profile can push: the host pushes.
- `AuthMode` is `subscription` or `api-key`; a local model endpoint is `api-key` with no key variable named.
- Scheduled work is a `TickTask` run by `hail tick`, not a job kind.
- `ConsentPolicy` is a tagged union on `mode` (`label`, `reviewer`, `command`, `branch`).

### Next steps

- Implement the stores on Postgres with in-memory fakes that pass the same behavioural suite, then the worker loop.
- Contracts for `src/workspace` and `src/config` are not written yet; their modules define them.

---

## 2026-12-24: Foundation commit

### Current state

- The repository has its foundation and nothing else: layout, tooling, CI, licence, community files, decision records. **No bot functionality exists.**
- Real code so far: `src/util/threadKey.ts` (thread key formatting and strict parsing) and a CLI stub (`hail --version`, `hail --help`), both with unit tests. One integration smoke test checks that the test database is reachable and is Postgres 17 or newer.
- Module directories under `src/` contain only a README stating each module's responsibility and allowed dependencies.
- CI: lint, tests on Node 22, 24 and 26 with a Postgres 17 service, unit tests on Windows, build, and one aggregating `ci` job intended to be the single required status check. Dependabot, dependency review and OpenSSF Scorecard are configured. Code scanning is expected to be enabled through the repository's default setup, not a workflow file.
- Decisions recorded: [0001](../decisions/0001-name-and-scope.md) name and scope, [0002](../decisions/0002-license.md) license, [0003](../decisions/0003-stack.md) stack, [0004](../decisions/0004-redesign-principles.md) redesign principles and stable contracts, [0005](../decisions/0005-deployment-cleanup-and-token-economy.md) deployment targets, cleanup and token economy.

### Next steps (towards v0.1)

1. `src/core`: schema and migrations for jobs, threads and the resource ledger; claim, lease and heartbeat SQL with integration tests.
2. `src/core`: the thread state machine as pure functions, and typed configuration loading.
3. `src/forge`: the provider interface, an in-memory fake, then the GitHub client.
4. `src/webhook`: signature verification over raw bytes, event normalisation, enqueue.
5. `src/runners`: process supervision (cross-OS spawn and process-tree kill), then the first agent adapter.
6. `src/pipeline`: internal review, fixer, merge gate and merge handlers; external review after that.
7. Worker modes (loop, run-once, drain), `hail tick` and `hail gc`.

### Open questions

- **Contact address.** No address has been approved for publication. One is needed for Code of Conduct enforcement (marked with a `TODO(maintainer)` comment in `CODE_OF_CONDUCT.md`) and would help for licensing inquiries, which currently go through a public issue form.
- **npm scope and name.** The bare name `hail` and the scope `@hail` are taken on the npm registry. Candidates: `@hailhq`, `@gethail`. The package is `private` until this is settled.
- **Trademark check** on the name has not been done.
- **Legal review.** The commercial license text does not exist yet, and both it and the CLA (`CLA.md`, marked as a draft) need legal review. Pricing is to be announced.
- **CLA process.** Agreement is a pull request checkbox for now; decide whether to adopt a signing tool.
- **Deployment matrix.** Which serverless targets can host agent work, given their execution limits, is untested (see ADR 0005).
