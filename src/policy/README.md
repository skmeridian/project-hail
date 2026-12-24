# policy

**Responsibility:** the extension point for deployment-specific policy. It defines what a policy plugin may provide (`PolicyDefinition`), the small pure API plugins are written against (`PolicyApi`), loads and validates plugin modules, composes plugin gate predicates with the built-in ones, and evaluates review, risky-change and skip rules and notice templates.

**Allowed dependencies:** `src/pipeline` (types only), `src/forge` (types only), `src/core` (types and the job-kind list), `src/util`. Nothing here imports a handler, a forge client, a runner or the database. The CLI loads the plugins and hands the composed predicates and the loaded set to the pipeline.

**Rules:**

- Plugins add or tighten. `composeGate` keeps every built-in predicate, by identity and in order, in front of every plugin predicate, and refuses to build a gate that lacks an invariant predicate.
- Plugin code is called only through `callRule`: it gets a private copy of its input, and anything it throws or any malformed return value becomes a `policy-error` fault. A fault is a `refuse` blocker, never a pass.
- Each uncertain case has a stated direction: an unreadable file list means review limits stay as configured, no model call is skipped, and every risky-change rule counts as matching.
- The only IO is the dynamic import in `load.ts`, behind `ModuleImporter`.
- Nothing organisation-specific belongs in this directory. Rules live in plugins.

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

Status: implemented as a library with unit tests. Not yet wired into configuration, the CLI or the pipeline handlers; see [docs/policy.md](../../docs/policy.md).
