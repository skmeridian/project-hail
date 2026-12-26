/**
 * What the gate and the merge would have done in shadow mode, kept in one
 * place for the operator who compares Hail with what really happened.
 * Written, never read, by the pipeline.
 */
import { LeaseLostError, RateLimitedError, TransientError } from "../../core/types.js";
import type { HandlerContext } from "../../core/types.js";
import type {
  ReplaceOnly,
  ShadowDecision,
  ShadowNotice,
  ShadowReason,
  ShadowReviewUsed,
} from "../../core/shadowDecisions.js";
import { writeModeOf } from "../../forge/writeGuard.js";
import { APPROVAL_WAITS } from "../merge/eligibility.js";
import { DEFAULT_MAX_COMMENT_CHARS, guardOutbound } from "../outboundGuard.js";
import type { Blocker, Notice, NoticeKind, PrSnapshot } from "../types.js";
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
  /** The commit that is judged, when it is not the head: a stored fix built on it. */
  readonly commit?: string;
}

/** A decision without what {@link recordDecision} knows by itself. */
export type Judgement = Pick<ShadowDecision, "outcome"> &
  Partial<Omit<ShadowDecision, "threadKey" | "headSha" | "commitSha" | "outcome" | "notice">> & {
    readonly notice?: Notice | null;
    /** Only takes the place of an older answer at the head, which no longer holds. */
    readonly onlyReplace?: ReplaceOnly;
  };

