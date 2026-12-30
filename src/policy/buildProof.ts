/** What a pull request that Hail built still has to prove before the merge. Pure. */
import type { BotAccounts } from "../forge/types.js";
import type { GateContext } from "../pipeline/gate/inputs.js";
import type { Blocker, GatePredicate, Readable } from "../pipeline/types.js";
import { APPROVER_ROLE, approvalState, humanApprovalsAtHead } from "./rules/text.js";

/** The id of the predicate built by {@link buildProofPredicate}. */
export const BUILD_PROOF_PREDICATE_ID = "build-proof";

/** What is open that checks can settle, in plain words. */
const BY_CHECKS: ReadonlyMap<string, string> = new Map([
  ["red-base", "A check of the build failed without the change too."],
  ["known-failures", "Tests failed in the build that failed without the change too."],
]);

/** What only a person can settle. A kind that is not known here is one of them. */
const byPerson = (kind: string): string =>
  kind === "not-proven"
    ? "No test could be shown that fails without the change."
    : "Hail cannot tell what the build still has to prove.";

/** Why the required checks of the head prove nothing, or null when they do. */
function checksFallShort({ inputs }: GateContext, base: "contained" | "queue" | "open") {
  const { checks } = inputs;
  const results = checks.verdict === "green" ? checks.results : undefined;
  if (results === "none") return "No check is required here.";
  if (results !== "success" && !(results === "success-or-queue" && base === "queue")) {
    return "Not every required check succeeded on this commit; a skipped one proves nothing.";
  }
  return base === "open"
    ? "The required checks succeeded, but the branch may lack the newest commits of its base, and no merge queue tests the result."
    : null;
}

/**
 * The gate's condition on a pull request that Hail built.
 *
 * Invariants:
 * - It passes when nothing was left open, or when a person who may approve a
 *   merge approved exactly this head. See {@link humanApprovalsAtHead}.
 * - A check or tests that failed without the change as well are also settled
 *   by the required checks: each one succeeded on this head, and either the
 *   head contains the tip of its base or a merge queue tests the result. A
 *   skipped check counts only when the configuration says that it runs in the
 *   queue alone, and only with a queue.
 * - That no test proves the change is never settled by checks: they passed
 *   without such a test.
 * - What is open is read from Hail's record of the build. Unread is a wait.
 */
export function buildProofPredicate(bots: BotAccounts): GatePredicate<GateContext> {
  const block = (reason: string, message: string, stop: "park" | "wait"): Blocker => ({
    ...{ predicate: BUILD_PROOF_PREDICATE_ID, reason, message, stop },
  });
  return {
    id: BUILD_PROOF_PREDICATE_ID,
    inputs: ["pr"],
    onUnreadable: "wait",
    onFail: "park",
    recheckAtMerge: true,
    check(snapshot, context) {
      const { pr, approval, approverRoles, mergeability } = snapshot;
      const { buildOpen } = context.inputs;
      if (buildOpen === undefined) return "pass";
      const waitFor = (read: Extract<Readable<unknown>, { ok: false }>, what: string): Blocker => ({
        ...block(
          read.why === "rate-limited" ? "rate-limited" : "build-proof-unread",
          `Could not read ${what}, which this pull request needs.`,
          "wait",
        ),
        ...(read.why === "rate-limited" && read.retryAt !== undefined
          ? { retryAt: read.retryAt }
          : {}),
      });
      if (!buildOpen.ok) {
        return waitFor(buildOpen, "what the build still has to prove");
      }
      if (buildOpen.value.length === 0) return "pass";
      const base = !mergeability.ok
        ? "open"
        : mergeability.value.baseHasQueue === true
          ? "queue"
          : mergeability.value.behindBase === false
            ? "contained"
            : "open";
      const short = checksFallShort(context, base);
      const kinds = [...new Set(buildOpen.value)];
      const left = kinds.filter((kind) => !BY_CHECKS.has(kind) || short !== null);
      if (left.length === 0) return "pass";
      const lacks = (read: Extract<Readable<unknown>, { ok: false }>): Blocker =>
        waitFor(read, "the approvals");
      if (!pr.ok) return lacks(pr);
      if (!approval.ok) return lacks(approval);
      if (!approverRoles.ok) return lacks(approverRoles);
      const roles = approverRoles.value;
      const have = humanApprovalsAtHead(pr.value, approval.value, roles, bots);
      const state = approvalState(have, 1);
      if (state === "met") return "pass";
      if (state === "unread") {
        return {
          ...block("build-proof-approver-unread", `Could not read ${APPROVER_ROLE}.`, "wait"),
          ...(roles.some((one) => one.mayPass === true) ? {} : { holdsNobody: true as const }),
        };
      }
      const said = left.map((kind) => BY_CHECKS.get(kind) ?? byPerson(kind));
      const why = left.some((kind) => BY_CHECKS.has(kind)) && short !== null ? [short] : [];
      return {
        ...block(
          "build-unproven",
          `${[...said, ...why].join(" ")} So this commit needs the approval of a person who may approve merges.`,
          "park",
        ),
        asks: left.map((kind) => ({ id: `${BUILD_PROOF_PREDICATE_ID}:${kind}` })),
      };
    },
  };
}
