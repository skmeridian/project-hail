/** The one message a pull request gets when nothing is missing but an approval that only Hail asks for. */
import { RunnersPausedError, isLeaseNotHeld } from "../../core/types.js";
import type { HandlerContext } from "../../core/types.js";
import { quotedPath } from "../limits/conflictTries.js";
import { buildNotice } from "../notices.js";
import type { ApprovalAsk, Blocker, Notice } from "../types.js";
import type { Scope } from "./common.js";
import type { HandlerDeps } from "./deps.js";
import { isDone, markDone } from "./effect.js";
import { OffFoundError } from "./post.js";
import { postNotice } from "./postNotice.js";
import { SCANS } from "./scan.js";
import type { ScanFacts } from "./scan.js";

/** Effect kind: this pull request was told that an approval is needed, key the reason ({@link ApprovalAsk.id}). Not bound to a head. */
export const APPROVAL_ASKED_EFFECT = "approval-asked";
/** Paths named per reason. */
const MAX_PATHS = 3;

/**
 * What to ask for: the blockers, when each of them is an approval that only
 * Hail asks for and no scan is still to come; otherwise null. Pure.
 *
 * Invariant: nothing is said while anything else is missing. Something a
 * machine or the author still has to do may change what must be approved, and
 * an approval the code host asks for is already visible there.
 */
export function onlyApprovalsMissing(
  blockers: readonly Blocker[],
  scans: ScanFacts,
): readonly Blocker[] | null {
  const outstanding = SCANS.some((scan) => scans[scan]?.outcome === "pending");
  const own = blockers.length > 0 && blockers.every(({ asks }) => (asks ?? []).length > 0);
  return own && !outstanding ? blockers : null;
}

/** A path as inline code: it can carry no link, no line of its own and no command. */
const asCode = (path: string): string =>
  `\`${quotedPath(path).slice(1, -1).replaceAll("`", "?")}\``;

function pathsOf({ rule, paths = [] }: ApprovalAsk): string {
  if (paths.length === 0) return "";
  const named = paths.slice(0, MAX_PATHS).map(asCode).join(", ");
  return ` Files${rule === undefined ? "" : ` for ${rule}`}: ${named}${paths.length > MAX_PATHS ? " and others" : ""}.`;
}

/**
 * Builds the notice. Pure. File names are the only text of the pull request
 * in it: quoted, a few at most.
 */
export function approvalNotice(
  threadKey: string,
  head: string,
  reason: string,
  blockers: readonly Blocker[],
): Notice {
  return buildNotice({
    ...{ kind: "approval-needed", threadKey, head, reason },
    what: "This pull request waits for the approval of a person. Hail asks for it, not the code host, and nothing else is missing.",
    why: blockers
      .map(({ message, asks = [] }) => `${message}${asks.map(pathsOf).join("")}`)
      .join(" "),
    actions: [
      "Somebody other than the author who may approve merges (a maintainer by default) checks the change and approves this commit on the code host. Hail then goes on by itself.",
      "An approval counts for this commit only. After a new commit, check these points again.",
    ],
  });
}

/**
 * Tells the pull request once that it waits for an approval.
 *
 * Invariants:
 * - Once per pull request and reason, not per commit: a new commit that needs
 *   the approval for reasons already told posts nothing. A new reason does.
 * - The notice stands before its reasons are recorded as told, so a crash in
 *   between repeats the record and not the post.
 * - It is not a stop: the wait stays, and an approval wakes the gate.
 * - A post that fails is logged and changes nothing about the wait. The
 *   gate's next look tries again.
 */
export async function askForApproval(
  deps: HandlerDeps,
  ctx: HandlerContext,
  scope: Scope,
  at: { readonly threadKey: string; readonly head: string },
  blockers: readonly Blocker[],
): Promise<void> {
  const { threadKey, head } = at;
  const fact = (id: string) => ({ threadKey, kind: APPROVAL_ASKED_EFFECT, key: id });
  try {
    const fresh: { readonly id: string; readonly reason: string }[] = [];
    for (const { reason, asks = [] } of blockers) {
      for (const { id } of asks) {
        if (!(await isDone(deps, scope, fact(id)))) fresh.push({ id, reason });
      }
    }
    const [first] = fresh;
    if (first === undefined) return;
    const notice = approvalNotice(threadKey, head, first.reason, blockers);
    const ids = fresh.map(({ id }) => id).sort();
    const result = await postNotice(deps, ctx, scope, notice, `approval-needed:${ids.join(",")}`);
    ctx.log.event("notice.waiting", { notice: notice.kind, reason: notice.reason, head, result });
    if (result === "no-consent" || result === "not-owned") return;
    for (const id of ids) await markDone(deps, scope, fact(id));
  } catch (error) {
    if (error instanceof OffFoundError || error instanceof RunnersPausedError) throw error;
    if (isLeaseNotHeld(error)) throw error;
    ctx.log.event("notice.waiting-failed", {
      head,
      error: error instanceof Error ? error.name : "unknown",
    });
  }
}
