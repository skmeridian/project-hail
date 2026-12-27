import { currentChecks } from "../../forge/types.js";
import type { CheckRun, OwnCheckState } from "../../forge/types.js";
import { isHostError } from "../../forge/types.js";
import { writeModeOf } from "../../forge/writeGuard.js";
import type { HandlerContext, NewJob } from "../../core/types.js";
import { evaluateGate } from "../gate/evaluate.js";
import { DEFAULT_GATE_CONFIG } from "../gate/inputs.js";
import type { GateInputs } from "../gate/inputs.js";
import { conditionsAtQueue } from "../gate/predicates.js";
import type { Blocker, PrSnapshot } from "../types.js";
import { ownershipLost } from "./common.js";
import type { Scope } from "./common.js";
import type { HandlerDeps, RepoSettings, StagePolicy } from "./deps.js";
import { effect, isDone } from "./effect.js";
import type { GateFacts } from "./gateFacts.js";
import { readConsentOrRetry } from "./post.js";

/**
 * Effect kind of one published state, bound to the head that was reviewed. Key: `<commit>:<state>:<job>`,
 * and on the commit of a merge queue `<commit>:<state or reason>:<turn>` ({@link nextTurn}). The check that
 * nothing holds the pull request back has `<commit>:clear:<reason>:<turn>`.
 */
export const REVIEW_CHECK_EFFECT = "review-check";

/** What the check says on the code host. Fixed words: nothing from the pull request or a model is published. */
const SUMMARIES: Readonly<Record<OwnCheckState, string>> = {
  pending: "The reviews of this commit are not finished.",
  success: "The required reviews passed for this commit.",
  failure: "A required review of this commit asks for changes.",
};

/** The same on the commit of a merge queue. Fixed words, a number and a commit id. */
function queueSummary(
  { state, head, stopped }: Pick<ReviewCheck, "state" | "head" | "stopped">,
  pull: number,
): string {
  const of = `pull request #${String(pull)} at commit ${head.slice(0, 7)}`;
  if (stopped !== undefined) return `Not ready to merge now: ${of}. ${stopped.words}`;
  if (state === "failure") return `A required review of ${of} asks for changes.`;
  if (state === "pending")
    return `The reviews of ${of}, or of one ahead of it in the queue, are not finished.`;
  return `The required reviews passed for ${of}. The commit of the queue itself was not reviewed.`;
}

/** Blocker reasons that are an answer about the commit, not a missing one. */
const CHANGES: ReadonlySet<string> = new Set(["review-changes", "external-changes"]);
/** Blocker reasons that say nothing about the commit: the answer could not be read. */
const UNREAD: ReadonlySet<string> = new Set(["unreadable", "rate-limited", "read-transient"]);

/**
 * What Hail's own check says about the head of `snapshot`. Null: the reviews
 * could not be read, so nothing new is said. Pure.
 *
 * Invariant: `success` only when the gate's own two review conditions hold at
 * exactly this commit: the internal review passed, whatever strength it has,
 * and the external one is clear where it is required. There is no second
 * rule for it here.
 */
export function reviewCheckState(
  snapshot: PrSnapshot,
  inputs: GateInputs,
  stages: Pick<StagePolicy, "external">,
): OwnCheckState | null {
  const config = {
    ...DEFAULT_GATE_CONFIG,
    internalReview: "required",
    externalReview: stages.external,
  } as const;
  const result = evaluateGate(conditionsAtQueue("reviews"), snapshot, { config, inputs });
  if (result.kind === "pass") return "success";
  const reasons = result.blockers.map((blocker) => blocker.reason.replace(/-expired$/u, ""));
  if (reasons.some((reason) => CHANGES.has(reason))) return "failure";
  return reasons.some((reason) => UNREAD.has(reason)) ? null : "pending";
}

const ownRun = (runs: readonly CheckRun[], name: string, sourceId: string): CheckRun | undefined =>
  runs.find((run) => run.name === name && run.sourceId === sourceId);

/** The state of the check named `name` by producer `sourceId` among `runs`. Null: there is none. Pure. */
export function standingState(
  runs: readonly CheckRun[],
  name: string,
  sourceId: string,
): OwnCheckState | null {
  const own = ownRun(runs, name, sourceId);
  if (own === undefined) return null;
  if (own.status !== "completed") return "pending";
  return own.conclusion === "success" ? "success" : "failure";
}

/** Thrown when the turn of a write comes and it is not due any more. Nothing was sent. */
class NotDueError extends Error {}

