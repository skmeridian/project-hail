# The security gate

Project Hail (HAIL: Human AI Loop) keeps secrets and known vulnerabilities out of the pull requests it drives. Everything on this page is decided by code on the host. No model is asked whether something is a secret, a vulnerability or a risky change.

**Status: pre-alpha.** The logic described here exists in `src/security` as pure functions with tests. It is not yet wired into a running pipeline: nothing scans a pull request, refuses a push or blocks a merge until the pipeline handlers and the configuration loader call these functions. The repository does scan itself with the secret scanner in CI.

## What it does

| Part                | What it checks                                                 | What a hit leads to                                                         |
| ------------------- | -------------------------------------------------------------- | --------------------------------------------------------------------------- |
| Secret scan         | The diff an agent wants pushed, and the head of a pull request | Push refused with one notice; or a BLOCKER finding and a blocked merge gate |
| Vulnerability check | Dependencies at the base and at the head                       | The merge gate blocks on vulnerabilities the pull request introduces        |
| Risky-change rules  | The paths a pull request changes                               | A human approval is required, or a finding is raised                        |

Three gate predicates carry the result to the merge gate: `secrets-clean`, `vulns-within-policy` and `risky-changes-approved`. Each one:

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

The generic rules skip placeholders (`${NAME}`, `<password>`, `changeme` and similar) and use Shannon entropy to tell a random value from a word. Detection is by shape, so both false positives and misses are possible; the scanner is a guard, not proof that a repository holds no secret.

**A finding never carries the matched text.** It has a rule id, a path, a line and an origin, and nothing else: no value, no excerpt, no hash. Notices and review findings are built from findings, and file names are sanitised before they are posted.

**When an agent's commit contains a hit,** `decidePush` refuses the push. Nothing leaves the host, and the refusal carries the text of one notice listing file, line and rule id.

**When a hit is already in the pull request,** `secretReviewFindings` produces BLOCKER findings and `secrets-clean` blocks the merge gate.

### Allow-list

A false positive is suppressed by an allow-list entry naming a path pattern, a rule id, or both, always with a reason:

```yaml
security:
  secrets:
    allow:
      - path: "test/fixtures/**"
        rule: connection-string
        reason: Invented fixtures for the connection parser.
    inline_pragma: false
```

- The allow-list is read from the **base branch**, never from the pull request. A change cannot allow-list itself.
- With `inline_pragma: true`, a line containing `hail:allow-secret <rule-id>` is exempt from that rule, but only if the line already exists on the base. A pragma on an added line is ignored.
- Unknown keys and unknown rule ids are errors.

Path patterns: `**` matches across directories, `*` within one, `?` one character; a pattern without `/` matches the file name at any depth.

## Vulnerability check

A `VulnSource` reports known vulnerabilities. There are two kinds:

- **inventory** sources list everything vulnerable in a checked-out tree. The host scans the base and the head, and the policy works out what the pull request introduced.
- **introduced** sources already report only what the change introduces, such as a forge's dependency review.

