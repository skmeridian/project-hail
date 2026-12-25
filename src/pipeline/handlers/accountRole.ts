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

/** The parts of a role that decide about a review by the account. */
export interface AccountRole {
  /** True when a source of roles could not be read, so the account may be more than this says. */
  readonly unread: boolean;
  /** Whether the account may approve a merge (`approve-merge`), as for the approve command. */
  readonly mayApprove: boolean;
}

/**
 * The role of an account, by its stable id, from the same sources and the same
 * matrix as a command by it.
 *
 * Invariants: read at most once per job (`scope.roles`), and never kept for
 * another job, so the merge is decided with roles read after the gate's. An
 * account without an id may do nothing.
 */
export async function accountRole(
  deps: HandlerDeps,
  scope: Scope,
  actor: Actor,
): Promise<AccountRole> {
  const id = actor.id ?? "";
  const known = scope.roles.get(id);
  if (known !== undefined) return known;
  const { sources, matrix } = scope.settings.authz;
  const { resolution } = await readRole(deps.permissions(scope.repo.forgeId), sources, {
    actor: accountOf(actor),
    repo: scope.repo,
  });
  const role: AccountRole = {
    unread: id === "" || resolution.unreadable.length > 0,
    mayApprove: authorize("approve-merge", resolution.role, matrix).allowed,
  };
  scope.roles.set(id, role);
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
    const { mayApprove, unread } = await accountRole(deps, scope, approver);
    roles.set(accountId, { accountId, mayApprove: mayApprove ? "yes" : unread ? "unread" : "no" });
  }
  return readable([...roles.values()]);
}

/** What the snapshot holds when no rule of the repository asks for an approval. A rule that asks all the same waits. */
export const ROLES_NOT_ASKED: Readable<never> = unreadable("unreadable", "not-asked");