/** What to publish, and where. */
export interface ReviewCheck {
  readonly threadKey: string;
  readonly head: string;
  readonly state: OwnCheckState;
  /**
   * The commit a merge queue built for this pull request, when the check goes
   * there. The reviews still belong to `head`, and the text says so.
   */
  readonly queueCommit?: string;
  /**
   * With `queueCommit` and `pending`: what is in the way of the merge, in
   * fixed words (`blockWords`), and its short names for the ledger. A success
   * there is taken back for it.
   */
  readonly stopped?: { readonly reason: string; readonly words: string };
  /**
   * Whether this is still what to publish; false sends nothing. Asked before
   * the write is handed on and again when its turn comes, because it may wait
   * behind others.
   */
  readonly still?: () => Promise<boolean>;
  /** The check results at the commit the check goes to, when the caller has just read them. */
  readonly runs?: readonly CheckRun[];
  /**
   * The other check of Hail at the head, that nothing holds the pull request
   * back (`clearCheck.ts`). `takesBack`: a success goes back to pending also
   * without consent.
   */
  readonly clear?: {
    readonly name: string;
    readonly reason: string;
    readonly title: string;
    readonly takesBack: boolean;
  };
}

/**
 * How {@link publishReviewCheck} ended. `stands`: the code host shows this
 * state. `off`: not asked for, or nothing may be written here (shadow mode,
 * no consent). `refused`: the code host does not let Hail publish checks.
 */
export type ReviewCheckResult = "stands" | "off" | "refused";

/**
 * The ledger key of the next write of `name`, on the commit of a merge queue or in the check for another merger.
 *
 * Invariant: one write per commit, state or reason, and turn, whichever job
 * makes it. A turn is over when its write is confirmed; the check then says
 * otherwise only because something else was written since, such as the success
 * after a hold was lifted, and the next turn begins.
 */
async function nextTurn(
  deps: HandlerDeps,
  scope: Scope,
  { threadKey, head }: ReviewCheck,
  name: string,
): Promise<string> {
  for (let turn = 1; ; turn += 1) {
    const key = `${name}:${String(turn)}`;
    const done = await isDone(deps, scope, { threadKey, kind: REVIEW_CHECK_EFFECT, key, head });
    if (!done) return key;
  }
}

/**
 * Publishes Hail's own check for the reviews of a commit
 * (`checks.publish`), when it does not say so already.
 *
 * Invariants:
 * - Off by default, and nothing is written or reserved in shadow mode.
 * - What stands is read from the code host and recognised by the producer's
 *   stable id, never by the name alone, which any other app may use.
 * - Consent and `still` are read again immediately before the write leaves, after every wait, and the write goes
 *   through {@link effect}, fenced by the job's lease and the ownership epoch.
 *   One write needs no consent (ADR 0011): a success that stands on the
 *   commit of a merge queue goes back to pending when a hold, a request
 *   for changes, a review thread or the kill switch is in the way, because the queue would merge on it.
 *   The same goes for the success of the check that nothing holds the pull request back (ADR 0017).
 * - A refusal for want of permission is an answer and not a failure: it is
 *   logged, and the gate does not go on as if the check stood.
 */
export async function publishReviewCheck(
  deps: HandlerDeps,
  ctx: Pick<HandlerContext, "lease" | "log" | "job">,
  scope: Scope,
  check: ReviewCheck,
): Promise<ReviewCheckResult> {
  const { host, repo, settings } = scope;
  const { threadKey, head, state, runs, queueCommit, stopped, still, clear } = check;
  const name = clear?.name ?? settings.reviewCheck;
  if (name === undefined || writeModeOf(host, repo) !== "live") return "off";
  const { checks } = host;
  const at = queueCommit ?? head;
  const refused = (reason: string): ReviewCheckResult => {
    ctx.log.event("checks.publish-refused", { repo: repo.slug, head, state, reason });
    return "refused";
  };
  if (checks.ownSource === undefined || checks.publishOwn === undefined) {
    return refused("not-supported");
  }
  const publish = checks.publishOwn.bind(checks);
  const source = await checks.ownSource();
  // Before the check is read: a write that another job finishes in between is then found by one of the two.
  // By turns also where one commit gets the same answer again: said, taken back at a failed read, said again.
  const said = clear === undefined ? (stopped?.reason ?? state) : `clear:${clear.reason}`;
  const key =
    queueCommit === undefined && clear === undefined
      ? `${at}:${state}:${ctx.job.id}`
      : await nextTurn(deps, scope, check, `${at}:${said}`);
  const read = async () => currentChecks(await checks.atCommit(repo, at), at);
  /** Whether the check says this already: the state, and for the check with a reason its title too. */
  const says = (found: readonly CheckRun[]): boolean =>
    standingState(found, name, source) === state &&
    (clear === undefined || ownRun(found, name, source)?.title === clear.title);
  const found = runs ?? (await read());
  if (says(found)) return "stands";
  const takesBack =
    (clear?.takesBack === true || (stopped !== undefined && queueCommit !== undefined)) &&
    state === "pending" &&
    standingState(found, name, source) === "success";
  const due = async (): Promise<boolean> => {
    if (!takesBack && !(await readConsentOrRetry(deps, scope.pr)).granted) return false;
    return still === undefined || (await still());
  };
  if (!(await due())) return "off";
  // Set when a read at the last moment failed: its error says nothing about the right to publish.
  let unread = false;
  const wanted = async (): Promise<void> => {
    unread = true;
    const stillDue = await due();
    unread = false;
    if (!stillDue) throw new NotDueError("the check is not due any more");
  };
  const summary =
    clear?.title ??
    (queueCommit === undefined ? SUMMARIES[state] : queueSummary(check, scope.pr.number));
  try {
    const result = await effect(
      deps,
      ctx,
      scope,
      { threadKey, kind: REVIEW_CHECK_EFFECT, key, head },
      () => publish(repo, { name, sha: at, state, summary }),
      async () => ({ happened: says(await read()) }),
      wanted,
    );
    if (result.status === "not-owned") throw ownershipLost();
    if (result.status === "shadowed") return "off";
  } catch (error) {
    if (error instanceof NotDueError) return "off";
    if (!unread && isHostError(error, "forbidden")) return refused("forbidden");
    throw error;
  }
  const where = queueCommit === undefined ? {} : { queueCommit };
  const why = clear === undefined ? {} : { check: "clear", reason: clear.reason };
  ctx.log.event("checks.published", { repo: repo.slug, head, state, ...where, ...why });
  return "stands";
}

