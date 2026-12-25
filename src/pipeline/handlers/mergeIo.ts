import type { EffectRecord } from "../../core/types.js";
import { RateLimited, isHostError } from "../../forge/types.js";
import type { PullRequest } from "../../forge/types.js";
import { isShadowed, writeModeOf } from "../../forge/writeGuard.js";
import { mergeFactsReader } from "../merge/eligibility.js";
import type { MergeAfter, MergeCallOutcome } from "../merge/result.js";
import type { MergeFacts, MergePlan, MergePrFacts } from "../merge/types.js";
import { DEFAULT_MAX_COMMENT_CHARS, guardOutbound } from "../outboundGuard.js";
import { readable } from "../types.js";
import type { Readable } from "../types.js";

import type { Scope } from "./common.js";
import { attempt } from "./gateFacts.js";
import type { GateDeps, GateFacts, GateSetup } from "./gateFacts.js";
import { headSince } from "./stageKit.js";

/** Effect kind of the merge of one head: key = the head, bound to it. Detail `{ mode, enqueuedAt?, absent? }`. */
export const MERGE_EFFECT = "merge";
/** Effect kind counting the confirmation reads of an unconfirmed merge: key = the head, detail `{ reads }`. */
export const MERGE_READ_EFFECT = "merge-read";
/** Effect kind of a merge-queue failure: key = the head it happened at, detail `{ reason }`. */
export const QUEUE_FAILURE_EFFECT = "merge-queue-failure";

/** The number stored under `field` of an effect's detail, or 0. */
export function countIn(row: EffectRecord | null, field: string): number {
  const value = row?.detail?.[field];
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : 0;
}

/** The pull request facts a merge decision reads, from a pull request read just now. */
export function prFacts(pr: PullRequest): MergePrFacts {
  return {
    number: pr.ref.number,
    state: pr.state,
    headSha: pr.headSha,
    headBranch: pr.headBranch,
    baseBranch: pr.baseBranch,
    headIsFork: pr.headIsFork,
    ...(pr.autoMerge === undefined ? {} : { autoMergeArmed: pr.autoMerge }),
    ...(pr.inMergeQueue === undefined ? {} : { inQueue: pr.inMergeQueue }),
  };
}

/** The pull request as read after a merge call. A failed read is unreadable, never a guess. */
export async function readAfter(scope: Scope): Promise<Readable<MergeAfter>> {
  const read = await attempt(() => scope.host.prs.get(scope.pr)).catch((): Readable<never> => ({
    ok: false,
    why: "unreadable",
  }));
  if (!read.ok) return read;
  const pr = read.value;
  return readable({
    state: pr.state,
    headSha: pr.headSha,
    ...(pr.mergeCommit === undefined ? {} : { mergeCommit: pr.mergeCommit }),
    ...(pr.inMergeQueue === undefined ? {} : { inQueue: pr.inMergeQueue }),
    ...(pr.autoMerge === undefined ? {} : { autoMergeArmed: pr.autoMerge }),
  });
}

/**
 * Assembles the facts of a merge decision: the snapshot and inputs read in
 * this job by the gate handler's own reader (`gateFacts`), asked of the gate
 * built from them (`setup`), plus what only the merge reads, read here.
 *
 * Invariant: the eligibility in the result was made by `readEligibility` on
 * the repository's one predicate list, immediately before the decision.
 */
