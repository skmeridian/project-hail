# The security gate

Project Hail (HAIL: Human AI Loop) keeps secrets and known vulnerabilities out of the pull requests it drives. Everything on this page is decided by code on the host. No model is asked whether something is a secret, a vulnerability or a risky change.

**Status: pre-alpha.** The logic described here exists in `src/security` as pure functions with tests. `hail worker` runs both scans on a pull request as a job of their own (`run.scan`) and the merge gate waits for their results, in shadow mode only. The scan before a push is composed with the fix role. The repository does scan itself with the secret scanner in CI.

## What it does

| Part                | What it checks                                                    | What a hit leads to                                                         |
| ------------------- | ----------------------------------------------------------------- | --------------------------------------------------------------------------- |
| Secret scan         | The commits an agent wants pushed, and the head of a pull request | Push refused with one notice; or a BLOCKER finding and a blocked merge gate |
| Vulnerability check | Dependencies at the base and at the head                          | The merge gate blocks on vulnerabilities the pull request introduces        |
| Risky-change rules  | The paths a pull request changes                                  | A human approval is required, or a finding is raised                        |

Three gate predicates carry the result to the merge gate: `secrets-clean`, `vulns-within-policy` and `risky-change-approved`. Each one:

- binds to a commit: a result computed for another head does not count (reason `stale`);
- fails closed: an unreadable result blocks (reason `unreadable`);
- is evaluated again on fresh inputs immediately before the merge is written.

## Secret scan

The scanner reads unified diffs (added lines only) or whole files and applies a rule table. Rule ids are stable; they appear in findings, notices and allow-lists.

| Rule id                | Detects                                                                                |
| ---------------------- | -------------------------------------------------------------------------------------- |
| `private-key`          | A private key block header                                                             |
| `github-token`         | GitHub personal, OAuth, app and fine-grained tokens                                    |
| `gitlab-token`         | GitLab personal, deploy, runner and related tokens                                     |
| `atlassian-token`      | Atlassian and Bitbucket tokens                                                         |
| `aws-access-key-id`    | AWS access key ids                                                                     |
| `storage-account-key`  | Account keys inside cloud storage or messaging connection strings                      |
| `google-api-key`       | Google API keys                                                                        |
| `slack-token`          | Slack tokens                                                                           |
| `npm-token`            | npm access tokens                                                                      |
| `payment-key`          | Live payment-provider keys                                                             |
| `model-api-key`        | Model-provider API keys with the common `sk-` prefix                                   |
| `jwt`                  | JSON Web Tokens                                                                        |
| `authorization-header` | A credential in an `Authorization` header                                              |
| `connection-string`    | A password embedded in a URL (`scheme://user:password@host`)                           |
| `assigned-secret`      | A high-entropy value assigned to a name such as `token` or `client_secret`             |
| `assigned-password`    | A literal value assigned to a name such as `password`                                  |
| `env-file`             | A committed `.env` or `.env.<name>` file (templates such as `.env.example` are exempt) |
| `forbidden-file`       | A file matching `secret_scan.forbidden_files`, such as `*.pem` (templates are exempt)  |
| `unscanned-line`       | A line that cannot be scanned, so nothing shows that it holds no secret                |

The generic rules skip placeholders (`${NAME}`, `<password>`, `changeme` and similar) and use Shannon entropy to tell a random value from a word. Detection is by shape, so both false positives and misses are possible; the scanner is a guard, not proof that a repository holds no secret.

**A finding never carries the matched text.** It has a rule id, a path, a line and an origin, and nothing else: no value, no excerpt, no hash. Notices and review findings are built from findings, and file names are sanitised before they are posted.

**A change is read commit by commit.** `readHistory` prints what each commit adds, so a secret that a later commit removes is found too: it stays readable in the history. Every file is read as text, whatever an attribute in the repository says about it. A merge commit shows what its author added beyond the automatic merge, so the base's content is not blamed on the change. A finding then names its commit.

**Before a push the commits themselves are read as well.** For each new commit that is the whole stored object: the message, the names and e-mail addresses of author and committer, and every extra header. It makes no difference how the message came about, for example with `git commit -F <file>`. The names of new files are scanned too. An allow-list entry for a `path` covers files and their names, never a message; an entry for a `rule` alone covers everything. A commit object of more than 64 KB is not scanned and not cut: it counts as not seen, and the push is refused.

**A scan that did not see everything is never clean.** A text that is cut off, or in which git left content out, gives an `incomplete` result. It refuses the push (reason `scan-incomplete`) and blocks `secrets-clean`. A merge of more than two parents cannot be shown this way and is an error.