/**
 * Takes a published answer back to pending, because the pull request was
 * pointed at another base branch and would change something else there. Until
 * the reviews of that are done, nobody may merge on the earlier answer.
 */
export function withdrawReviewCheck(
  deps: HandlerDeps,
  ctx: Pick<HandlerContext, "lease" | "log" | "job">,
  scope: Scope,
  threadKey: string,
  head: string,
): Promise<ReviewCheckResult> {
  return publishReviewCheck(deps, ctx, scope, { threadKey, head, state: "pending" });
}

/**
 * The look, now, at the check that nothing holds the pull request back. Empty
 * where Hail publishes none. For the moment a hold or an `off` appears or a
 * review asks for changes: somebody else may merge on the success at any time.
 *
 * @param cause What asks for it, such as the id of the comment. Each has a look of its own: joined
 *   to one that is tried again later, it would wait for that.
 */
export function lookAtClearNow(
  { clearCheck }: Pick<RepoSettings, "clearCheck">,
  threadKey: string,
  cause: string,
): NewJob[] {
  if (clearCheck === undefined) return [];
  const kind = "run.review-check";
  return [{ kind, threadKey, dedupeKey: `${threadKey}:${kind}:now:${cause}`, payload: {} }];
}

/** Payload field of a look at Hail's own checks that may publish the first answer at a commit. */
export const FIRST_ANSWER = "first";

/**
 * The look that publishes the pass of a review now, without the gate. Empty
 * where Hail publishes no check. For an external review that somebody else
 * asks for once this check is a success, while Hail waits for the answer.
 */
export function showPassNow(
  { reviewCheck }: Pick<RepoSettings, "reviewCheck">,
  threadKey: string,
): NewJob[] {
  if (reviewCheck === undefined) return [];
  const kind = "run.review-check";
  const payload = { [FIRST_ANSWER]: true };
  return [{ kind, threadKey, dedupeKey: `${threadKey}:${kind}:first`, payload }];
}

/** The stop for a commit whose passed reviews could not be shown on the code host. */
export function unpublishedBlocker(name: string): Blocker {
  return {
    predicate: "review-check",
    reason: "review-check-not-published",
    message: `\`checks.publish.enabled\` is on, but the code host does not let Hail publish the check \`${name}\`. On GitHub the App needs the repository permission "Checks: write", and the owner of the installation has to accept the change. Grant it, or switch the setting off.`,
    stop: "refuse",
  };
}

/**
 * Publishes what the reviews say about the head that `facts` were read at.
 * The gate does it before it carries its decision out, because the code host
 * may ask for the check before it lets anybody merge. `unread`: the reviews
 * could not be read, so the check stays as it is.
 */
export async function showReviews(
  deps: HandlerDeps,
  ctx: Pick<HandlerContext, "lease" | "log" | "job">,
  scope: Scope,
  { snapshot, inputs }: Pick<GateFacts, "snapshot" | "inputs">,
): Promise<ReviewCheckResult | "unread"> {
  const { pr, checks, threadKey } = snapshot;
  if (scope.settings.reviewCheck === undefined) return "off";
  if (!pr.ok) return "unread";
  const state = reviewCheckState(snapshot, inputs, deps.stages(scope.repo));
  if (state === null) return "unread";
  const runs = checks.ok ? { runs: checks.value } : {};
  const head = pr.value.headSha;
  return publishReviewCheck(deps, ctx, scope, { threadKey, head, state, ...runs });
}
