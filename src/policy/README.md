# policy

**Responsibility:** the extension point for deployment-specific policy. It defines what a policy plugin may provide (`PolicyDefinition`), the small pure API plugins are written against (`PolicyApi`), loads and validates plugin modules, composes plugin gate predicates with the built-in ones, and evaluates review, risky-change and skip rules and notice templates.

**Allowed dependencies:** `src/pipeline` (types only), `src/forge` (types only), `src/core` (types and the job-kind list), `src/util`, and `zod` for the catalogue's parameter schemas. Nothing here imports a handler, a forge client, a runner or the database. The CLI loads the plugins and hands the composed predicates and the loaded set to the pipeline.

**Rules:**

- Plugins add or tighten. `composeGate` keeps every built-in predicate, by identity and in order, in front of every plugin predicate, and refuses to build a gate that lacks an invariant predicate.
- Plugin code is called only through `callRule`: it gets a private copy of its input, and anything it throws or any malformed return value becomes a `policy-error` fault. A fault is a `refuse` blocker, never a pass.
- Each uncertain case has a stated direction: an unreadable file list means review limits stay as configured, no model call is skipped, and every risky-change rule counts as matching.
- The only IO is the dynamic import in `load.ts`, behind `ModuleImporter`.
- Nothing organisation-specific belongs in this directory. A deployment's own rules live in plugins; the catalogue holds only generic rules, every one `off` by default.
- A catalogue rule is a pure function over facts the host already read. It runs only when every fact it declares is present, sees no other fact, and builds its messages from fixed wording, counts and configured values: never from pull request text. Changed paths are returned separately as untrusted evidence.
- A pattern a rule runs over pull request text comes from configuration, never from the pull request, and must pass `isSafeRulePattern`; the text it runs over is bounded per line and per pull request.
- `rules/params.ts` imports nothing but `zod`, so configuration can build its `rules:` section from the same schemas.

| File         | What it provides                                                                |
| ------------ | ------------------------------------------------------------------------------- |
| `types.ts`   | `PolicyDefinition`, the rule types, `PolicyApi`, `LoadedPolicy`, `PolicyFault`  |
| `define.ts`  | `definePolicy`, `validatePolicy`, the `policyApi` instance                      |
| `paths.ts`   | Glob matching over changed paths                                                |
| `guard.ts`   | `callRule` (isolation and fail-closed calls), `faultBlocker`                    |
| `compose.ts` | `composeGate`, `guardPredicate`                                                 |
| `rules.ts`   | `reviewLimits`, `skipDecision`, `riskyChanges`, `riskyChangePredicate`, notices |
| `load.ts`    | `loadPolicies`, `toSpecifier`                                                   |
| `list.ts`    | `formatPolicyList`, the text of `hail policy list`                              |
| `rules/`     | The optional rules catalogue: `RULE_PARAMS`, `RULE_CATALOGUE`, `evaluateRule`   |

Status: implemented as a library with unit tests. The catalogue has rules over the pull request itself (title, description, linked issue, labels, branch name, human approvals, commit sign-off) and over its changed files (tests with source, changelog entry, forbidden paths, dependency manifests, lockfile-only changes, skip and TODO markers); nothing turns them into gate predicates or reads them from configuration yet. Not yet wired into configuration, the CLI or the pipeline handlers; see [docs/policy.md](../../docs/policy.md).
