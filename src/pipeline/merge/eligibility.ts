/**
 * How the merge consumes the gate's answer. Merge eligibility is decided in
 * one place, the gate in `src/pipeline/gate`; nothing here evaluates a
 * condition the gate evaluates, and nothing here accepts an answer the gate
 * did not give.
 */
import { createGate, decideStop } from "../gate/evaluate.js";
import type { AnyPredicate, Gate } from "../gate/evaluate.js";
import { DEFAULT_GATE_CONFIG } from "../gate/inputs.js";
import type { GateConfig, GateInputs } from "../gate/inputs.js";
import { UNIVERSAL_PREDICATES } from "../gate/predicates.js";
import { tagHint } from "../notices.js";
import type { Blocker, Notice, PrSnapshot } from "../types.js";

import type { MergePrecondition, PreconditionContext } from "./refusal.js";
import { NOT_MERGED, refusal, unreadActions } from "./refusal.js";
import type { Eligibility, MergeConfig, MergeFacts, MergeRefusal } from "./types.js";

/** The part of a merge policy the gate needs. */
export type MergeGatePolicy = Pick<
  MergeConfig,
  | "sync"
  | "strategy"
  | "mode"
  | "allowUnreviewed"
  | "externalReviewRequired"
  | "checksWaitMs"
  | "externalWaitMs"
  | "mergeabilityWaitMs"
>;

/** People need more time than machines: how long approvals of a head are waited for. */
const APPROVALS_WAIT_MS = 14 * 24 * 60 * 60_000;

/**
 * The reasons of a stop that waits for people to approve the current head:
 * the code host's rules, and the optional rules that only an approval meets.
 * An approval wakes the gate, and they all wait equally long.
 */
export const APPROVAL_WAITS: readonly string[] = [
  "approvals-missing",
  "rule-human-approvals",
  "rule-dependency-added-needs-approval",
  "rule-visual-approval",
  "risky-change-unapproved",
  "build-unproven",
];

/** Whether the merge policy lets only a branch that contains the tip of its base be merged. Pure. */
export function needsUpToDate(config: Pick<MergeGatePolicy, "sync" | "strategy">): boolean {
  return config.sync.requireUpToDate || config.strategy === "fast-forward";
}

/**
 * The gate settings a repository's merge policy implies.
 *
 * Invariant: it only tightens `base`. Being up to date is required when the
 * base, the sync policy or the `fast-forward` strategy requires it. Which
 * review stages are required is the base's (the repository's review
 * policy); the merge policy's `externalReviewRequired` can only switch the
 * external stage on. Merging while no stage is required needs `allowUnreviewed`
 * from either, unless the mode leaves the merge to a person.
 * The sync policy and the limits of the waits on checks, external reviewers
 * and mergeability are the merge policy's own, stated explicitly.
 */
export function gateConfigForMerge(
  config: MergeGatePolicy,
  base: GateConfig = DEFAULT_GATE_CONFIG,
): GateConfig {
  return {
    ...base,
    requireUpToDate: base.requireUpToDate || needsUpToDate(config),
    sync: config.sync.policy,
    // A chain the merge policy says exists is required unless the review policy already says more.
    externalReview:
      config.externalReviewRequired && base.externalReview === "off"
        ? "required"
        : base.externalReview,
    allowUnreviewed: base.allowUnreviewed === true || config.allowUnreviewed === true,
    plannedMerge: { mode: config.mode, strategy: config.strategy },
    mergeWrites: config.mode !== "manual" && config.mode !== "dry-run",
    expiryMs: {
      ...Object.fromEntries(APPROVAL_WAITS.map((reason) => [reason, APPROVALS_WAIT_MS])),
      ...base.expiryMs,
      "checks-pending": config.checksWaitMs,
      "checks-missing": config.checksWaitMs,
      "visual-check-pending": config.checksWaitMs,
      "external-pending": config.externalWaitMs,
      "mergeability-unknown": config.mergeabilityWaitMs,
    },
  };
}

/**
 * The gate of one repository: its merge policy's settings and ONE predicate
 * list (the universal predicates, or the list a policy composed from them),
 * bound together. The handler evaluates the gate with it and hands the same
 * object to {@link mergeFactsReader}, so the check at the merge point runs
 * exactly the predicates the gate ran.
 */
export function gateForMerge(
  config: MergeGatePolicy,
  base: GateConfig = DEFAULT_GATE_CONFIG,
  predicates: readonly AnyPredicate[] = UNIVERSAL_PREDICATES,
): Gate {
  return createGate(gateConfigForMerge(config, base), predicates);
}

/** Every answer {@link readEligibility} has given. Membership is the proof that the gate was asked. */
const ASKED = new WeakSet<Eligibility>();

