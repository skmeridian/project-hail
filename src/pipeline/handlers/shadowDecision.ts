/**
 * What the gate and the merge would have done in shadow mode, kept in one
 * place for the operator who compares Hail with what really happened.
 * Written, never read, by the pipeline.
 */
import { LeaseLostError, RateLimitedError, TransientError } from "../../core/types.js";
import type { HandlerContext } from "../../core/types.js";
import type {
  ShadowDecision,
  ShadowNotice,
  ShadowReason,
  ShadowReviewUsed,
} from "../../core/shadowDecisions.js";
import { writeModeOf } from "../../forge/writeGuard.js";
import type { Blocker, Notice, PrSnapshot } from "../types.js";
import type { Scope } from "./common.js";
import type { GateDeps } from "./gateFacts.js";

/** What a decision is about. */
export interface DecisionTarget {
  readonly deps: GateDeps;
  readonly ctx: HandlerContext;
  readonly scope: Scope;
  readonly threadKey: string;
  /** The head on the code host. */
  readonly head: string;
}

/** A decision without what {@link recordDecision} knows by itself. */
export type Judgement = Pick<ShadowDecision, "outcome"> &
  Partial<Omit<ShadowDecision, "threadKey" | "headSha" | "outcome" | "notice">> & {
    readonly notice?: Notice | null;
  };

/** A fact could not be read just now. The job is retried; until then nothing is decided. */
export class UndecidedError extends TransientError {
  constructor(
    message: string,
    /** The condition whose fact is missing. */
    readonly missing: ShadowReason,
  ) {
    super(message);
    this.name = "UndecidedError";
  }
}

/**
 * What the blockers of one evaluation amount to. A `park` or a `wait` is a
 * fact that is not there yet, so it makes the decision conditional; whatever
 * refuses or sends the pull request back stands against the merge, and so
 * does the reason of a notice that no blocker names (a limit of the loop, a
 * wait that lasted too long). Pure.
 *
 * Invariant: `would-merge` only without any blocker and any notice.
 */
export function judge(
  blockers: readonly Blocker[],
  notice: Pick<Notice, "reason"> | null = null,
): Pick<ShadowDecision, "outcome" | "because" | "onlyIf"> {
  const quiet = ({ stop }: Blocker): boolean => stop === "park" || stop === "wait";
  const code = ({ predicate, reason }: Blocker): ShadowReason => ({ condition: predicate, reason });
  const because = blockers.filter((blocker) => !quiet(blocker)).map(code);
  if (notice !== null && !because.some(({ reason }) => reason === notice.reason)) {
    because.push({ condition: "stop", reason: notice.reason });
  }
  const onlyIf = blockers.filter(quiet).map(code);
  const outcome =
    because.length > 0 ? "would-not-merge" : onlyIf.length > 0 ? "would-merge-if" : "would-merge";
  return { outcome, because, onlyIf };
}

/** The reviews a decision on `snapshot` used, each with its commit. Pure. */
export function reviewsUsed(snapshot: PrSnapshot): Pick<ShadowDecision, "review" | "external"> {
  const { internalVerdict, externalVerdict } = snapshot;
  const own = internalVerdict.ok ? internalVerdict.value : null;
  const chain = externalVerdict.ok ? externalVerdict.value : null;
  const external = (sources: readonly string[], commit: string): ShadowReviewUsed => ({
    source: [...new Set(sources)].join(", "),
    ...{ commit, verdict: chain?.kind ?? "" },
  });
  return {
    review: own === null ? null : { source: own.source, commit: own.headSha, verdict: own.verdict },
    external:
      chain?.kind === "approved"
        ? external(chain.by, chain.at)
        : chain?.kind === "changes"
          ? external(
              chain.findings.map((finding) => finding.source),
              chain.at,
            )
          : null,
  };
}

/** Adds who would be asked to the open conditions that wait for an external review. */
function withReviewers(at: DecisionTarget, open: readonly ShadowReason[]): ShadowReason[] {
  return open.map((item) => {
    if (item.condition !== "external-review") return item;
    const names = at.deps.externalReview(at.scope.repo)?.chain.reviewers ?? [];
    return { ...item, names: [...names] };
  });
}

function unposted({ kind, reason, what, why, actions }: Notice): ShadowNotice {
  return { posted: false, kind, reason, what, why, actions: [...actions] };
}

/**
 * Stores what a live run would have done at a head, and logs it as
 * `shadow.gate-decided`.
 *
 * Invariants:
 * - Nothing is stored or logged unless the repository is in shadow mode now.
 * - One row per pull request and head; one log line per change of it, so a
 *   gate that waits and looks again says the same thing once.
 * - Only codes of the host, commits, reviewer names and the host's own notice
 *   text are kept. No text of the pull request.
 */
export async function recordDecision(at: DecisionTarget, judged: Judgement): Promise<void> {
  const { deps, ctx, scope, threadKey, head } = at;
  if (writeModeOf(scope.host, scope.repo) !== "shadow") return;
  const decision: ShadowDecision = {
    ...{ threadKey, headSha: head, commitSha: judged.commitSha ?? head },
    outcome: judged.outcome,
    because: judged.because ?? [],
    onlyIf: withReviewers(at, judged.onlyIf ?? []),
    ...{ review: judged.review ?? null, external: judged.external ?? null },
    resolvedByFix: judged.resolvedByFix ?? 0,
    notice: judged.notice == null ? null : unposted(judged.notice),
  };
  if (!(await deps.shadowDecisions.record(decision, deps.clock.now()))) return;
  const codes = (list: readonly ShadowReason[]): string[] =>
    list.map(({ condition, reason }) => `${condition}:${reason}`);
  ctx.log.event("shadow.gate-decided", {
    ...{ head, commit: decision.commitSha, outcome: decision.outcome },
    ...{ because: codes(decision.because), onlyIf: codes(decision.onlyIf) },
    ...{ review: decision.review?.verdict ?? null, external: decision.external?.verdict ?? null },
    notice: decision.notice?.reason ?? null,
  });
}

/**
 * Runs one decision, and when it ends in an error records that nothing was
 * decided and which fact was missing. The error goes on to the worker.
 *
 * Invariant: the row is written at the first failed try, not after the last,
 * so it is there however the job ends. A later try that succeeds replaces it.
 */
export async function orUndecided<T>(at: DecisionTarget, decide: () => Promise<T>): Promise<T> {
  try {
    return await decide();
  } catch (error) {
    // Another worker has the job now, and says what comes of it.
    if (error instanceof LeaseLostError) throw error;
    const missing =
      error instanceof UndecidedError
        ? error.missing
        : {
            condition: "facts",
            reason: error instanceof RateLimitedError ? "rate-limited" : "unreadable",
          };
    try {
      await recordDecision(at, { outcome: "undecided", because: [missing] });
    } catch {
      // The database may be the very thing that failed. The job's own error matters more.
      at.ctx.log.event("shadow.decision-lost", { head: at.head, reason: missing.reason });
    }
    throw error;
  }
}
