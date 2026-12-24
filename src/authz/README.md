# authz

**Responsibility:** authorization. This module is the single place that answers "may this actor do this action now?". Consent (has a human opted this pull request in?) and trust (is this text instruction or data?) live in `src/pipeline` and ask this module who holds which role.

**Allowed dependencies:** `src/util`, and types from `src/core` and `src/forge`. Nothing else in the repository.

**Rules:**

- **Deny by default.** With no configuration nobody holds a role, and role `none` is refused for every action. No setting can open an action to everyone.
- **Roles come from positive reads only:** explicit login lists, the forge's permission level and team membership. Never a display name, an e-mail address or an association string from an event payload. An unreadable source grants nothing.
- **Roles are read at act time.** A decision uses what the sources say now, not what they said when a comment was written.
- **Decisions are pure functions.** The only IO is the thin role reader, which turns a failed read into an unreadable fact.
- **Comment text is untrusted.** It is searched for a command tag and never interpreted otherwise.

| File            | What it provides                                                                |
| --------------- | ------------------------------------------------------------------------------- |
| `types.ts`      | Roles, actions, the permission matrix, deny reason codes, `PermissionLookup`    |
| `matrix.ts`     | Default matrix, validated overrides, `authorize(action, role, matrix)`          |
| `roles.ts`      | `resolveRole`: pure role resolution over the configured sources and fresh facts |
| `roleReader.ts` | `readRoleFacts` / `readRole`: the fail-closed IO shell over `PermissionLookup`  |
| `command.ts`    | `authorizeCommand`: every rule a comment must pass to count as a command        |
| `outsidePr.ts`  | `decidePrTreatment`: forks and authors without a role (`ignore` or review-only) |

`PermissionLookup` is an optional forge capability declared here. No adapter implements it yet; until one does, the forge-permission and team sources are reported unreadable and grant nothing.

Status: pure decisions and the role reader are implemented and unit-tested. Nothing calls them yet.