Audit commands are inventory sources. They are run on the host as an argument array (never through a shell) with a timeout, and their JSON output is read through a declarative mapping. Forge-backed sources (a forge's own alerts, dependency review) are part of the interface but no adapter implements one yet.

### Policy

```yaml
security:
  vulnerabilities:
    policy:
      required: true # a failed or missing scan blocks
      block_severity: high # low | moderate | high | critical
      block_preexisting: false
      block_unknown_severity: true
    presets: [pnpm-audit]
```

- A vulnerability is **introduced** when the head has it and the base does not (same package, same advisory id or alias). Introduced vulnerabilities at or above `block_severity` block the merge.
- **Pre-existing** vulnerabilities are reported and do not block, unless `block_preexisting` is set.
- If the base scan is unusable, everything on the head counts as introduced.
- A scan that errors, times out or returns output that does not fit its mapping is never read as "no vulnerabilities". With `required: true` it blocks, and so does a configured source that produced no report. With no source configured there is nothing to check and the predicate passes.
- A vulnerability with no stated severity blocks unless `block_unknown_severity` is turned off.

### Custom audit commands

```yaml
security:
  vulnerabilities:
    commands:
      - id: widget-audit
        command: [widget-audit, --json]
        timeout_ms: 60000
        report_exit_codes: [0, 1]
        mapping:
          items: "findings.*"
          fields:
            id: [advisory, url]
            package: [name]
            severity: [level]
            fixed_in: [fix]
```

`items` is a dot-separated path in which `*` visits every element of an array or every value of an object. Field paths are relative to an item; a leading `^` steps up to the value matched by the previous `*`; a number indexes an array; several alternatives may be listed and the first that yields a value wins. Severity may be a word or a CVSS base score. `report_exit_codes` lists the exit codes that mean "the tool ran and printed a report"; any other code is a failed scan.

Tools such as `pip-audit` and `cargo audit` can be configured this way. No mapping is bundled for them because none has been checked.

### Bundled presets and what was verified

Checked on 2026-12-24. "Observed" means the tool was run and its output inspected; "documented" means the vendor's current documentation or source states it. Test fixtures mirror these shapes with invented data.

| Preset        | Command                               | Verified                                                                                                                                                                                                                                                                                                 | Not verified                                                                                                                                                              |
| ------------- | ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm-audit`  | `pnpm audit --json`                   | Observed with pnpm 10.34.10: top-level `advisories` keyed by id, each with `module_name`, `severity`, `github_advisory_id`, `cves`, `patched_versions`, `url`, `findings[].version`; exit code 1 with advisories. Documented: exit code 1 at or above the audit level; `patched_versions` may be `null`. | The JSON shape is not described in the documentation, and the current documentation covers pnpm 12, which was not run. Other major versions may differ.                   |
| `npm-audit`   | `npm audit --json`                    | Observed with npm 11.21.3: `auditReportVersion: 2`, `vulnerabilities` keyed by package, each with a `via` list mixing advisory objects (`source`, `name`, `url`, `severity`, `range`) and plain package names; exit code 1 with vulnerabilities. Documented: exit code 0 when none are found.            | The JSON shape is not described in the documentation. The exact non-zero exit code is documented only as depending on the audit level. Report version 1 is not supported. |
| `osv-scanner` | `osv-scanner scan --format json -r .` | Documented for version 2: `results[].packages[]` with `package` (`name`, `version`, `ecosystem`) and `groups[]` (`ids`, `aliases`, `max_severity`), from the output documentation and the published result types; exit code 0 for none, 1 for vulnerabilities, 127 and 128 for errors.                   | The tool was not run. The exact flag combination, and the reading of `max_severity` as a CVSS base score, are untested. Treat this preset as experimental.                |

When a tool's output does not fit its mapping, the scan fails closed; it does not report a clean result.

## Risky-change rules

Rules over changed paths, decided by pattern alone:

| Default rule          | Matches                                                                      | Action                 |
| --------------------- | ---------------------------------------------------------------------------- | ---------------------- |
| `ci-definition`       | CI definitions of GitHub, GitLab, Azure DevOps, Bitbucket, Gitea and Forgejo | Require human approval |
| `lockfile-only`       | A lockfile changed and no dependency manifest did                            | Finding                |
| `dependency-manifest` | A dependency manifest changed                                                | Finding                |

`dependency-manifest` fires on any change to a manifest; it does not parse the manifest to see whether a dependency was added. Authentication and cryptography paths differ per repository, so there is no default for them:

```yaml
security:
  risky_changes:
    - id: auth-code
      kind: paths
      paths: ["src/auth/**", "**/crypto/**"]
      action: require-human-approval
```

Setting `risky_changes` replaces the defaults. `require-human-approval` makes `risky-changes-approved` block until a human has approved the current head; `finding` raises a MAJOR finding for the review. Like the allow-list, the rules come from the base branch.

## Redaction

The secret scanner decides what may be pushed or merged. A separate redactor (`src/util/redact.ts`) removes secret-shaped text from logs, transcripts and outbound comments. The two are independent on purpose: the redactor is generous and silent, the scanner is precise and blocks.

## Scanning this repository

```
pnpm exec tsx scripts/scan-secrets.ts --all           # every tracked file
pnpm exec tsx scripts/scan-secrets.ts --base <ref>    # only what HEAD adds relative to <ref>
```

CI runs both in the `secret-scan` job. On a pull request the added lines are checked against the allow-list of the base commit (`scripts/scan-secrets.allow.json`).