**A line is scanned as a whole, however long it is.** Generated files often hold everything on one line; 10 MB take a few seconds. The regular expression engine gives up on one match of several million characters, for example a token prefix with that much data behind it. Such a line is reported as `unscanned-line`, with its file and number, and stops the push or the merge like any other finding. Break the line up, or allow-list the rule for that file if the file is generated.

**When an agent's commit contains a hit,** `decidePush` refuses the push. Nothing leaves the host, and the refusal carries the text of one notice listing file, line and rule id. For a hit in a message or a header it names the commit, the line and the rule, and for one in a file name the commit and the rule. It never repeats the text.

**When a hit is already in the pull request,** `secretReviewFindings` produces BLOCKER findings and `secrets-clean` blocks the merge gate. The gate's notice lists file, line and rule id too.

### Configuration and the allow-list

A false positive is suppressed by an allowance naming a path pattern, a rule id, or both, always with a reason:

```yaml
security:
  secret_scan:
    forbidden_files: [".env", ".env.*", "*.pem", "*.key"]
    entropy: true
    allow:
      - path: "test/fixtures/**"
        rule: connection-string
        reason: Invented fixtures for the connection parser.
    inline_pragma: "hail:allow-secret"
```

- The configuration is read from the **base branch** or the installation's own file, never from the pull request. A change cannot allow-list itself.
- A line containing the pragma word followed by a rule id (`hail:allow-secret connection-string`) is exempt from that rule, but only if the line already exists on the base. A pragma on an added line is ignored, and a pragma without a rule id allows nothing.
- `entropy: false` turns off `assigned-secret` and nothing else.
- An allowance naming an unknown rule id is an error.

Path patterns: `**` matches across directories, `*` within one, `?` one character; a pattern without `/` matches the file name at any depth.

## Vulnerability check

A `VulnSource` reports known vulnerabilities. There are two kinds:

- **inventory** sources list everything vulnerable in a checked-out tree. The host scans the base and the head, and the policy works out what the pull request introduced.
- **introduced** sources already report only what the change introduces, such as a forge's dependency review.

