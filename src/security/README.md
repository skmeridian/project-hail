# security

**Responsibility:** the host-side security gate. It keeps secrets out of the pull requests Hail drives: a coded scanner, no model call. Vulnerability policy, risky-change rules and the gate predicates are added here next.

**Allowed dependencies:** `src/util`, types from `src/core`, and `zod`. No IO: everything here is a pure function over text and configuration. Reading a repository goes through the `ScanSource` interface, whose git-backed implementation is `scripts/scan-secrets.ts` and whose fake is `test/fakes/scanSource.ts`.

| File             | What it holds                                                                |
| ---------------- | ---------------------------------------------------------------------------- |
| `rules.ts`       | The rule table: stable rule ids, patterns, entropy and placeholder tests     |
| `entropy.ts`     | Shannon entropy and placeholder detection                                    |
| `diff.ts`        | Unified-diff parser that yields added lines with file and line               |
| `pathMatch.ts`   | Glob matching for paths                                                      |
| `allowList.ts`   | Allow-list schema, lookup and the inline pragma                              |
| `scan.ts`        | `scanDiff`, `scanFile`, findings                                             |
| `scanCommand.ts` | The repository scan behind `scripts/scan-secrets.ts` (arguments, exit codes) |

**Rules:**

- **A finding never carries the matched text:** no value, no excerpt, no hash. It holds a rule id, a path, a line and an origin, so it is safe to log, store and post. A test asserts this for every rule.
- **The allow-list comes from the base branch,** never from the change under scan. An inline pragma (`hail:allow-secret <rule-id>`) is honoured only when the base configuration enables it and only on lines that already exist on the base.
- **Fail closed:** an invalid or unreadable allow-list is an error, not an empty list and not "allow everything".
- Rule ids are a stable contract (they appear in allow-lists and notices); do not rename them casually.
- Test samples are assembled at run time (`test/security/samples.ts`); no credential-format string is written in the repository.
- Parsing accepts `\n` and `\r\n`, and paths are normalised to forward slashes.

## Scanning this repository

```
pnpm exec tsx scripts/scan-secrets.ts --all           # every tracked file
pnpm exec tsx scripts/scan-secrets.ts --base <ref>    # only what HEAD adds relative to <ref>
```

Exit code 0 means clean, 1 means findings, 2 means the scan could not run. The allow-list for this repository is `scripts/scan-secrets.allow.json`; CI runs both modes in the `secret-scan` job.
