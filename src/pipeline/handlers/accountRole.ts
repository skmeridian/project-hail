/** What an account may do on the pull request, read at most once per job. */
import { authorize } from "../../authz/matrix.js";
import { readRole } from "../../authz/roleReader.js";
import { sameAccount } from "../../forge/types.js";
import type { Actor, ApprovalSummary, PullRequest } from "../../forge/types.js";
import { readable, unreadable } from "../types.js";
import type { ApproverRole, Readable } from "../types.js";
import { accountOf } from "./common.js";
import type { Scope } from "./common.js";
import type { HandlerDeps } from "./deps.js";
import { recordFact, standingRow } from "./effect.js";

/** The parts of a role that decide about a review by the account. */
export interface AccountRole {
  /** True when a source of roles could not be read, so the account may be more than this says. */
  readonly unread: boolean;
  /** Whether the account may start the fixer, so whether it is on the trusted side. */
  readonly trusted: boolean;
  /** Whether the account may lift a hold, and so may dismiss a request for changes. */
  readonly mayLift: boolean;
  /** Whether the account may approve a merge (`approve-merge`), as for the approve command. */
  readonly mayApprove: boolean;
  /** True only when the code host said that the account cannot write to the repository. */
  readonly noWriteAccess: boolean;
}

/** Roles kept for one entry in the merge queue, so that its regular looks do not read them again. */
export interface KeptRoles {
  readonly threadKey: string;
  readonly head: string;
  /** When the entry was made. The next entry of the same head reads the roles afresh. */
  readonly enqueuedAt: string;
}

/** Effect kind of a kept role: key = `<head>:<enqueuedAt>:<reviewId>:<accountId>`. */
export const KEPT_ROLE_EFFECT = "queue-reviewer-role";

/** Reads the role by account id, now. An account without an id may do nothing, and its role is unread. */
async function readNow(scope: Scope, actor: Actor): Promise<AccountRole> {
  const { sources, matrix } = scope.settings.authz;
  const { facts, resolution } = await readRole(scope.permissions, sources, {
    actor: accountOf(actor),
    repo: scope.repo,
  });
  const level = facts.forgePermission;
  return {
    unread: (actor.id ?? "") === "" || resolution.unreadable.length > 0,
    trusted: authorize("command.fix", resolution.role, matrix).allowed,
    mayLift: authorize("unhold", resolution.role, matrix).allowed,
    mayApprove: authorize("approve-merge", resolution.role, matrix).allowed,
    noWriteAccess: level?.ok === true && ["none", "read", "triage"].includes(level.value),
  };
}

/**
 * The role of an account that reviewed, or dismissed the review `reviewId`, by
 * its stable id, from the same sources and the same matrix as a command by it.
 *
 * Invariants:
 * - Read from its sources at most once per job (`scope.roles`).
 * - With `kept`, a role read for this review and this queue entry before is
 *   taken from the record, and stands for the rest of the job. Only a job that
 *   follows an entry passes `kept`, and such a job sends no merge, so every
 *   merge is decided with roles read afresh. So are a new review and a new
 *   entry.
 * - A role that could not be read is never kept: the next job reads it again.
 */
export async function accountRole(
  deps: HandlerDeps,
  scope: Scope,
  { actor, reviewId = "", kept }: { actor: Actor; reviewId?: string; kept?: KeptRoles | undefined },
): Promise<AccountRole> {
  const id = actor.id ?? "";
  const forReview = `${reviewId}:${id}`;
  const known = scope.roles.get(id) ?? scope.roles.get(forReview);
  if (known !== undefined) return known;
  const row =
    kept === undefined || id === ""
      ? null
      : {
          ...{ threadKey: kept.threadKey, kind: KEPT_ROLE_EFFECT, head: kept.head },
          key: `${kept.head}:${kept.enqueuedAt}:${forReview}`,
        };
  const was = row === null ? null : (await standingRow(deps, scope, row))?.detail;
  if (was !== null && was !== undefined) {
    const role: AccountRole = {
      unread: false,
      trusted: was["trusted"] === true,
      mayLift: was["mayLift"] === true,
      mayApprove: was["mayApprove"] === true,
      noWriteAccess: was["noWriteAccess"] === true,
    };
    scope.roles.set(forReview, role);
    return role;
  }
  const role = await readNow(scope, actor);
  scope.roles.set(id, role);
  if (row !== null && !role.unread) {
    const { trusted, mayLift, mayApprove, noWriteAccess } = role;
    await recordFact(deps, scope, row, { trusted, mayLift, mayApprove, noWriteAccess });
  }
  return role;
}

/**
 * Whether each account that approved the head may approve a merge.
 *
 * Invariants: a role is read only for an account that could count at all, so
 * an approval of another commit, one by the author and one without an account
 * id cost nothing; a role that grants the right although another source could
 * not be read counts, as it does for a command; approvals that could not be
 * read stay unread.
 */
export async function approverRoles(
  deps: HandlerDeps,
  scope: Scope,
  pull: PullRequest,
  approval: Readable<ApprovalSummary>,
): Promise<Readable<readonly ApproverRole[]>> {
  if (!approval.ok) return approval;
  const roles = new Map<string, ApproverRole>();
  for (const { approver, state, commit } of approval.value.approvers) {
    const accountId = approver.id ?? "";
    if (state !== "approved" || commit !== pull.headSha || accountId === "") continue;
    if (roles.has(accountId) || sameAccount(approver, pull.author)) continue;
    const { mayApprove, unread } = await accountRole(deps, scope, { actor: approver });
    roles.set(accountId, { accountId, mayApprove: mayApprove ? "yes" : unread ? "unread" : "no" });
  }
  return readable([...roles.values()]);
}

/** What the snapshot holds when no rule of the repository asks for an approval. A rule that asks all the same waits. */
export const ROLES_NOT_ASKED: Readable<never> = unreadable("unreadable", "not-asked");
