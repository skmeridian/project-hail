import type { JobKind } from "../../core/types.js";
import type { ChangedFile } from "../../forge/types.js";
import type { GateDecision } from "../gate/evaluate.js";
import type { Blocker, NoticeKind, Readable } from "../types.js";
import type { LineEntry } from "./line.js";

/**
 * How pull requests of one repository and base branch take turns to merge.
 * `off`: not at all. `overlap`: those that change the same files. `serial`:
 * all of them.
 */
export type ConflictOrder = "off" | "overlap" | "serial";

/** The merge-order settings of one repository. */
export interface MergeOrder {
  readonly order: ConflictOrder;
  /** Longest time one pull request holds others back, counted from when its turn came. */
  readonly maxWaitMs: number;
  /** True for a file that does not count as shared. */
  readonly ignores: (path: string) => boolean;
}

/** A longer list is stored as unknown, so a row stays small. */
const MAX_PATHS = 3_000;

/**
 * The paths a pull request changes, or null when they are not known: the
 * list could not be read or is very long. A rename occupies both names. Pure.
 */
export function occupiedPaths(files: Readable<readonly ChangedFile[]>): readonly string[] | null {
  if (!files.ok) return null;
  const paths = files.value.flatMap(({ path, previousPath }) =>
    previousPath === undefined ? [path] : [path, previousPath],
  );
  return paths.length > MAX_PATHS ? null : [...new Set(paths)];
}

/** Whether two pull requests change a file that counts. Unknown paths overlap with everything. Pure. */
export function overlaps(
  mine: readonly string[] | null,
  other: readonly string[] | null,
  ignores: MergeOrder["ignores"],
): boolean {
  if (mine === null || other === null) return true;
  const theirs = new Set(other);
  return mine.some((path) => theirs.has(path) && !ignores(path));
}

/**
 * Whether a place still counts. One that waits itself asks again within the
 * longest wait, so it gets twice that before it is taken for left behind. Pure.
 */
export function holds({ heldForMs, waits }: LineEntry, { maxWaitMs }: MergeOrder): boolean {
  return heldForMs < (waits ? 2 * maxWaitMs : maxWaitMs);
}

const SCANS = ["secrets-clean", "vulns-within-policy", "lost-base-changes"];

/**
 * Reasons of a `wait`, `retry` or `park` that end without a person: a check, a
 * review by a machine, a read that failed for the moment. One of them can be
 * marked with `holdsNobody` when that is not so this time.
 *
 * `ci-scripts-pending` waits for the scan only. What the scan finds may need
 * an approval, and then the reason is the missing approval.
 */
export const ENDS_BY_ITSELF: ReadonlySet<string> = new Set([
  ...["checks-pending", "checks-transient", "checks-wrong-head", "ci-scripts-pending"],
  "visual-check-pending",
  ...["external-pending", "mergeability-unknown", "new-comments", "stale"],
  ...["build-proof-approver-unread", "risky-change-approver-unread", "risky-change-stale"],
  ...["rate-limited", "read-transient"],
  ...SCANS.flatMap((id) => [`${id}-pending`, `${id}-stale`]),
]);

/**
 * Those that need a person, or another pull request. The list decides
 * nothing: whatever is not in {@link ENDS_BY_ITSELF} leaves. It is here so
 * that a test can ask for a decision about every new reason.
 *
 * What is "unreadable" or "unknown" is here, because a read that fails for
 * the moment never gets such a reason: the job is tried again, or the reason
 * is one of a transient error or a rate limit. What is left is a missing
 * permission or a code host that does not say it. An approval at a commit is
 * younger than its push, so a pusher who is still unknown then stays unknown.
 */
export const NEEDS_SOMEBODY: ReadonlySet<string> = new Set([
  ...["approvals-after-push", "approvals-missing", "build-proof-unread", "build-unproven"],
  ...["risky-change-unapproved"],
  ...["visual-check-failed", "visual-check-empty"],
  ...["base-stacked", "checks-missing", "draft", "push-permission-unknown"],
  ...["base-drift-unknown", "checks-unreadable", "command-role-unread", "last-pusher-unknown"],
  ...["unreadable", ...SCANS.map((id) => `${id}-unreadable`)],
]);

/** What a gate decision means for a pull request's place in the line. */
export type LineMove = "turn" | "keep" | "leave";

/** The steps that bring a branch up to date, and those of a review. */
const UPDATES: readonly (JobKind | undefined)[] = ["run.resolve-conflict", "run.update-branch"];
const REVIEWS: readonly (JobKind | undefined)[] = ["run.internal-review", "run.external-review"];

/** Notices of the loop's limits: no step goes on before a person allows it. */
const LIMITS: readonly NoticeKind[] = ["limit-reached", "limit-parked"];

/** Whether a notice of this kind, posted by `step`, says that no update of the branch gets any further at its commit. Pure. */
export function endsUpdates(kind: NoticeKind, step: string | null): boolean {
  return UPDATES.some((update) => update === step) || LIMITS.includes(kind);
}

/** Whether Hail or another machine ends this stop, without a fix and without a person. */
function endsByItself({ stop, reason, routeTo, holdsNobody }: Blocker): boolean {
  if (holdsNobody === true) return false;
  if (stop === "route") return UPDATES.includes(routeTo) || REVIEWS.includes(routeTo);
  if (stop === "refuse" || stop === "skip") return false;
  return ENDS_BY_ITSELF.has(reason);
}

/**
 * Pure. `turn`: it is about to merge or to be brought up to date, so it
 * joins and may have to wait. `keep`: a machine is at work on it (a check, a
 * review of the new commit) and it keeps the place it has, without getting
 * one. `leave`: it needs a fix or a person, so it holds nobody back, and
 * comes back at the end.
 *
 * The reason decides, not the kind of stop: a pending check and a missing
 * approval are both a `park`. And every reason counts, not only the one the
 * gate acts on: with a pending check and a missing approval a person is needed.
 */
export function lineMove(decision: GateDecision): LineMove {
  if (decision.kind === "merge") return "turn";
  if (!decision.blockers.every(endsByItself)) return "leave";
  return decision.kind === "route" && UPDATES.includes(decision.routeTo) ? "turn" : "keep";
}
