# security

**Responsibility:** the host-side security gate. It keeps secrets and known vulnerabilities out of the pull requests Hail drives, by coded rules and without a model call. See [`docs/security-gate.md`](../../docs/security-gate.md).

**Allowed dependencies:** `src/util`, types from `src/core`, and `zod`. It does not import `src/config`: composition code passes the resolved `security` section to `securitySettingsFromConfig`, which declares the shape it expects, and a test checks that the configuration schema's output fits it. No IO: everything here is a pure function over text and configuration. IO goes through two interfaces: `ScanSource` (git-backed in `scripts/scan-secrets.ts`, fake in `test/fakes/scanSource.ts`) and `AuditCommandRunner` (to be backed by the process host, fake in `test/fakes/auditCommandRunner.ts`).

| File                    | What it holds                                                                                                                |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `rules.ts`              | The rule table: stable rule ids, patterns, entropy and placeholder tests                                                     |
| `entropy.ts`            | Shannon entropy and placeholder detection                                                                                    |
| `diff.ts`               | Unified-diff and `git log -p` parser: added lines, commit objects and new files with their commit, and whether all was shown |
| `pathMatch.ts`          | Glob matching for paths                                                                                                      |
| `allowList.ts`          | Allow-list schema, lookup and the inline pragma                                                                              |
| `scan.ts`               | `scanDiff`, `scanFile`, findings                                                                                             |
| `scanCommand.ts`        | The repository scan behind `scripts/scan-secrets.ts` (arguments, exit codes)                                                 |
| `vuln/types.ts`         | `VulnSource`, `Vulnerability`, scan outcomes                                                                                 |
| `vuln/mapping.ts`       | Declarative mapping from an audit tool's JSON output to vulnerabilities                                                      |
| `vuln/commandSource.ts` | A `VulnSource` that runs an audit command through `AuditCommandRunner`                                                       |
| `vuln/presets.ts`       | Bundled audit commands                                                                                                       |
| `vuln/policy.ts`        | Introduced-versus-pre-existing policy                                                                                        |
| `manifestChange.ts`     | Whether a changed `package.json` can alter what CI runs                                                                      |
| `riskyChanges.ts`       | Risky-change path rules                                                                                                      |
| `gate.ts`               | Gate predicates, the push decision, host-raised review findings                                                              |
| `fromConfig.ts`         | Turns the configured `security` section into the settings these functions take                                               |
| `outcome.ts`            | What a scan comes to (`clean`, `blocked`, `unreadable`, `not-scanned`), and the digests that bind a result to its settings   |

**Rules:**

- **A finding never carries the matched text:** no value, no excerpt, no hash. It holds a rule id, a path, a line and an origin, so it is safe to log, store and post. A test asserts this for every rule.
- **The allow-list comes from the base branch,** never from the change under scan. An inline pragma (`hail:allow-secret <rule-id>`) is honoured only when the base configuration enables it and only on lines that already exist on the base.
- **Fail closed:** an invalid or unreadable allow-list is an error, not an empty list and not "allow everything".
- **A failed check is never a clean result.** A scan that errors, times out or prints output that does not fit its mapping blocks when the policy says `required`.
- **Gate results bind to a commit** and the predicates fail closed on an unreadable input.
- The gate predicates use local types shaped like the pipeline's `GatePredicate`, `Blocker` and `Readable`, because this module sits below the pipeline; the pipeline wraps them.
- Rule ids are a stable contract (they appear in allow-lists and notices); do not rename them casually.
- Test samples are assembled at run time (`test/security/samples.ts`); no credential-format string is written in the repository.
- Parsing accepts `\n` and `\r\n`, and paths are normalised to forward slashes.

## Scanning this repository

```
pnpm exec tsx scripts/scan-secrets.ts --all           # every tracked file
pnpm exec tsx scripts/scan-secrets.ts --base <ref>    # only what HEAD adds relative to <ref>
```

Exit code 0 means clean, 1 means findings, 2 means the scan could not run. The allow-list for this repository is `scripts/scan-secrets.allow.json`; CI runs both modes in the `secret-scan` job.
