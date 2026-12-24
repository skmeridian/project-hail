# policy

**Responsibility:** the extension point for deployment-specific policy. It defines what a policy plugin may provide (`PolicyDefinition`), the small pure API plugins are written against (`PolicyApi`), validates plugin definitions and composes plugin gate predicates with the built-in ones.

**Allowed dependencies:** `src/pipeline` (types only), `src/forge` (types only), `src/core` (types and the job-kind list), `src/util`. Nothing here imports a handler, a forge client, a runner or the database. The CLI loads the plugins and hands the composed predicates and the loaded set to the pipeline.

**Rules:**

- Plugins add or tighten. `composeGate` keeps every built-in predicate, by identity and in order, in front of every plugin predicate, and refuses to build a gate that lacks an invariant predicate.
- Plugin code is called only through `callRule`: it gets a private copy of its input, and anything it throws or any malformed return value becomes a `policy-error` fault. A fault is a `refuse` blocker, never a pass.
- Nothing organisation-specific belongs in this directory. Rules live in plugins.

| File         | What it provides                                                               |
| ------------ | ------------------------------------------------------------------------------ |
| `types.ts`   | `PolicyDefinition`, the rule types, `PolicyApi`, `LoadedPolicy`, `PolicyFault` |
| `define.ts`  | `definePolicy`, `validatePolicy`, the `policyApi` instance                     |
| `paths.ts`   | Glob matching over changed paths                                               |
| `guard.ts`   | `callRule` (isolation and fail-closed calls), `faultBlocker`                   |
| `compose.ts` | `composeGate`, `guardPredicate`                                                |

Status: the plugin types, validation and gate composition are implemented with unit tests. The loader and the rule evaluators follow; nothing is wired into configuration, the CLI or the pipeline handlers yet.
