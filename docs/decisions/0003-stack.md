# 0003. Technology stack

- Status: Accepted
- Date: 2026-12-24

## Context

Project Hail is a long-running service that receives webhooks, keeps a durable queue, talks to code-host APIs, and supervises child processes on Linux, macOS and Windows. It should be easy to self-host and easy for contributors, including AI coding agents, to work on.

## Decision

- **TypeScript on Node.js >= 22.14**, ESM only. Strict compiler settings including `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `noImplicitOverride` and `verbatimModuleSyntax`. CI tests Node 22, 24 and 26; `.nvmrc` selects 24 for development.
- **Postgres** (17 or newer) is the only stateful dependency: job queue, pull request state, resource ledger and audit trail. No separate message broker or cache.
- **Plain SQL**: numbered migration files and hand-written queries through `pg`. No ORM and no query builder.
- **`node:test`** with `node:assert/strict`, run through `tsx`. Unit tests are `*.test.ts`; integration tests that need Postgres are `*.dbtest.ts` and are skipped when no test database is configured.
- **A single package** with internal modules and a documented dependency direction. No monorepo tooling until there is a second publishable unit.
- **Minimal dependencies.** Runtime: `pg`, `zod`, `yaml`. Development: TypeScript, `tsx`, ESLint with `typescript-eslint` (type-checked rules), Prettier.
- **pnpm**, pinned through the `packageManager` field and corepack.

## Consequences

- One language and one database keep the operational surface small: a host needs Node, Postgres and the agent CLIs.
- Postgres as the queue means claim and lease behaviour depends on SQL locking semantics. That code must have integration tests against a real Postgres; a fake cannot prove it.
- Without an ORM there is more SQL to write and review, and migrations need discipline. In exchange, every query is visible and nothing is generated.
- Using the built-in test runner sets a floor on the Node version and gives up some conveniences of larger frameworks.
- Strict settings such as `exactOptionalPropertyTypes` make some third-party types awkward. The settings are not loosened; awkward types are wrapped at the boundary.
- Windows is a first-class host for the worker, so runtime code cannot assume POSIX paths, shells or signals. CI runs the unit tests on Windows.
- TypeScript is held at a version supported by the lint tooling; upgrades to the compiler follow the tooling rather than lead it.
