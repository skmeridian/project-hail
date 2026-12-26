# Security policy

Project Hail acts on repositories with real credentials and runs AI coding agents on untrusted input. Security reports are taken seriously.

## Supported versions

Hail is pre-1.0 and pre-alpha. Only the `main` branch is supported. There are no released versions and no backports.

| Version       | Supported |
| ------------- | --------- |
| `main`        | Yes       |
| Anything else | No        |

## Reporting a vulnerability

**Do not open a public issue, discussion or pull request for a vulnerability.**

Report it privately through GitHub Security Advisories:

**[Report a vulnerability](https://github.com/skmeridian/project-hail/security/advisories/new)** (repository **Security** tab, then **Report a vulnerability**).

Please include:

- what is affected (file, component or configuration);
- how to reproduce it, or a proof of concept;
- the impact you believe it has;
- the commit you tested.

Remove real secrets and private data from anything you send.

## What to expect

- **Initial response:** within 14 days. This is a target, not a guarantee; the project has a single maintainer.
- You will be told whether the report is accepted, and kept informed while a fix is prepared.
- Fixes land on `main`. Once a fix is available, the advisory is published and you are credited unless you ask not to be.
- Please give the maintainer reasonable time to fix the problem before disclosing it publicly.

There is no bug bounty.

## Scope

In scope: the code and configuration in this repository, including the CI workflows.

Out of scope: vulnerabilities in third-party agent CLIs, code hosts or dependencies (report those upstream; do tell us if Hail's use of them makes things worse), and problems that require an attacker to already control the host or the database.

## Threat model (summary)

Hail is not built yet; this is the model the implementation is held to. The enforceable rules are in [AGENTS.md](AGENTS.md).

**Webhook authenticity.** Anyone can send a request to a webhook endpoint. Every delivery's HMAC signature is verified over the raw request bytes, with a constant-time comparison, before the body is parsed. Unverified requests are rejected and never enqueue work. Duplicate and replayed deliveries must be harmless because every side effect is idempotent.

**Prompt injection through pull request content.** Titles, descriptions, comments, diffs, file contents, branch names and commit messages are attacker-controlled. They are passed to agents only as quoted data, never as instructions. More importantly, the design does not rely on the model resisting injection: an agent cannot merge, cannot approve, and holds no credentials worth stealing. Verdicts are read only from structured hand-offs bound to a commit SHA, and consent, holds and rulings count only when they come from trusted people.

**Agent sandboxing and credential starvation.** Agents run as supervised child processes in ephemeral workspaces with an allowlisted environment. They never receive code-host credentials; the host process performs pushes, comments, labels and merges on their behalf after checking what was produced. An agent's own model credentials are the only secret it holds. Stronger isolation (containers, restricted network access) is a deployment option the design must not prevent.

**Token scopes.** The bot identity gets the least privilege that works: access limited to the repositories it serves and only the permissions the loop needs. Credentials are short-lived where the code host allows it, are never written to logs, transcripts or the database in clear text, and are never echoed.

**Outbound content guard.** Everything the bot posts to a code host passes through one guard that redacts secret-shaped strings, limits size, and neutralises mentions and markers that could trigger other automation or imitate a trusted ruling.

**Supply chain.** A compromised dependency, action, base image or build tool would run with the bot's access, so the repository keeps that surface small and pinned: three runtime dependencies, an exact lockfile, no dependency install scripts, a cooldown before new versions are adopted, registry-only sources, actions from a short list only, pinned to commit SHAs with least-privilege tokens, and images pinned by digest. The rules are in [AGENTS.md](AGENTS.md#supply-chain); [docs/supply-chain.md](docs/supply-chain.md) states which of them CI enforces. If you suspect a dependency of Hail is compromised, report it privately as described above.

**Fail closed.** When a consent check, hold check or review-thread check errors or is ambiguous, Hail treats consent as absent, the hold as present and the thread as unresolved, and stops with a notice.
