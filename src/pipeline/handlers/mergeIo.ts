import { LeaseLostError, TransientError, isLeaseNotHeld } from "../../core/types.js";
import type { Clock, EffectRecord } from "../../core/types.js";
import { RateLimited, isHostError } from "../../forge/types.js";
import type { HostErrorKind, PullRequest } from "../../forge/types.js";
import { isShadowed, WriteRefusedError, writeModeOf } from "../../forge/writeGuard.js";
import type { WriteMode } from "../../forge/writeGuard.js";
import { mergeFactsReader } from "../merge/eligibility.js";
import type { MergeAfter, MergeCallOutcome } from "../merge/result.js";
import type { HeadBranchUse, MergeFacts, MergePlan, MergePrFacts } from "../merge/types.js";
import { readable } from "../types.js";
import type { Readable } from "../types.js";
import { withFurtherSendCheck } from "../../util/sendCheck.js";
import type { FurtherSendCheck } from "../../util/sendCheck.js";

import { queuedNow } from "./common.js";
import type { Scope } from "./common.js";
import { attempt } from "./gateFacts.js";
import type { GateDeps, GateFacts, GateSetup } from "./gateFacts.js";
import { headSince } from "./stageKit.js";
import type { StageOutcome } from "./stageKit.js";

/**
 * Effect kind of the merge of one head: key = the head, bound to it. Detail
 * `{ mode, state, enqueuedAt?, absent?, waitingSince?, why? }`, with `state` one of
 * `merged`, `requested` (in the queue), `other-head`, `evicted`. An evicted
 * head has `waitingSince` while its checks run again, then `why`, the text of
 * its notice.
 */
export const MERGE_EFFECT = "merge";
/** Effect kind of the comment that marks a pull request ready for a person to merge: key = the head. */
export const READY_EFFECT = "merge-ready";
/** Effect kind counting the confirmation reads of an unconfirmed merge: key = the head, detail `{ reads }`. */
export const MERGE_READ_EFFECT = "merge-read";
/** Effect kind counting the merges of a head that waited too long for their turn: key = the head, detail `{ waits }`. */
export const MERGE_WAITED_EFFECT = "merge-waited";
/**
 * Effect kind counting the merges of a head that were given up because a fact
 * changed when their turn came: key = the head, detail `{ times }`.
 */
export const MERGE_CHANGED_EFFECT = "merge-changed";
/** Effect kind of the base branch a head was queued for: key = the head, detail `{ branch }`. */
export const QUEUED_BASE_EFFECT = "merge-queue-base";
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
  const read = await attempt(async () => {
    const pull = await scope.host.prs.get(scope.pr);
    const inMergeQueue = await queuedNow(scope.host, pull);
    return inMergeQueue === undefined ? pull : { ...pull, inMergeQueue };
  }).catch((): Readable<never> => ({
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
 * Who else uses the head branch of `pull`, read now. A pull request from a
 * fork that has a branch of the same name does not use this one.
 *
 * @throws when any part cannot be read: "nobody" must never be a guess.
 */
export async function readBranchUse(
  host: Scope["host"],
  { ref, headBranch }: PullRequest,
): Promise<HeadBranchUse> {
  const [defaultBranch, into, from] = await Promise.all([
    host.repo.defaultBranch(ref.repo),
    host.prs.list(ref.repo, { state: "open", baseBranch: headBranch }),
    host.prs.list(ref.repo, { state: "open", headBranch }),
  ]);
  const others = (list: readonly PullRequest[]) =>
    list.filter((pr) => pr.ref.number !== ref.number);
  return {
    isDefault: defaultBranch === headBranch,
    openInto: others(into).length,
    openFrom: others(from).filter((pr) => !pr.headIsFork).length,
  };
}

/** Whether the title may appear in the commit message. Unknown or unreadable counts as untrusted. */
async function titleTrusted(deps: GateDeps, pull: PullRequest | null): Promise<boolean> {
  if (pull === null || deps.facts.titleTrusted === undefined) return false;
  return deps.facts.titleTrusted(pull).catch(() => false);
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
  const { host } = scope;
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
      const [killSwitch, queueFailure, branchUse, trusted, since] = await Promise.all([
        attempt(() => deps.facts.killSwitch()),
        attempt(async () => {
          if (setup.merge.mode !== "queue") return null;
          const row = await deps.effects.get(threadKey, QUEUE_FAILURE_EFFECT, expectedHead);
          const reason = row?.detail?.["reason"];
          return typeof reason === "string" ? { head: expectedHead, reason } : null;
        }),
        attempt(async () => {
          // Nothing asks for it unless the branch is to go, so it costs no request then.
          if (pull === null || !setup.merge.deleteBranch) throw new Error("not read");
          return readBranchUse(host, pull);
        }),
        titleTrusted(deps, pull),
        headSince(deps, scope, threadKey, expectedHead),
      ]);
      return {
        killSwitch,
        pr: pr.ok ? readable(prFacts(pr.value)) : pr,
        headSince: since,
        queueFailure,
        branchUse,
        title:
          pull === null
            ? { ok: false, why: "unreadable" }
            : readable({ text: pull.title, trusted }),
      };
    },
  })();
}

