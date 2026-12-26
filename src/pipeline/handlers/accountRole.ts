/** What an account may do on the pull request, read at most once per job. */
import { authorize } from "../../authz/matrix.js";
import { readRole } from "../../authz/roleReader.js";
import { classifyError } from "../../core/types.js";
import { maybeSameAccount } from "../../forge/types.js";
import type { Actor, ApprovalSummary, PullRequest } from "../../forge/types.js";
import { readable, unreadable } from "../types.js";
import type { ReviewerRole } from "../gate/changeRequests.js";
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
  /** Whether the account holds any role, from any source. */
  readonly listed: boolean;
  /**
   * Whether the code host says that the account can write to the repository,
   * whatever `authz.forge_permission` makes of that. Absent: nobody asked.
   */
  readonly writes?: ReviewerRole["writes"];
  /**
   * What kept a source from being read, when it may pass by itself: a rate
   * limit or a fault of the code host. Absent when nothing failed, and when
   * reading again would not help.
   */
  readonly failure?: Error;
}

/** Whether a failed read may succeed later without anybody doing something. */
function mayPass(error: unknown): error is Error {
  const { retryClass } = classifyError(error);
  return error instanceof Error && (retryClass === "transient" || retryClass === "rate-limited");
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

type Access = Pick<AccountRole, "failure"> & Pick<ReviewerRole, "writes">;

/**
 * Whether an account can write to the repository, as the code host says now.
 * Asked at most once per account and job (`scope.permissions`). A failure, an
 * account without an id and a code host that cannot say are all `unread`.
 */
async function writesHere(scope: Scope, actor: Actor): Promise<Access> {
  if ((actor.id ?? "") === "" || scope.permissions === undefined) return { writes: "unread" };
  try {
    const level = await scope.permissions.permissionOf(scope.repo, accountOf(actor));
    const writes = level === "admin" || level === "maintain" || level === "write";
    return { writes: writes ? "yes" : "no" };
  } catch (error) {
    return { writes: "unread", ...(mayPass(error) ? { failure: error } : {}) };
  }
}

/** The same for an account whose role is read: one with a role counts already, so nobody is asked about it. */
async function accessOf(
  scope: Scope,
  actor: Actor,
  { listed, unread }: AccountRole,
): Promise<Access> {
  if (listed) return { writes: "yes" };
  return unread ? { writes: "unread" } : writesHere(scope, actor);
}

/** Reads the role by account id, now. An account without an id may do nothing, and its role is unread. */
async function readNow(scope: Scope, actor: Actor): Promise<AccountRole> {
  const { sources, matrix } = scope.settings.authz;
  const subject = { actor: accountOf(actor), repo: scope.repo };
  let failure: Error | undefined;
  const { resolution } = await readRole(scope.permissions, sources, subject, (error) => {
    if (mayPass(error)) failure ??= error;
  });
  return {
    ...(failure === undefined ? {} : { failure }),
    listed: resolution.role !== "none",
    unread: (actor.id ?? "") === "" || resolution.unreadable.length > 0,
    trusted: authorize("command.fix", resolution.role, matrix).allowed,
    mayLift: authorize("unhold", resolution.role, matrix).allowed,
    mayApprove: authorize("approve-merge", resolution.role, matrix).allowed,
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
 * - Asked with a `reviewId`, the answer says whether the account can write.
 * - Only a role whose requests count is kept. One that could not be read, and
 *   that of an account without a role and without write access, are read again
 *   by the next job: the account may have been given access since.
 */
export async function accountRole(
  deps: HandlerDeps,
  scope: Scope,
  { actor, reviewId = "", kept }: { actor: Actor; reviewId?: string; kept?: KeptRoles | undefined },
): Promise<AccountRole> {
  const id = actor.id ?? "";
  const forReview = `${reviewId}:${id}`;
  const known = scope.roles.get(forReview) ?? scope.roles.get(id);
  if (known !== undefined && (reviewId === "" || known.writes !== undefined)) return known;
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
      listed: was["listed"] === true,
      writes: "yes",
    };
    scope.roles.set(forReview, role);
    return role;
  }
  const read = known ?? (await readNow(scope, actor));
  const role: AccountRole =
    reviewId === "" || read.writes !== undefined
      ? read
      : { ...read, ...(await accessOf(scope, actor, read)) };
  scope.roles.set(id, role);
  if (row !== null && !role.unread && role.writes === "yes") {
    const { trusted, mayLift, mayApprove, listed } = role;
    await recordFact(deps, scope, row, { trusted, mayLift, mayApprove, listed });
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
    if (roles.has(accountId) || maybeSameAccount(approver, pull.author)) continue;
    const { mayApprove, unread, failure } = await accountRole(deps, scope, { actor: approver });
    roles.set(accountId, {
      ...{ accountId, mayApprove: mayApprove ? "yes" : unread ? "unread" : "no" },
      ...(failure === undefined ? {} : { mayPass: true }),
    });
  }
  return readable([...roles.values()]);
}

/** What the snapshot holds when no rule of the repository asks for an approval. A rule that asks all the same waits. */
export const ROLES_NOT_ASKED: Readable<never> = unreadable("unreadable", "not-asked");