Audit commands are inventory sources. They are run on the host as an argument array (never through a shell) with a timeout, and their JSON output is read through a declarative mapping. Forge-backed sources (a forge's own alerts, dependency review) are part of the interface but no adapter implements one yet.

### Policy and sources

```yaml
security:
  vulnerabilities:
    required: true # a failed or missing scan blocks
    block_severity: high # low | moderate | high | critical
    block_preexisting: false
    max_age: 24h # a result older than this is not used
    sources:
      - type: command
        name: deps
        run: [pnpm, audit, --json]
        format: pnpm-audit
      - type: command
        name: widget-audit
        run: [widget-audit, --json]
        timeout: 90s
        mapping:
          items: "findings.*"
          id: advisory
          severity: level
          package: name
```

- A vulnerability is **introduced** when the head has it and the base does not (same package, same advisory id or alias). Introduced vulnerabilities at or above `block_severity` block the merge.
- **Pre-existing** vulnerabilities are reported and do not block, unless `block_preexisting` is set.
- If the base scan is unusable, everything on the head counts as introduced.
- A scan that errors, times out or returns output that does not fit its mapping is never read as "no vulnerabilities". With `required: true` it blocks, and so does a configured source that produced no report. With no source configured there is nothing to check and the predicate passes.
- A vulnerability with no stated severity blocks.

### Outcomes and remembered results

`judgeSecretScan` and `judgeVulnerabilities` (`src/security/outcome.ts`) turn a scan into one of four outcomes:

| Outcome       | Meaning                                                                                                    |
| ------------- | ---------------------------------------------------------------------------------------------------------- |
| `clean`       | The scan saw everything and nothing blocks                                                                 |
| `blocked`     | Something was found that blocks a merge                                                                    |
| `unreadable`  | The scan failed or saw only part. This includes a failed scan of the base: nothing can then be called new  |
| `not-scanned` | The scan is switched off, or it failed and `required` is `false`. It does not block, and it is never clean |

`PgScanResultStore` (`src/core/scanResultsPg.ts`) remembers `clean` and `blocked`, so that a second look at the same commit does not scan again. A result counts only for the same repository id, pull request, head, base commit and scanner settings, and a vulnerability result only for `max_age`. What is stored of a finding is the rule, file, line and commit, or the package, advisory and severity.

A command source names a bundled `format` or supplies a `mapping`. In a mapping, `items` is a dot-separated path in which `*` visits every element of an array or every value of an object; the other paths are relative to an item. Severity may be a word or a CVSS base score. Exit codes 0 and 1 mean "the tool ran and printed a report"; any other code is a failed scan. The bundled mappings use a richer form of the same dialect (alternatives, parent references) that is not yet exposed in configuration.

The configuration schema also accepts the formats `pip-audit` and `cargo-audit` and the source types `forge-alerts` and `dependency-review`. None of these is implemented: the two formats are rejected when the settings are built, with a message asking for a `mapping`, and no forge adapter supplies a forge-backed source yet, so with `required: true` such a source blocks.

### Bundled formats and what was verified

Checked on 2026-12-24. "Observed" means the tool was run and its output inspected; "documented" means the vendor's current documentation or source states it. Test fixtures mirror these shapes with invented data.

| Format        | Command                               | Verified                                                                                                                                                                                                                                                                                                 | Not verified                                                                                                                                                              |
| ------------- | ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm-audit`  | `pnpm audit --json`                   | Observed with pnpm 10.34.10: top-level `advisories` keyed by id, each with `module_name`, `severity`, `github_advisory_id`, `cves`, `patched_versions`, `url`, `findings[].version`; exit code 1 with advisories. Documented: exit code 1 at or above the audit level; `patched_versions` may be `null`. | The JSON shape is not described in the documentation, and the current documentation covers pnpm 12, which was not run. Other major versions may differ.                   |
| `npm-audit`   | `npm audit --json`                    | Observed with npm 11.21.3: `auditReportVersion: 2`, `vulnerabilities` keyed by package, each with a `via` list mixing advisory objects (`source`, `name`, `url`, `severity`, `range`) and plain package names; exit code 1 with vulnerabilities. Documented: exit code 0 when none are found.            | The JSON shape is not described in the documentation. The exact non-zero exit code is documented only as depending on the audit level. Report version 1 is not supported. |
| `osv-scanner` | `osv-scanner scan --format json -r .` | Documented for version 2: `results[].packages[]` with `package` (`name`, `version`, `ecosystem`) and `groups[]` (`ids`, `aliases`, `max_severity`), from the output documentation and the published result types; exit code 0 for none, 1 for vulnerabilities, 127 and 128 for errors.                   | The tool was not run. The exact flag combination, and the reading of `max_severity` as a CVSS base score, are untested. Treat this format as experimental.                |

On 2026-12-25 `composeScans` ran `npm audit` (11.21.3) and `pnpm audit` (10.34.10) by hand, on Linux, over a small invented project: a vulnerable package the base already had passed, and one the change added blocked. With the registry out of reach, `npm audit` printed an error report that does not fit the mapping, and `pnpm audit` did not end within a minute; the first is `unreadable`, and the second is once its time limit ends it. No automated test runs these tools.

When a tool's output does not fit its mapping, the scan fails closed; it does not report a clean result.

## How a head is scanned

`composeScans` (`src/cli/compose/scans.ts`) builds the source of the outcomes. The merge gate only reads it, on any worker. When a result is missing, the gate queues one `run.scan` job for the head and waits with the reason `secrets-clean-pending`, `vulns-within-policy-pending` or `ci-scripts-pending`. That job runs on a worker with a workspace:

1. Ownership and consent are read again. The job then looks for a remembered result for this head, the base branch's current commit and the current settings.
2. Without one it checks the head out on its own, in a workspace no agent has run in, and fetches the base branch.
3. The secret scan reads what each commit adds that the base does not have.
4. The vulnerability check writes the files of the head, and of the commit the branch began at, into two directories and runs each audit command in both. A fix that landed on the base later is therefore not held against the pull request.
5. Where a [risky-change rule](#risky-change-rules) with `require-approval` watches CI definitions, the scan of the scripts reads the definitions of the base branch and the names of the changed files. It needs no program besides git.
6. The checkout, the directories and every process are gone before the answer is given. All of them are in the resource ledger.
7. The result is stored and the gate is woken.

A scan that does not complete is tried again after 5 and after 15 minutes. If the third try fails too, the gate stops with one notice (`secrets-clean-failed` or `vulns-within-policy-failed`). A failed scan of the scripts is no stop: the change then counts as risky. If there is no result when the gate's wait ends (one hour), the gate stops with one notice (the reason with `-expired` at its end), which says that no worker with a workspace has completed the scan and how to start one. A scan that finishes later still wakes the gate. A scan job that fails outright, or whose workers die until its attempts are used up, posts nothing itself: it wakes the gate, which stops with the same `…-failed` notice. If the gate has already told that no result came, it adds no second notice. A trusted retry or a new commit scans again.

**When the base branch moves,** the gate waits for a new `run.scan`, because it has no checkout and cannot ask git itself. That job checks the head out and keeps a clean result, with its age, only when git shows all of this:

- the base only moved forward, and the head and the base have the same merge bases as before, so the commits to scan are the same;
- for the vulnerability check also: no `package.json` and no scanner setting (the files listed below) differs between the old and the new base.

Everything else is a real scan: the scan of the scripts, a result that blocks, changed scanner rules, a base that was force-pushed, anything git cannot answer, and a vulnerability result older than `max_age`.

**A notice that is overtaken is taken back.** When the scans of the head finish and find no secret and no vulnerability that blocks, after a notice said that they did not finish, one message says so, and the pull request goes on. If a later result is missing again at the same head, that is told once more; after that Hail adds nothing.

**The wait has one clock per head.** It covers both scans and starts when the gate first misses a result. A base that moves does not restart it, and failed tries are counted over all scan jobs of the head. It ends when both scans have a result. When it runs out, or a scan has failed for good, the gate refuses with one notice for that head. The notice names the missing scan and the retry command, which starts both the scans and the clock again. Until then a base that moves starts no new scan. A scan that was already on its way may still finish, and its result then counts.

### A fix that shadow mode stored

In shadow mode a fix is [stored and not pushed](coexistence.md#the-loop-after-a-fix-in-shadow-mode). The audit commands need only files, so Hail checks such a commit as well, before it decides about it:

- **The fix changed nothing but documents and pictures** (`.md`, `.markdown`, `.rst`, `.adoc` and common picture formats): the result of the pushed commit holds for it, whether it found something or not. Any other file counts, because an audit command gets nearly every file and may read a lockfile Hail has never heard of. It keeps its age and is not used beyond `max_age`. The list of changed files must be whole; when it was cut or is missing, the stored commit is scanned.
- **Otherwise, and when the pushed commit has no result:** one `run.scan` job checks the stored commit, with the same commands, limits and settings, in a checkout of its own. The stored commit is checked whole before it is used.
- **The result is a record of shadow mode, bound to that commit.** The merge gate of a live repository never reads it, also not when somebody pushes the same commit later.
- **A check that does not complete** is tried three times, as above. Then the condition stays open in the decision (`vulnerability-check-failed`). It never counts as passed, and there is no notice for it.
- **A base branch that moves** does not start this check again, unlike the one of a pushed commit. Only `max_age` and other settings do.

The secret scan of a stored fix runs before it is stored.

What an audit command gets:

- **An allowlisted environment without credentials,** with its own home, temporary and cache directories. A private registry that needs a token cannot be asked; such a check is `unreadable`.
- **Files without links and submodules.** A lockfile or manifest that is a link makes the check `unreadable`, because the tool would not see it.
- **Settings from the base branch only:** `.npmrc`, `pnpm-workspace.yaml`, `.pnpmfile.cjs`, `.yarnrc.yml`, `osv-scanner.toml`, `.cargo/config.toml`, `.cargo/audit.toml` and similar files, the `packageManager`, `devEngines` and `pnpm` keys of `package.json`, and whatever `config_files` names. Ignore files such as `.gitignore` are left out.
- **A program from the host, never from the pull request.** The worker looks each program up once, at start, through the absolute entries of `PATH`, and starts it by its full path. A program under `workspace.root` or `workspace.host_root` is refused, and so is every program while `PATH` leads there. One that is not found is logged as `scan.program-missing`, and its check is `unreadable` until the worker is started again with the program installed.
- **A time limit** (`timeout`), after which the whole process tree is killed.

**What an operator installs:** each program named in `run`, on the `PATH` of every worker that can check code out, and network access from there to the advisory service the program asks. The secret scan needs the git version every agent worker needs, 2.38 or later. Hail installs nothing.

**What is not covered:**

- A history longer than 16 Mi characters, and a merge of more than two parents, are `unreadable`.
- A tool that reads settings from a file Hail does not know takes them from the pull request until `config_files` names it.
- In the head of a pull request, secrets in commit messages and file names are not looked for: Hail scans them only in the commits it pushes itself. Branch names and the pull request text are not scanned at all. Commit messages can reach the base branch: with its default settings GitHub puts the title and message of a single commit into a squash merge, and the list of commits when there are several.
- Only a worker started with `--capabilities agent`, which has `workspace.root` and `workspace.host_root`, can scan. A deployment that scans needs at least one, even if no agent is used.
- Hail does not know which workers are running. The notice at the end of the wait says that none has completed the scan, which is also what happens when every one of them was busy for the whole hour.
- Where the base branch moves faster than even the short job that confirms a result, the gate never sees a result for the newest base. The wait then ends in its one notice. The remedy is a merge queue on the code host, which takes the pull requests one after the other.
- **A vulnerability that only the combination creates.** The check compares the head with the commit it was branched from. It does not see a vulnerability that exists only once the pull request and newer commits of the base are merged, for example in a merged lockfile. Scan the main branch in the repository's own CI after each merge.

## Risky-change rules

Rules over changed paths, decided by pattern alone. The merge gate of `hail worker` checks the ones with `require-approval`. **An entry with `finding` raises nothing yet**; `hail config check` warns about it.

| Default rule          | Matches                                                                                                 | Action                 |
| --------------------- | ------------------------------------------------------------------------------------------------------- | ---------------------- |
| `ci-definition`       | CI definitions of GitHub, GitLab, Azure DevOps, Bitbucket, Gitea and Forgejo, and the scripts they call | Require human approval |
| `lockfile-only`       | A lockfile changed and its own manifest did not                                                         | Finding                |
| `dependency-manifest` | A dependency manifest changed                                                                           | Finding                |

Three details keep these rules from being stepped around:

- **A lockfile is excused only by its own manifest:** one of the same ecosystem (`Cargo.lock` with `Cargo.toml`, `pnpm-lock.yaml` with `package.json`), in the lockfile's directory or below it. A manifest of another ecosystem, or in an unrelated directory, excuses nothing.
- **A renamed file is judged at both paths.** Moving a workflow out of `.github/workflows/` is a change to the CI definitions.
- **The CI rule covers what CI runs.** `scriptsCalledByCi` lists the script paths written in the CI definitions on the base branch, and the task file behind `make`, `just` or a package manager. The scan job compares that list with the changed files. A configured rule gets this when one of its `paths` names a place of CI definitions, such as `.github/**` or `.github/workflows/release.yml`.
  - It reads the definitions as text and does not run a workflow engine. So it may list a file that is never called, and it does not see a path built at run time or a script that only another script calls.
  - A definition that runs a package manager names `package.json`. A change to the one in the root then needs an approval too, but only when it can alter what CI runs: `scripts`, `packageManager`, `config`, `overrides`, a package manager's own section such as `pnpm`, or any field Hail does not know. A file that is new, gone or cannot be parsed counts as well. Another version or another dependency does not; that is the matter of the [rules about dependencies](rules.md).

These three are the module's `DEFAULT_RISK_RULES`. The configuration schema's own default is an empty list, so nothing applies until rules are configured:

```yaml
security:
  risky_changes:
    - id: ci-definition
      paths: [".github/workflows/**", ".gitlab-ci.yml"]
      action: require-approval
    - id: auth-code
      paths: ["src/auth/**", "**/crypto/**"]
      action: require-approval
    - id: lockfile-only
      detect: lockfile-without-manifest
      action: finding
      severity: MAJOR
    - id: new-dependency
      detect: dependency-added
      action: finding
```

`dependency-added` is approximated: it fires on any change to a dependency manifest and does not parse the manifest to see whether a dependency was added. Like the allow-list, the rules come from the base branch.

**What `require-approval` does.** The merge waits until [a person who may approve merges](authorization.md#whose-approval-counts) has approved the current head.

- When nothing else is missing, Hail says once in the pull request which rule asks, which files it is about (three at most) and who can approve. A new commit does not repeat it; another rule does. While a scan has no result yet, it says nothing.
- It waits for up to 14 days (`risky-change-unapproved`), then stops with one notice. An approval wakes it.
- **What is not known counts as risky.** When the changed files cannot be read, or the scan of the scripts failed three times, the change needs the approval, and the message says that Hail could not tell.
- An approval counts for the current commit only. After a new commit somebody has to look at the risky part again.

## Redaction

The secret scanner decides what may be pushed or merged. A separate redactor (`src/util/redact.ts`) removes secret-shaped text from logs, transcripts and outbound comments. The two are independent on purpose: the redactor is generous and silent, the scanner is precise and blocks.

## Scanning this repository

```
pnpm exec tsx scripts/scan-secrets.ts --all           # every tracked file
pnpm exec tsx scripts/scan-secrets.ts --base <ref>    # only what HEAD adds relative to <ref>
```

CI runs both in the `secret-scan` job. On a pull request the added lines are checked against the allow-list of the base commit (`scripts/scan-secrets.allow.json`).
