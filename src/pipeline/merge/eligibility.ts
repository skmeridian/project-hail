/**
 * How the merge consumes the gate's answer. Merge eligibility is decided in
 * one place, `universalGate` in `src/pipeline/gate`; nothing here evaluates a
 * condition the gate evaluates.
 */
import { decideStop } from "../gate/evaluate.js";
import { DEFAULT_GATE_CONFIG } from "../gate/inputs.js";
import type { GateConfig } from "../gate/inputs.js";

import type { MergePrecondition, PreconditionContext } from "./refusal.js";
import { NOT_MERGED, refusal } from "./refusal.js";
import type { MergeConfig, MergeRefusal } from "./types.js";

/**
 * The gate settings a repository's merge policy implies. The caller builds
 * the gate with these, so the gate knows whether this merge needs an
 * up-to-date branch and who may update it.
 *
 * Invariant: it only tightens `base`. Being up to date is required when the
 * base, the sync policy or the `fast-forward` strategy requires it.
 */
export function gateConfigForMerge(
  config: Pick<MergeConfig, "sync" | "strategy">,
  base: GateConfig = DEFAULT_GATE_CONFIG,
): GateConfig {
  return {
    ...base,
    requireUpToDate:
      base.requireUpToDate || config.sync.requireUpToDate || config.strategy === "fast-forward",
    sync: config.sync.policy,
  };
}

const UNREAD_ACTIONS: readonly string[] = [
  "Check the code host's status and the bot's permissions.",
  "Ask for a retry once the problem is fixed; Hail reads everything again.",
];

/** What a person can do about each gate refusal. Wording only: it decides nothing. */
const ACTIONS: Readonly<Record<string, readonly string[]>> = {
  hold: ["Remove the hold from the description when the pull request may merge."],
  "changes-requested": [
    "Address the reviewer's request and push, or ask the reviewer to withdraw it.",
  ],
  "budget-exhausted": ["Raise the budget or resume the pull request, then ask for a retry."],
  "external-stalled": ["Ask the external reviewer again, or change the reviewer configuration."],
  "threads-unresolved": ["Answer and resolve the open review threads."],
  "secrets-found": [
    "Remove the value from the change and rotate the credential if it was real.",
    "If it is a false positive, add an allow-list entry on the base branch.",
  ],
  "vulns-blocked": ["Update or replace the affected dependency."],
  "checks-red": [
    "Fix the failing checks and push, or re-run them if the failure is not in the code.",
  ],
  "behind-base-human": ["Merge the base branch into this branch (do not rebase), then push."],
};

/**
 * The gate says "mergeability unknown: wait". The merge bounds that wait: it
 * says when to look again and, once the head is older than the configured
 * limit, tells a person once and keeps waiting. Either way nothing merges.
 */
function boundedMergeabilityWait(ctx: PreconditionContext, predicate: string): MergeRefusal {
  const since = ctx.facts.headSince?.getTime();
  const limit = Math.max(0, ctx.config.mergeabilityWaitMs);
  if (since !== undefined && !Number.isNaN(since) && ctx.now.getTime() - since < limit) {
    return refusal(ctx, predicate, "mergeability-unknown", "wait", {
      retryAt: new Date(since + limit),
    });
  }
  return refusal(ctx, predicate, "mergeability-stuck", "park", {
    say: {
      what: "The pull request is waiting and has not been merged.",
      why: "The code host has not said whether this pull request can merge, for longer than the configured wait.",
      actions: [
        "Open the pull request on the code host; viewing it or pushing an empty commit usually makes the host recompute.",
        "Hail continues by itself once the code host answers.",
      ],
    },
  });
}

/**
 * The gate passed, on a snapshot read immediately before this decision, for
 * exactly the expected head.
 *
 * Invariants:
 * - The gate's result is the only source of eligibility. A blocked result is
 *   passed on as it is: the first blocker's predicate, reason, stop and
 *   route, with a notice exactly when the gate's stop taxonomy says so. The
 *   one adjustment is the wait on "mergeability unknown", which the merge
 *   bounds in time; it stays a block.
 * - A pass counts only for the head it names. A pass for another head, or a
 *   merge requested without a head, merges nothing.
 */
export const eligible: MergePrecondition = {
  id: "gate",
  check(ctx) {
    if (ctx.facts.expectedHead === "") {
      return refusal(ctx, "gate", "head-unknown", "refuse", {
        say: {
          what: NOT_MERGED,
          why: "The merge was requested without naming the commit that was reviewed.",
          actions: ["Ask for a retry; Hail evaluates the pull request again from the start."],
        },
      });
    }
    const decision = decideStop(ctx.facts.eligibility);
    if (decision.kind === "merge") {
      // A new head gets its own review and its own gate; a pass for it says nothing here.
      return decision.head === ctx.facts.expectedHead
        ? null
        : refusal(ctx, "gate", "head-moved", "skip");
    }
    const { blocker } = decision;
    if (blocker.reason === "mergeability-unknown") {
      return boundedMergeabilityWait(ctx, blocker.predicate);
    }
    return refusal(ctx, blocker.predicate, blocker.reason, decision.kind, {
      ...(decision.kind === "route" ? { routeTo: decision.routeTo } : {}),
      ...(decision.notice
        ? {
            say: {
              what: NOT_MERGED,
              why: blocker.message,
              actions: ACTIONS[blocker.reason] ?? UNREAD_ACTIONS,
            },
          }
        : {}),
    });
  },
};
