import type { JsonValue, Logger } from "../core/types.js";
import type { RepoRef } from "../forge/types.js";

import type { Account, Decision, Role } from "./types.js";

/** Who an audit row is about: a forge account, a person at the CLI or admin API, or Hail itself. */
export type AuditActorKind = "forge" | "operator" | "system";

/** `allowed` / `denied`: an authorization decision. `changed`: an operator changed something. */
export type AuditOutcome = "allowed" | "denied" | "changed";

/** One audit row to append. Text fields hold names and codes, never secret values. */
export interface AuditEntry {
  /** A forge login, an operator name or `system`. Never an e-mail address. For people to read. */
  readonly actor: string;
  /** The forge's stable account id for a forge actor: what identifies the account when logins change. */
  readonly actorId?: string | null;
  readonly actorKind: AuditActorKind;
  readonly role?: Role | null;
  /** An authorization action or a dotted operator action such as `runner.resume`. */
  readonly action: string;
  readonly outcome: AuditOutcome;
  /** The reason code of a denial. */
  readonly reason?: string | null;
  readonly repo?: RepoRef | null;
  readonly pr?: number | null;
  readonly threadKey?: string | null;
  /** For `changed`: the value before and after. */
  readonly oldValue?: JsonValue | null;
  readonly newValue?: JsonValue | null;
  readonly detail?: JsonValue | null;
}

/** A stored audit row. */
export interface AuditRow extends Required<AuditEntry> {
  /** Monotonic row id, as a decimal string. */
  readonly id: string;
  readonly at: Date;
}

/** Which rows to list. Every field narrows the result. */
export interface AuditFilter {
  readonly threadKey?: string;
  readonly actor?: string;
  readonly outcome?: AuditOutcome;
  /** Maximum rows, newest first. Default 100. */
  readonly limit?: number;
}

/**
 * The audit trail. Append-only: there is no update, and the only removal is
 * the age-based retention prune.
 */
export interface AuditStore {
  /** Appends one row. Throws when it cannot be written. */
  append(entry: AuditEntry): Promise<void>;
  /** Rows newest first. */
  list(filter?: AuditFilter): Promise<AuditRow[]>;
  /** Retention: deletes at most `limit` rows older than `olderThan`. @returns how many were removed. */
  prune(olderThan: Date, limit: number): Promise<number>;
}

/** Where an authorization decision happened. */
export interface DecisionContext {
  /** The account the decision was about. */
  readonly actor: Account;
  readonly repo: RepoRef;
  readonly pr: number | null;
  readonly threadKey: string | null;
}

/**
 * Records an authorization decision: one `authz.allowed` or `authz.denied`
 * log event and one audit row (actor login and account id, role, action, repository, pull
 * request, reason code).
 *
 * Invariants: a denial for `not-a-command` is not recorded at all, because
 * that is every ordinary comment; if the audit row cannot be written this
 * throws, so an allowed action that cannot be audited does not go ahead;
 * comment text never enters the log or the row.
 *
 * @returns true when a row was written.
 */
export async function recordDecision(
  deps: { readonly log: Logger; readonly audit: AuditStore },
  decision: Decision,
  context: DecisionContext,
): Promise<boolean> {
  if (!decision.allowed && decision.reason === "not-a-command") return false;
  const reason = decision.allowed ? null : decision.reason;
  deps.log.event(decision.allowed ? "authz.allowed" : "authz.denied", {
    actor: context.actor.login,
    actor_id: context.actor.id,
    role: decision.role,
    action: decision.action,
    forge: context.repo.forgeId,
    repo: context.repo.slug,
    pr: context.pr,
    thread_key: context.threadKey,
    ...(reason === null ? {} : { reason }),
  });
  await deps.audit.append({
    actor: context.actor.login,
    actorId: context.actor.id,
    actorKind: "forge",
    role: decision.role,
    action: decision.action,
    outcome: decision.allowed ? "allowed" : "denied",
    reason,
    repo: context.repo,
    pr: context.pr,
    threadKey: context.threadKey,
  });
  return true;
}

/** A short single-line name: no control characters, no surrounding space. */
function cleanName(value: string | null | undefined): string {
  return (value ?? "")
    .replace(/\p{Cc}/gu, "")
    .trim()
    .slice(0, 100);
}

/**
 * Names the person behind a CLI action for the audit trail: the
 * `HAIL_OPERATOR` setting when set, else the operating-system user, else
 * `unknown`. Database access is what makes someone an operator; this name is
 * a record of who said they acted, not a credential.
 */
export function operatorName(hailOperator: string | undefined, osUser: string | null): string {
  const declared = cleanName(hailOperator);
  if (declared !== "") return declared;
  const fromOs = cleanName(osUser);
  return fromOs === "" ? "unknown" : `os:${fromOs}`;
}

/** One mutating operator action: what was changed, from what, to what. */
export interface OperatorChange {
  readonly operator: string;
  /** Dotted lowercase action name, such as `runtime-config.set` or `runner.resume`. */
  readonly action: string;
  readonly oldValue: JsonValue | null;
  readonly newValue: JsonValue | null;
  readonly threadKey?: string | null;
  readonly detail?: JsonValue | null;
}

/**
 * Writes the audit row for a mutating CLI or admin API action and logs
 * `audit.changed` with the names only (values stay out of the log). Throws
 * when the row cannot be written; the caller writes it in front of the
 * change so no change goes unaudited.
 */
export async function recordOperatorChange(
  deps: { readonly log: Logger; readonly audit: AuditStore },
  change: OperatorChange,
): Promise<void> {
  await deps.audit.append({
    actor: change.operator,
    actorKind: "operator",
    role: "operator",
    action: change.action,
    outcome: "changed",
    threadKey: change.threadKey ?? null,
    oldValue: change.oldValue,
    newValue: change.newValue,
    detail: change.detail ?? null,
  });
  deps.log.event("audit.changed", { actor: change.operator, action: change.action });
}