/** A fact could not be read just now. The job is retried; until then nothing is decided. */
export class UndecidedError extends TransientError {
  constructor(
    message: string,
    /** The condition whose fact is missing. */
    readonly missing: ShadowReason,
    options: ConstructorParameters<typeof TransientError>[1] = {},
  ) {
    super(message, options);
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
 * A notice that only announces a wait (people have to approve again after
 * Hail's own push) has the reason of that wait, which stays an open condition.
 *
 * A wait for approvals says how many are missing and who can give them, so
 * that a quiet wait is no riddle.
 *
 * Invariant: `would-merge` only without any blocker and any notice.
 */
export function judge(
  blockers: readonly Blocker[],
  notice: Pick<Notice, "reason"> | null = null,
): Pick<ShadowDecision, "outcome" | "because" | "onlyIf"> {
  const quiet = ({ stop }: Blocker): boolean => stop === "park" || stop === "wait";
  const code = ({ predicate, reason, base }: Blocker): ShadowReason => ({
    ...{ condition: predicate, reason },
    ...(base === undefined ? {} : { base }),
  });
  const because = blockers.filter((blocker) => !quiet(blocker)).map(code);
  if (notice !== null && !blockers.some(({ reason }) => reason === notice.reason)) {
    because.push({ condition: "stop", reason: notice.reason });
  }
  const onlyIf = blockers.filter(quiet).map((blocker) => ({
    ...code(blocker),
    ...(APPROVAL_WAITS.includes(blocker.reason) ? { missing: blocker.message } : {}),
  }));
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

/**
 * The open condition on a code host that cannot tell its rules. The gate
 * passes there, because a live merge is refused by the host itself; in shadow
 * mode no merge is tried, so nobody was asked. The configuration check says
 * the same per repository (`unreadHostRuleNotes`).
 */
export const RULES_UNCHECKED: ShadowReason = {
  condition: "host-rules",
  reason: "unchecked-on-this-forge",
};

/** Whether a judgement says that the merge would go ahead, now or once something is there. */
const wouldMerge = (outcome: ShadowDecision["outcome"]): boolean =>
  outcome === "would-merge" || outcome === "would-merge-if";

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
 * - `would-merge` only where the code host's rules about a merge were asked
 *   for. Everywhere else {@link RULES_UNCHECKED} stays open.
 * - Only codes of the host, commits, reviewer names, the cleaned name of a
 *   base branch and the host's own notice text are kept. No other text of the
 *   pull request.
 */
export async function recordDecision(at: DecisionTarget, judged: Judgement): Promise<void> {
  const { deps, ctx, scope, threadKey, head } = at;
  if (writeModeOf(scope.host, scope.repo) !== "shadow") return;
  const unchecked = wouldMerge(judged.outcome) && scope.host.checks.requiredFor === undefined;
  const open = withReviewers(at, judged.onlyIf ?? []);
  const decision: ShadowDecision = {
    ...{ threadKey, headSha: head, commitSha: at.commit ?? head },
    outcome: unchecked ? "would-merge-if" : judged.outcome,
    because: judged.because ?? [],
    onlyIf: unchecked ? [...open, RULES_UNCHECKED] : open,
    ...{ review: judged.review ?? null, external: judged.external ?? null },
    ...(judged.vulnerabilities === undefined ? {} : { vulnerabilities: judged.vulnerabilities }),
    resolvedByFix: judged.resolvedByFix ?? 0,
    notice: judged.notice == null ? null : unposted(judged.notice),
  };
  // By the database's clock. A job that was given to another worker was taken up before that one.
  const takenUp = ctx.job.claimedAt ?? deps.clock.now();
  if (!(await deps.shadowDecisions.record(decision, takenUp, judged.onlyReplace))) return;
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
 * What a stop amounts to, per notice kind: `undecided` where Hail itself did
 * not get to a judgement, `would-not-merge` where something stands against the
 * merge, null for a notice that stops nothing. Every kind has an answer, or
 * this does not compile.
 */
export const STOP_OUTCOME: Readonly<Record<NoticeKind, "would-not-merge" | "undecided" | null>> = {
  "gate-blocked": "would-not-merge",
  "review-unusable": "undecided",
  "fix-failed": "would-not-merge",
  "fix-rejected": "would-not-merge",
  "conflict-unresolved": "would-not-merge",
  "external-review-stalled": "would-not-merge",
  "budget-exhausted": "would-not-merge",
  "limit-reached": "would-not-merge",
  "limit-parked": "would-not-merge",
  "runner-unavailable": "undecided",
  "config-invalid": "would-not-merge",
  "job-failed": "undecided",
  "wait-expired": "would-not-merge",
  // The next event goes on with the work.
  "work-lost": null,
  ...{ "budget-warning": null, "limit-warning": null, merged: null, resumed: null },
  // The step stays queued and starts by itself, so nothing was decided or stopped.
  "step-waiting": null,
  // The pull request waits and goes on by itself.
  "runner-paused": null,
  "approval-needed": null,
};

/** Stops that only shadow mode knows. A live run would have pushed the commit and gone on. */
const ONLY_IN_SHADOW: readonly string[] = ["shadow-commit-gone", "shadow-commit-too-large"];

/** The notice as it may be kept: the error text of a failed job stays out, the rest is guarded as for a post. */
function kept(notice: Notice, commandTags: readonly string[]): Notice {
  const guard = (text: string): string =>
    guardOutbound(text, { origin: "untrusted", maxChars: DEFAULT_MAX_COMMENT_CHARS, commandTags })
      .text;
  const why =
    notice.kind === "job-failed"
      ? `The job ${notice.step ?? "of a step"} failed: ${notice.reason}.`
      : guard(notice.why);
  return { ...notice, what: guard(notice.what), why, actions: notice.actions.map(guard) };
}

/**
 * Records a stop whose notice was held back, at the head the notice is about.
 * Called where every notice passes, so a pull request that stops before the
 * gate has its row too, whichever step stopped it.
 *
 * Invariants:
 * - A row that already holds this notice stays: the gate and the merge know
 *   every reason, the notice only the first.
 * - A gate notice that announces a wait does not turn that open condition
 *   into a reason against the merge, however late the notice job runs.
 * - Reasons that a failed read left behind stay beside the notice of the
 *   failure they led to.
 */
export async function recordStop(at: DecisionTarget, notice: Notice): Promise<void> {
  const { deps, scope, threadKey } = at;
  const { kind, reason, head } = notice;
  const outcome = ONLY_IN_SHADOW.includes(reason) ? "undecided" : STOP_OUTCOME[kind];
  if (outcome === null || writeModeOf(scope.host, scope.repo) !== "shadow") return;
  const known = await deps.shadowDecisions.read(threadKey, head);
  if (known?.notice?.kind === kind && known.notice.reason === reason) return;
  if (kind === "gate-blocked" && known?.onlyIf.some((open) => open.reason === reason)) return;
  const explained =
    outcome === "undecided" && known?.outcome === "undecided" && known.notice === null;
  await recordDecision(
    { ...at, head, ...(known === null ? {} : { commit: known.commitSha }) },
    {
      outcome,
      because: explained ? known.because : [{ condition: notice.step ?? "stop", reason }],
      ...(known === null ? {} : { review: known.review, external: known.external }),
      notice: kept(notice, Object.values(scope.settings.tags)),
    },
  );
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