/**
 * Asks the gate, on a snapshot and inputs read just now, whether the pull
 * request may merge at `expectedHead`.
 *
 * Invariant: this is the only way to make an {@link Eligibility} the merge
 * accepts. The answer is the gate's re-check: every predicate of the bound
 * list, and a quiet end when the head is no longer the expected one.
 */
export function readEligibility(
  gate: Gate,
  snapshot: PrSnapshot,
  inputs: GateInputs,
  expectedHead: string,
): Eligibility {
  const answer: Eligibility = Object.freeze({
    expectedHead,
    result: gate.recheck(snapshot, inputs, expectedHead),
  });
  ASKED.add(answer);
  return answer;
}

/** The reads behind {@link mergeFactsReader}. Each is an IO boundary and is called once per decision. */
export interface MergeFactSources {
  readonly threadKey: string;
  readonly expectedHead: string;
  /** A new snapshot of the pull request. */
  snapshot(): Promise<PrSnapshot>;
  /** The other modules' results for the expected head. */
  inputs(expectedHead: string): Promise<GateInputs>;
  /** What only the merge reads. */
  mergeOnly(): Promise<Omit<MergeFacts, "threadKey" | "expectedHead" | "eligibility">>;
}

/**
 * Builds `MergeExecutorDeps.readFacts`: reads everything again and asks the
 * given gate. The caller cannot supply an eligibility of its own making, and
 * the predicates asked are the ones bound into `gate`.
 */
export function mergeFactsReader(gate: Gate, sources: MergeFactSources): () => Promise<MergeFacts> {
  return async () => {
    const { threadKey, expectedHead } = sources;
    const [snapshot, inputs, mergeOnly] = await Promise.all([
      sources.snapshot(),
      sources.inputs(expectedHead),
      sources.mergeOnly(),
    ]);
    const headSince = inputs.headSince ?? mergeOnly.headSince;
    const eligibility = readEligibility(gate, snapshot, { ...inputs, headSince }, expectedHead);
    return { ...mergeOnly, threadKey, expectedHead, eligibility };
  };
}

/** The place of the retry command's word in {@link ACTIONS}, filled in by {@link actionsFor}. */
const RETRY = "{retry}";

/**
 * What a person can do about each gate refusal. Wording only: it decides
 * nothing. Advice to try again is a sentence of its own: see {@link unreadActions}.
 */
const ACTIONS: Readonly<Record<string, readonly string[]>> = {
  hold: ["Remove the hold from the description when the pull request may merge."],
  "changes-requested": [
    "Address the request and ask the same reviewer to approve, or clear the review with the command shown above.",
  ],
  "budget-exhausted": [`Raise the budget or resume the pull request. Then comment ${RETRY}.`],
  "external-stalled": ["Ask the external reviewer again, or change the reviewer configuration."],
  "threads-unresolved": ["Answer and resolve the open review threads."],
  "secrets-found": [
    "Remove the value from the change and rotate the credential if it was real.",
    "If it is a false positive, or a generated file with a line that is too long to scan, add an allow-list entry on the base branch.",
  ],
  "vulns-blocked": ["Update or replace the affected dependency."],
  "checks-red": [
    "Fix the failing checks and push, or re-run them if the failure is not in the code.",
  ],
  "threads-unanswered": ["Reply on each resolved thread saying how it was addressed."],
  "behind-base-human": ["Merge the base branch into this branch (do not rebase), then push."],
  "required-unbound": [
    "Ask the operator to bind each required check to its producer in the checks configuration.",
  ],
  "unreviewed-merge": [
    "Ask the operator to switch a review stage on, or to set merge.allow_unreviewed for this repository.",
    "Or merge by hand.",
  ],
  draft: ["Mark the pull request ready for review when it may merge."],
  "checks-pending": [
    "Look at the checks that are still running or queued; re-run or cancel a stuck one.",
    "Hail continues by itself when the checks report.",
  ],
  "checks-missing": [
    "Check that the required checks are triggered for this branch, or correct the list of required checks.",
    "Hail continues by itself when the checks report.",
  ],
  "checks-workflow-outdated": [
    "Merge the base branch into this branch (do not rebase), then push. The checks run again with the current workflow file.",
  ],
  "checks-workflow-changed": [
    "Look at the change to the workflow file, then merge this pull request by hand.",
  ],
  "checks-workflow-differs": [
    "Bring the version of the workflow file that Hail compares with into this branch, or merge by hand.",
  ],
  "external-pending": [
    "Ask the external reviewer again, or check that it is installed and running.",
    `Comment ${RETRY} once it has answered.`,
  ],
  "new-comments": [
    "Check that a worker is running: a command in a comment was not handled.",
    `Comment ${RETRY}; Hail reads the comments again.`,
  ],
  "command-role-unread": [
    "Look at the pull request's comments for `on` and `off`, and answer them with a newer command.",
    `Check the code host's status and the bot's permissions. Then comment ${RETRY}.`,
  ],
  "mergeability-unknown": [
    "Open the pull request on the code host; viewing it or pushing an empty commit usually makes the host recompute.",
    "Hail continues by itself once the code host answers.",
  ],
  "base-drift-unknown": [
    "Open the pull request on the code host and check whether the branch is behind its base.",
    `Comment ${RETRY}; Hail reads everything again.`,
  ],
};

