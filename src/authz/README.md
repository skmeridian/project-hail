# authz

**Responsibility:** authorization. This module is the single place that answers "may this actor do this action now?". Consent (has a human opted this pull request in?) and trust (is this text instruction or data?) live in `src/pipeline` and ask this module who holds which role.

**Allowed dependencies:** `src/util`, and types from `src/core` and `src/forge`. Nothing else in the repository.

**Rules:**

- **Deny by default.** With no configuration nobody holds a role, and role `none` is refused for every action. No setting can open an action to everyone. Accounts in `trust.bot_authors` are on the bot list and hold no role.
- **Roles come from positive reads only:** explicit account lists, the forge's permission level and team membership. Never a display name, an e-mail address or an association string from an event payload. An unreadable source grants nothing.
- **Accounts are identified by the forge's stable account id, never the login.** Roles, role reads, rate limits and notice records all key on `Account.id`; the login is for display. A renamed account keeps its role and a re-registered login inherits nothing.
- **`authorizeCommand` is the one command-trust predicate.** No other module decides whether comment text is a command. A comment whose edit history is not positively known (`EditState` `unknown`) is never a command.
- **Roles are read at act time.** A decision uses what the sources say now, not what they said when a comment was written.
- **Decisions are pure functions.** IO is limited to the thin role reader, which turns a failed read into an unreadable fact, and the two Postgres stores.
- **The audit trail is append-only.** The table itself refuses updates and deletes; only the retention prune removes rows.
- **Comment text is untrusted.** It is searched for a command tag and never interpreted otherwise.

| File              | What it provides                                                                                      |
| ----------------- | ----------------------------------------------------------------------------------------------------- |
| `types.ts`        | `Account`, roles, actions, the matrix, deny reason codes, `EditState`, `PermissionLookup`             |
| `matrix.ts`       | Default matrix, validated overrides, `authorize(action, role, matrix)`                                |
| `roles.ts`        | `resolveRole`: pure role resolution over the configured sources and fresh facts                       |
| `roleReader.ts`   | `readRoleFacts` / `readRole`: the fail-closed IO shell over `PermissionLookup`                        |
| `command.ts`      | `authorizeCommand`: every rule a comment must pass to count as a command                              |
| `outsidePr.ts`    | `decidePrTreatment`: forks and authors without a role (`ignore` or review-only)                       |
| `rateLimit.ts`    | `checkCommandRate`: sliding per-account and per-pull-request limits, one spend per comment            |
| `denialNotice.ts` | `decideDenialNotice`: at most one terse notice per account per pull request, or none                  |
| `audit.ts`        | `AuditStore`, `recordDecision` (`authz.allowed` / `authz.denied`), `recordOperatorChange`             |
| `pgStores.ts`     | `PgAuditStore` and `PgCommandSpendStore` (migrations `130_audit.sql` and `131_authz_account_ids.sql`) |
| `adminToken.ts`   | `checkAdminBearer` (constant-time) and `isLoopbackHost` for the optional admin API                    |

`PermissionLookup` is the optional forge service `CodeHost.permissionLookup`, declared in `src/forge/types` and exported again here. A forge without it, and a team on a forge that cannot read teams (GitHub), is reported unreadable and grants nothing. `askedOnce` keeps the answers for one job. Read access never grants a role, whatever the mapping says.

The operator guide is [docs/authorization.md](../../docs/authorization.md).

Status: the decisions, the role reader and the stores are implemented and tested (the stores against real Postgres). The worker decides every command with them (`src/pipeline/handlers/command.ts`).
