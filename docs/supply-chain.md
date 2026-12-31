# Supply chain

Project Hail acts on repositories with real credentials. A compromised dependency, GitHub Action, base image or build tool would run with that access, so this repository keeps the surface small and pinned. The rules are in [AGENTS.md](../AGENTS.md#supply-chain). This page says how each rule is enforced, what is not enforced by a machine, and how to add a dependency.

This page is about the Hail repository itself. Keeping secrets and vulnerable dependencies out of the pull requests Hail drives is the job of the [security gate](security-gate.md).

## The check

```sh
pnpm check:supply-chain
```

runs `scripts/check-supply-chain.mjs`. It imports nothing outside Node, so the `supply-chain` CI job runs it without installing any dependency. The aggregate `ci` job requires it. Each finding names a file, a line and a rule id. The rules are pure functions in `scripts/supply-chain/`, unit-tested in `test/scripts/supply-chain.test.ts` with invented fixtures.

The check fails closed: a file it needs but cannot find, or a manifest it cannot parse, is a finding. It reads YAML line by line rather than with a parser, so it expects workflows in the ordinary block style; an unusual layout is reported, not passed.

## What is enforced mechanically

| Rule                                                              | Enforced by                                                                                                                                                                                                                    |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Runtime dependencies are `pg`, `zod`, `yaml` only                 | Checker (`runtime-allow-list`): `dependencies`, `optionalDependencies` and `peerDependencies` in `package.json`                                                                                                                |
| Registry only                                                     | Checker (`registry-only`, `lockfile-source`) over `package.json`, `pnpm-lock.yaml` and `.npmrc`; pnpm `blockExoticSubdeps` for transitive dependencies                                                                         |
| Exact lockfile, frozen installs                                   | Checker (`frozen-lockfile`, `missing-file`): every `pnpm install` in a workflow carries `--frozen-lockfile`; a second lockfile is rejected                                                                                     |
| No dependency install scripts unless allow-listed by name         | pnpm 10 runs none by default; `strictDepBuilds` fails the install on an unreviewed script; checker (`build-scripts`) holds its own allow-list, which is empty                                                                  |
| Cooldown of 7 days                                                | pnpm `minimumReleaseAge: 10080` when versions are resolved; Dependabot `cooldown`; checker (`pnpm-settings`) rejects a shorter value or a broad exemption                                                                      |
| Publisher trust does not go backwards                             | pnpm `trustPolicy: no-downgrade`                                                                                                                                                                                               |
| No unpinned fetch-and-run tools                                   | Checker (`unpinned-tool`) over workflows, scripts, source files, `package.json` and code in Markdown                                                                                                                           |
| Actions pinned to a full commit SHA, version in a comment         | Checker (`action-pin`, `action-version-comment`)                                                                                                                                                                               |
| Only allowed actions                                              | Checker (`action-allow-list`) over workflows and `action.yml` files: GitHub's own (`actions/*`, `github/*`) and `ossf/scorecard-action`. The code host's settings hold the same list                                           |
| Least-privilege workflow tokens                                   | Checker (`workflow-permissions`, `job-permissions`): read-only top level, and every job declares its own                                                                                                                       |
| No `pull_request_target`; no secrets in pull-request workflows    | Checker (`pull-request-target`, `pr-secrets`)                                                                                                                                                                                  |
| Images pinned by digest                                           | Checker (`image-digest`) over Dockerfiles, Compose files and workflow `image:` keys. A `FROM` that names a build argument is judged by the argument's default; a Compose image beside a `build:` key is a local tag and exempt |
| New dependencies carry no known vulnerability of moderate or more | The dependency review workflow, for runtime and development dependencies                                                                                                                                                       |
| The controls themselves stay in place                             | Checker (`pnpm-settings`, `package-manager`): the pnpm settings, the exact `packageManager` version, and no settings hidden in a `pnpm` field of `package.json`                                                                |

## What is a rule only

Nothing checks these; authors and reviewers do.

- **The reason, the approval and the package check for a new dependency.** The checker stops a new _runtime_ dependency outright. A new development dependency passes the checker and is caught only in review.
- **No dependency change as a side effect.** Reviewers reject a pull request whose lockfile or manifest changes do not match its stated purpose.
- **Not following install instructions from untrusted text.** This binds agents and people; there is nothing to scan.
- **No generated or vendored code.** `.gitignore` keeps `dist/` and `node_modules/` out, but copied-in source is caught only in review.
- **Releases built in CI from a tag with provenance.** There is no release process yet. When one is added it must follow this rule, and this page must then say how it is enforced.
- **Reporting a suspected compromise privately and pinning back first.**
- **The cooldown for versions already in the lockfile.** `minimumReleaseAge` acts when pnpm resolves versions, not on a frozen install, so the protection depends on whoever regenerates the lockfile using the pinned pnpm with the repository's settings (and on Dependabot's own cooldown).

Known gaps: the Debian packages the `Dockerfile` installs are not pinned to versions; the `packageManager` field pins a pnpm version without an integrity hash; the pinned corepack version in CI is fetched from the registry by version, not by hash; Dependabot does not update the digest of the Postgres service image in `ci.yml`, so update it by hand together with the Compose files (`docker buildx imagetools inspect postgres:17` prints the digest).