/**
 * What a merge call did: the forge's answer (a rate limit with its reset
 * time), or, when it is certain that nothing was sent, `held-back` (shadow
 * mode, as planned), `mode-changed` (the write mode is no longer the
 * planned one), `waited` (its turn came too late after the last look),
 * `stopped` (the last look, repeated when its turn came, ends the job),
 * `unread` (that look, or something else before the request, failed) or
 * `not-held` (the job may not send any more).
 */
export type Sent =
  | Exclude<MergeCallOutcome, { kind: "rate-limited" }>
  | { readonly kind: "rate-limited"; readonly retryAt?: Date }
  | { readonly kind: "held-back" }
  | { readonly kind: "mode-changed" }
  | { readonly kind: "not-held"; readonly error: unknown }
  | NotWanted;

type NotWanted =
  | { readonly kind: "waited" }
  | { readonly kind: "stopped"; readonly outcome: StageOutcome }
  | { readonly kind: "unread"; readonly error: unknown };

/** Stops a merge whose turn has come, before its request leaves. */
class NotWantedError extends Error {
  constructor(readonly why: NotWanted) {
    super("the merge was not sent when its turn came");
    this.name = "NotWantedError";
  }
}

const MERGE_WAIT_MS = 10_000;

/**
 * How long a merge may wait for its turn after the last look, in
 * milliseconds. Writes of one account go out one by one, `spacing` apart. A
 * merge right after another write always waits that long, so two gaps are
 * allowed on top of a fixed time. After it the merge is planned again from the
 * start. Every fact of the gate is read again when its turn comes, too.
 */
export function mergeWaitLimit(spacing: number): number {
  return MERGE_WAIT_MS + 2 * spacing;
}

/**
 * How long the look right before the request may take. The other writes of the
 * account stand still meanwhile, and what it read first grows old.
 */
export const LAST_LOOK_MS = 10_000;

type RejectedCode = Extract<MergeCallOutcome, { kind: "rejected" }>["code"];

const REJECTIONS: readonly (readonly [HostErrorKind, RejectedCode])[] = [
  ["head_moved", "head-mismatch"],
  ["conflict", "conflict"],
  ["not_mergeable", "not-mergeable"],
  ["protected_branch", "protected-branch-refused"],
  ["forbidden", "forbidden"],
  ["not_found", "not-found"],
  ["validation", "other"],
  ["unsupported", "other"],
];

/** Pure: only an answer that proves nothing was written is a rejection; anything else is unknown. */
function refusedBy(error: unknown): Sent {
  if (error instanceof WriteRefusedError) return { kind: "mode-changed" };
  if (error instanceof RateLimited) return { kind: "rate-limited", retryAt: error.resetAt };
  if (isHostError(error, "rate_limited")) return { kind: "rate-limited" };
  for (const [kind, code] of REJECTIONS) {
    if (isHostError(error, kind)) return { kind: "rejected", code };
  }
  // A timeout, a dropped connection, a server error: the write may or may not have happened.
  return { kind: "unknown" };
}

/**
 * Sends the one merge (or enqueue) of a plan through the guarded host and
 * says what the forge answered. Never throws for an answer it can describe.
 *
 * Invariants: the caller has marked the effect attempted under the live key,
 * whatever the mode, because a mode that changes can turn any call into a
 * real one. Nothing is called when the mode is no longer `planned`. The call
 * carries the plan's expected head and the plan's commit message, which holds
 * trusted fields only. An answer that says so is given only when it is
 * certain that nothing was sent; a mode that changed after the request left
 * makes the answer `unknown`, which is settled by reading.
 *
 * The call may wait behind other writes. When its turn comes `lookAgain` is
 * asked, right before the request leaves: anything but null stops it, and so
 * does a wait longer than {@link mergeWaitLimit} of the widest spacing seen,
 * measured before that look and after it, and a look that takes longer than
 * {@link LAST_LOOK_MS}. The claim of the job is asked last, and then
 * `markLeaving` puts on record under that claim that the request leaves. When
 * it cannot, nothing is sent. A crash between that record and the request
 * leaves an outcome nobody knows, which is settled by reading.
 *
 * An error before the request left is `unread`, unless it is a definite answer:
 * nothing was sent, so nothing has to be settled and the job is tried again.
 */
