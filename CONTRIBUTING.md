# Contributing to Project Hail

Thank you for your interest in Hail. This page explains how to contribute and what to expect.

Hail is pre-alpha and maintained by a single maintainer (see [GOVERNANCE.md](GOVERNANCE.md)). Reviews may take time.

## Before you start

**Licence and CLA.** Hail is source-available under the [PolyForm Small Business License 1.0.0](LICENSE), with paid commercial licenses for larger organisations ([COMMERCIAL-LICENSE.md](COMMERCIAL-LICENSE.md)). To make that model possible, **pull requests are accepted only from contributors who agree to the [contributor licence agreement](CLA.md).** You keep the copyright in your work; the agreement grants SK Meridian LLC the right to use and relicense it, including under commercial terms.

For now you agree by ticking the CLA checkbox in the pull request template. The agreement is a draft pending legal review; if that concerns you, open a discussion before investing time in a change.

**Talk first for anything large.** Open an issue or a [discussion](https://github.com/skmeridian/project-hail/discussions) before starting a substantial change. The v0.1 scope is fixed (see the roadmap in the [README](README.md)), and a short conversation avoids wasted work.

**Security problems** are reported privately, never in an issue or pull request. See [SECURITY.md](SECURITY.md).

**Conduct.** Everyone taking part follows the [Code of Conduct](CODE_OF_CONDUCT.md).

## Setting up

You need Node.js 22.14 or newer, pnpm through corepack, and Docker if you want to run the integration tests.

```sh
corepack enable
pnpm install
pnpm test
```

For the integration tests:

```sh
pnpm db:up                      # Postgres 17 on localhost:54329, dev-only credentials
cp .env.example .env            # then export HAIL_TEST_DATABASE_URL from it
pnpm test:db
```

`pnpm test:db` prints a message and exits successfully when `HAIL_TEST_DATABASE_URL` is not set.

## The rules

[AGENTS.md](AGENTS.md) is the single source of engineering rules, for people and for AI coding agents alike. Read it before writing code. The short version:

- Strict TypeScript, no `any`, no default exports.
- Pure logic separated from IO; every IO boundary behind an interface with an in-memory fake.
- Plain SQL migrations, no ORM; real-Postgres tests for claim and lease SQL.
- Every behaviour change ships with a test that fails without it.
- The design invariants are hard rules, not preferences.
- Runtime code must work on Windows as well as Linux and macOS.

## Using AI coding agents

Contributions written with the help of AI agents are welcome; this project is about them, after all. You are responsible for what you submit: read it, understand it, test it, and make sure you have the right to contribute it under the CLA.

## This is a public repository

Never commit real names, logins, e-mail addresses, tokens, private repository names or internal identifiers. All fixtures must be invented. Do not paste real webhook payloads, comments or logs. The full rules, which apply whatever organisation your private material comes from, are in [Confidentiality and public-repo hygiene](AGENTS.md#confidentiality-and-public-repo-hygiene).

## Pull requests

1. Branch from `main`.
2. Keep the change small: under about 500 changed lines. Split larger work into a series.
3. Use a [Conventional Commits](https://www.conventionalcommits.org/) title, for example `feat(core): add lease heartbeat`. Common types: `feat`, `fix`, `docs`, `test`, `refactor`, `chore`, `ci`.
4. Run `pnpm lint`, `pnpm format:check`, `pnpm typecheck`, `pnpm test` and `pnpm build`.
5. Update the documentation the change makes untrue, and for a user-visible change add a fragment in [`changelog.d/`](changelog.d/README.md): one small file named `<short-slug>.md` whose first line starts with the category, for example `Added: ...`. Do not edit [CHANGELOG.md](CHANGELOG.md) directly; CI refuses it, and fragments are folded in with `pnpm changelog:collect`.
6. Fill in the pull request checklist, including the CLA checkbox.

`main` accepts changes only through pull requests with green `ci` and `dependency-review` checks. If you are not a member of this repository, your workflows wait for a maintainer's approval. Until then the checks are shown as pending; [docs/supply-chain.md](docs/supply-chain.md#what-an-outside-contributor-sees) says more.

## Raising a verification level

[docs/status.md](docs/status.md) says what is confirmed to work and on what evidence. It is generated from the facts under `docs/status/`, one small file for each row:

- **Edit the file of the row, and do not commit the page.** `docs/status.md` may be older than the facts, and says from which day it is. This way two pull requests conflict only when they change the same row.
- A new row is a new file, `docs/status/<section>/<number>-<slug>.json`. The number gives its place in the table; two rows may have the same one.
- `pnpm status:check` and `pnpm test` fail when a fact is malformed, when a row links to a missing file, or when something new in the tree (a code-host adapter, a bundled runner adapter, a command, a job kind, a secrets provider, an exporter, an audit format, a deployment directory) has no row.
- A maintainer refreshes the page with `pnpm status:write` before a release and from time to time, in a pull request of its own or together with `pnpm changelog:collect`.

A row's level is raised only in the pull request that adds the evidence, and the row must link to it:

| To claim                   | You need                                                                                                                                                                                                                                                                               |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Unit-tested                | A test file under `test/` that fails without the code.                                                                                                                                                                                                                                 |
| Integration-tested         | A test that CI runs against a real Postgres, a real `git` or a real child process, and the row's limits saying which operating systems run it.                                                                                                                                         |
| Written from documentation | A page that names the documentation read and the date, and lists what was assumed where the documentation is silent.                                                                                                                                                                   |
| Live-verified              | A dated record in the repository (the adapter's page under `docs/`, or a script plus its recorded result) of a run against the real system: which system and version, what was called, whether anything was written, and what was not exercised. The record follows the hygiene rules. |

A live record contains no real names, logins, repository names, tokens or payloads: describe the run and its result, never paste its output. When in doubt, claim the lower level and say in the row what would raise it. Lower a level in the same way when evidence goes away.

## Decisions

Architectural decisions are recorded in [docs/decisions/](docs/decisions/README.md). If your change alters one, add a new decision record that supersedes it in the same pull request.

## Reporting bugs and proposing features

Use the [issue forms](https://github.com/skmeridian/project-hail/issues/new/choose). For questions, use [GitHub Discussions](https://github.com/skmeridian/project-hail/discussions).