## How to add or upgrade a dependency

First ask whether it is needed. A few dozen lines of our own code are usually cheaper than a package and everything it brings.

1. **Open a pull request that does only this.** Do not mix it with a feature or a fix.
2. **State the reason** in the description: what it is for, and why the standard library or existing code will not do.
3. **Check the package and write down what you found:**
   - maintenance: recent releases, more than one maintainer, a public repository that matches the published package;
   - install scripts: whether it or anything it brings declares `preinstall`, `install` or `postinstall`. If it needs one to work, say so; that is a separate approval;
   - transitive count: how many packages the lockfile gains. Compare `pnpm-lock.yaml` before and after;
   - licence: compatible with distributing Hail under its licence.
4. **Add it with the pinned pnpm** (`pnpm add --save-dev <name>`), so the cooldown, build-script and exotic-source settings apply. If pnpm refuses a version as too new, take the previous one or wait. Commit `package.json` and `pnpm-lock.yaml` together.
5. **A runtime dependency** also needs the allow-list in `scripts/supply-chain/shared.mjs` and the rule in `AGENTS.md` changed in the same pull request, by a maintainer or with a maintainer's explicit approval.
6. **Run `pnpm check:supply-chain`** and the rest of the checks, then get maintainer approval.

Upgrades come from Dependabot. Version updates are grouped and wait for the cooldown; security updates are grouped apart from them and do not wait. A major version always has a pull request of its own. **None of these pull requests is merged automatically:** each goes through the same checks and the same review as any other change, a security update included. Review the lockfile diff as code: an upgrade that adds unexpected packages or install scripts is not routine.

### What an outside contributor sees

Workflows of a pull request from outside do not start by themselves. The pull request says that they await approval, and the required checks stay pending until a maintainer has looked at the change and approved the run. It can happen again after a push. Nothing is wrong with the pull request, and there is nothing to do but wait. GitHub marks a run that nobody approved within 30 days as failed; ask in the pull request for a new one.

### A security fix inside the cooldown

Add the fixed version, and only that version, to `minimumReleaseAgeExclude` in `pnpm-workspace.yaml` (`name@1.2.3`; the checker rejects a bare name or a pattern), link the advisory in the pull request, and remove the entry once the version is older than the cooldown. Dependabot security updates are not delayed by its cooldown.

### A dependency that needs an install script

Avoid it if there is an alternative. Otherwise set `allowBuilds: { <name>: true }` in `pnpm-workspace.yaml` and add the name to `BUILD_SCRIPT_ALLOW_LIST` in `scripts/supply-chain/shared.mjs`, in a pull request that says what the script does.

## If a dependency looks compromised

1. Do not open a public issue. Report it through [private vulnerability reporting](../SECURITY.md).
2. Pin back to the last known-good version first, in a small pull request, and block the bad version with an override if a transitive dependency pulls it in.
3. Then investigate what ran, where, and with which credentials, and rotate anything it could have read.

## Repository settings

These live in the repository's settings on the code host, not in files, so no pull request can turn them on and the checker cannot see them.

On since 2026-12-25, as the maintainer reported it:

- **Actions policy:** only GitHub's own actions and `ossf/scorecard-action` may run, and each must be pinned to a full-length commit SHA. A new action needs the setting and `ACTION_ALLOW_LIST` in `scripts/supply-chain/shared.mjs` changed together.
- **Pull requests from outside:** the workflows of every outside contributor wait for approval.
- **Branch rules for `main`:** the `dependency-review` check is required, beside `ci`.
- **Dependabot security updates:** a pull request is opened for a dependency with a known vulnerability.
- **Code scanning** with GitHub's default setup.

The maintainer should also enable, or confirm:

- **Workflow permissions:** read-only default for `GITHUB_TOKEN`; do not allow Actions to create or approve pull requests.
- **Branch rules for `main`:** require a pull request with code-owner review, and block force pushes and deletion.
- **Tag rules** for release tags, before the first release: restrict who can create, move or delete them.
- **Dependency graph and Dependabot alerts.**
- **Secret scanning with push protection.**
- **Private vulnerability reporting,** which `SECURITY.md` relies on.

## What was verified, and when

Checked on 2026-12-24 against the vendors' current documentation and the pinned pnpm 10.34.10:

- pnpm settings reference for 10.x: `minimumReleaseAge` and `minimumReleaseAgeExclude` (exact-version exemptions since 10.19), `strictDepBuilds`, `allowBuilds` (since 10.26), `blockExoticSubdeps`, `trustPolicy`; and that pnpm 10 does not run dependency lifecycle scripts by default. Tried locally: a clean frozen install succeeds with these settings, and fails when a dependency has a build script that is neither allowed nor denied.
- Dependabot options reference (read again on 2026-12-25): `groups` with `applies-to` and `update-types`, where a group without `applies-to` is for version updates and a dependency in no group gets its own pull request; security updates exist for `npm` (pnpm too) and `github-actions`, not for `docker` and `docker-compose`; `cooldown` with `default-days` for the `npm`, `github-actions` and `docker-compose` ecosystems; it applies to version updates only.
- The dependency review action's `fail-on-severity` and `fail-on-scopes` options.

Not verified: whether Dependabot rewrites a digest-pinned image in a Compose file.