export async function sendMerge(
  deps: Pick<GateDeps, "clock">,
  scope: Scope,
  plan: MergePlan,
  planned: Exclude<WriteMode, "off">,
  lookAgain: () => Promise<StageOutcome | null>,
  markLeaving: () => Promise<boolean>,
): Promise<Sent> {
  const { host, pr } = scope;
  const mode = (): WriteMode => writeModeOf(host, scope.repo);
  if (mode() !== planned) return { kind: "mode-changed" };
  const from = deps.clock.now().getTime();
  const spacing = (): number => host.writeSpacing?.() ?? 0;
  // The gap narrows some time after a pause, and may do so while the merge waits.
  const before = spacing();
  let left = false;
  const inTime = (): void => {
    const limit = mergeWaitLimit(Math.max(before, spacing()));
    if (deps.clock.now().getTime() - from > limit) throw new NotWantedError({ kind: "waited" });
  };
  const lastCheck: FurtherSendCheck = async (leaving, around) => {
    if (!leaving) return;
    inTime();
    const outcome = await withinLookTime(deps.clock, lookAgain).catch((error: unknown) => {
      throw new NotWantedError({ kind: "unread", error });
    });
    if (outcome !== null) throw new NotWantedError({ kind: "stopped", outcome });
    inTime();
    await around();
    const marked = await markLeaving().catch((error: unknown) => {
      if (isLeaseNotHeld(error)) throw error;
      throw new NotWantedError({ kind: "unread", error });
    });
    if (!marked) throw new LeaseLostError();
  };
  const call = <T>(write: () => Promise<T>): Promise<T> =>
    withFurtherSendCheck(lastCheck, write, () => {
      left = true;
    });
  const answered = (mergeCommit?: string): Sent => {
    const after = mode();
    if (planned === "shadow" && after === "shadow") return { kind: "held-back" };
    // Held back by the guard: the mode changed while the call waited, before a request left.
    if (planned === "live" && after !== "live" && !left) return { kind: "mode-changed" };
    if (planned !== "live" || after !== "live") return { kind: "unknown" };
    return mergeCommit === undefined ? { kind: "ok" } : { kind: "ok", mergeCommit };
  };
  try {
    if (plan.mode === "queue" && host.mergeQueue !== undefined) {
      const queue = host.mergeQueue;
      await call(() => queue.enqueue(pr, plan.expectedHead));
      return answered();
    }
    // Fast-forward and arming auto-merge have no call in the forge contract yet.
    if (plan.mode !== "direct" || plan.strategy === null || plan.strategy === "fast-forward") {
      return { kind: "rejected", code: "other" };
    }
    const options = {
      method: plan.strategy,
      expectedHead: plan.expectedHead,
      ...(plan.commitTitle === null ? {} : { commitTitle: plan.commitTitle }),
      ...(plan.commitBody === null ? {} : { commitBody: plan.commitBody }),
    };
    const merged = await call(() => host.prs.merge(pr, options));
    if (isShadowed(merged)) return { kind: planned === "shadow" ? "held-back" : "mode-changed" };
    return answered(merged.mergeCommit);
  } catch (error) {
    // Asked again only after a request that was refused for its credential, which did nothing.
    if (error instanceof NotWantedError) return error.why;
    if (isLeaseNotHeld(error)) {
      if (!left) return { kind: "not-held", error };
      // Another worker may have the job: the attempt is settled by reading, and nothing is judged here.
      throw error;
    }
    const answer = refusedBy(error);
    return !left && answer.kind === "unknown" ? { kind: "unread", error } : answer;
  }
}

/** Runs `look`, and gives up on it after {@link LAST_LOOK_MS}. It only reads, so it may end unheard. */
async function withinLookTime<T>(clock: Clock, look: () => Promise<T>): Promise<T> {
  let stop = (): void => undefined;
  const late = new Promise<never>((_resolve, reject) => {
    const timer = clock.setTimer(() => {
      reject(new TransientError("the last look before the merge took too long"));
    }, LAST_LOOK_MS);
    stop = () => {
      timer.cancel();
    };
  });
  try {
    return await Promise.race([look(), late]);
  } finally {
    stop();
  }
}