export function readMergeFacts(
  deps: GateDeps,
  scope: Scope,
  setup: GateSetup,
  threadKey: string,
  expectedHead: string,
  gateFacts: GateFacts,
): Promise<MergeFacts> {
  const { host, repo } = scope;
  const fresh = (): Promise<GateFacts> => Promise.resolve(gateFacts);
  return mergeFactsReader(setup.gate, {
    threadKey,
    expectedHead,
    snapshot: async () => (await fresh()).snapshot,
    inputs: async () => (await fresh()).inputs,
    mergeOnly: async () => {
      const { snapshot } = await fresh();
      const pr = snapshot.pr;
      const pull = pr.ok ? pr.value : null;
      const [killSwitch, queueFailure, openPrsTargetingHead, trusted, since] = await Promise.all([
        attempt(() => deps.facts.killSwitch()),
        attempt(async () => {
          if (setup.merge.mode !== "queue") return null;
          const row = await deps.effects.get(threadKey, QUEUE_FAILURE_EFFECT, expectedHead);
          const reason = row?.detail?.["reason"];
          return typeof reason === "string" ? { head: expectedHead, reason } : null;
        }),
        attempt(async () => {
          if (pull === null) throw new Error("pull request unreadable");
          const open = await host.prs.list(repo, { state: "open", baseBranch: pull.headBranch });
          return open.filter((other) => other.ref.number !== pull.ref.number).length;
        }),
        pull === null
          ? false
          : ((await deps.facts.titleTrusted?.(pull).catch(() => false)) ?? false),
        headSince(deps, threadKey, expectedHead),
      ]);
      return {
        killSwitch,
        pr: pr.ok ? readable(prFacts(pr.value)) : pr,
        headSince: since,
        queueFailure,
        openPrsTargetingHead,
        title:
          pull === null
            ? { ok: false, why: "unreadable" }
            : readable({ text: pull.title, trusted }),
      };
    },
  })();
}

/** What a merge call did: the forge's answer, or `shadowed` when shadow mode held the write back. */
export type Sent = MergeCallOutcome | { readonly kind: "shadowed" };

function refusedBy(error: unknown): MergeCallOutcome {
  if (error instanceof RateLimited || isHostError(error, "rate_limited")) {
    return { kind: "rate-limited" };
  }
  const rejected = (
    code: Extract<MergeCallOutcome, { kind: "rejected" }>["code"],
  ): MergeCallOutcome => ({
    kind: "rejected",
    code,
  });
  if (isHostError(error, "head_moved")) return rejected("head-mismatch");
  if (isHostError(error, "conflict")) return rejected("conflict");
  if (isHostError(error, "not_mergeable")) return rejected("not-mergeable");
  if (isHostError(error, "protected_branch")) return rejected("protected-branch-refused");
  if (isHostError(error, "forbidden")) return rejected("forbidden");
  if (isHostError(error, "not_found")) return rejected("not-found");
  if (isHostError(error, "validation") || isHostError(error, "unsupported"))
    return rejected("other");
  // A timeout, a dropped connection, a server error: the write may or may not have happened.
  return { kind: "unknown" };
}

/**
 * Sends the one write of a plan through the guarded host and says what the
 * forge answered. Never throws for an answer it can describe.
 *
 * Invariants: the merge and the enqueue carry the plan's expected head; in
 * shadow mode nothing is sent (the guard logs `effect.would`) and the answer
 * is `shadowed`, which no caller records as a merge.
 */
export async function sendMerge(
  scope: Scope,
  plan: MergePlan,
  commandTags: readonly string[],
): Promise<Sent> {
  const { host, pr } = scope;
  const shadow = writeModeOf(host, scope.repo) === "shadow";
  try {
    switch (plan.mode) {
      case "direct": {
        if (plan.strategy === null || plan.strategy === "fast-forward") {
          return { kind: "rejected", code: "other" };
        }
        const merged = await host.prs.merge(pr, {
          method: plan.strategy,
          expectedHead: plan.expectedHead,
        });
        if (shadow || isShadowed(merged)) return { kind: "shadowed" };
        return merged.mergeCommit === undefined
          ? { kind: "ok" }
          : { kind: "ok", mergeCommit: merged.mergeCommit };
      }
      case "queue":
        if (host.mergeQueue === undefined) return { kind: "rejected", code: "other" };
        await host.mergeQueue.enqueue(pr, plan.expectedHead);
        return shadow ? { kind: "shadowed" } : { kind: "ok" };
      case "manual": {
        const body = guardOutbound(
          `Every merge condition holds at \`${plan.expectedHead.slice(0, 12)}\`. This pull request is ready for a person to merge.`,
          { origin: "host", maxChars: DEFAULT_MAX_COMMENT_CHARS, commandTags },
        ).text;
        await host.comments.post({ kind: "pr", ...pr }, body);
        return shadow ? { kind: "shadowed" } : { kind: "ok" };
      }
      case "auto-merge":
        // The forge contract has no call that arms auto-merge yet.
        return { kind: "rejected", code: "other" };
      case "dry-run":
        return { kind: "shadowed" };
    }
  } catch (error) {
    return refusedBy(error);
  }
}