const EXPIRED = "-expired";

function actionsFor(reason: string, retryTag: string): readonly string[] {
  const base = reason.endsWith(EXPIRED) ? reason.slice(0, -EXPIRED.length) : reason;
  const actions = ACTIONS[base];
  if (actions === undefined) return unreadActions(retryTag);
  return actions.map((action) => action.replaceAll(RETRY, () => tagHint(retryTag)));
}

function noticeFor(ctx: PreconditionContext, reason: string, why: string): Notice {
  return {
    kind: "gate-blocked",
    threadKey: ctx.facts.threadKey,
    head: ctx.facts.expectedHead,
    reason,
    what: NOT_MERGED,
    why,
    actions: actionsFor(reason, ctx.config.retryTag),
  };
}

/**
 * A quiet stop from the gate (`park`, `wait`), passed on with the expiry the
 * gate gave it and the notice that is due at that expiry. The gate bounds
 * every quiet stop; one that arrives without an expiry is not trusted to end
 * and is refused with its notice now.
 */
function quietStop(
  ctx: PreconditionContext,
  blocker: Blocker,
  stop: "park" | "wait",
): MergeRefusal {
  const expired = `${blocker.reason}${EXPIRED}`;
  const onExpiry = noticeFor(
    ctx,
    expired,
    `${blocker.message} That has lasted longer than the configured limit.`,
  );
  const { predicate, reason, expiresAt } = blocker;
  if (expiresAt === undefined) {
    return { kind: "refusal", predicate, reason: expired, stop: "refuse", notice: onExpiry };
  }
  return {
    kind: "refusal",
    predicate,
    reason,
    stop,
    ...(stop === "wait" ? { retryAt: expiresAt } : {}),
    notice: null,
    expiresAt,
    onExpiry,
  };
}

const startAgain = (retryTag: string): string =>
  `Comment ${tagHint(retryTag)}; Hail evaluates the pull request again from the start.`;

/**
 * The gate passed, on a snapshot read immediately before this decision, for
 * exactly the expected head.
 *
 * Invariants:
 * - The gate's result is the only source of eligibility, and only a result
 *   that {@link readEligibility} produced for this expected head counts. An
 *   object built any other way merges nothing.
 * - A blocked result is passed on as it is: the first blocker's predicate,
 *   reason, stop and route. A refusal carries a notice; a `park` or a `wait`
 *   carries its expiry and the notice due then; `skip`, `retry` and `route`
 *   say nothing.
 * - A pass counts only for the head it names. A pass for another head, or a
 *   merge requested without a head, merges nothing.
 */
export const eligible: MergePrecondition = {
  id: "gate",
  check(ctx) {
    const { eligibility, expectedHead } = ctx.facts;
    if (expectedHead === "") {
      return refusal(ctx, "gate", "head-unknown", "refuse", {
        say: {
          what: NOT_MERGED,
          why: "The merge was requested without naming the commit that was reviewed.",
          actions: [startAgain(ctx.config.retryTag)],
        },
      });
    }
    if (!ASKED.has(eligibility) || eligibility.expectedHead !== expectedHead) {
      return refusal(ctx, "gate", "eligibility-unverified", "refuse", {
        say: {
          what: NOT_MERGED,
          why: "The merge was requested without an answer from the gate for this commit.",
          actions: [startAgain(ctx.config.retryTag)],
        },
      });
    }
    const decision = decideStop(eligibility.result);
    if (decision.kind === "merge") {
      // A new head gets its own review and its own gate; a pass for it says nothing here.
      return decision.head === expectedHead ? null : refusal(ctx, "gate", "head-moved", "skip");
    }
    const { blocker } = decision;
    if (decision.kind === "wait" && blocker.retryAt !== undefined) {
      // A rate limit: wait until the code host said to come back. It never becomes a refusal.
      return refusal(ctx, blocker.predicate, blocker.reason, "wait", { retryAt: blocker.retryAt });
    }
    if (decision.kind === "park" || decision.kind === "wait") {
      return quietStop(ctx, blocker, decision.kind);
    }
    return refusal(ctx, blocker.predicate, blocker.reason, decision.kind, {
      ...(decision.kind === "route" ? { routeTo: decision.routeTo } : {}),
      ...(decision.notice
        ? {
            say: {
              what: NOT_MERGED,
              why: blocker.message,
              actions: actionsFor(blocker.reason, ctx.config.retryTag),
            },
          }
        : {}),
    });
  },
};
