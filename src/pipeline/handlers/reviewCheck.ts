import { currentChecks } from "../../forge/types.js";
import type { CheckRun, OwnCheckState } from "../../forge/types.js";
import { isHostError } from "../../forge/types.js";
import { writeModeOf } from "../../forge/writeGuard.js";
import type { HandlerContext } from "../../core/types.js";
import { evaluateGate } from "../gate/evaluate.js";
import { DEFAULT_GATE_CONFIG } from "../gate/inputs.js";
import type { GateInputs } from "../gate/inputs.js";
import { externalReview, reviewAtHead } from "../gate/predicates.js";
import type { Blocker, PrSnapshot } from "../types.js";
import { ownershipLost } from "./common.js";
import type { Scope } from "./common.js";
import type { HandlerDeps, StagePolicy } from "./deps.js";
import { effect } from "./effect.js";
import type { GateFacts } from "./gateFacts.js";
import { readConsentOrRetry } from "./post.js";

/** Effect kind of one published state: key `<head>:<state>:<job>`, bound to the head. */
export const REVIEW_CHECK_EFFECT = "review-check";

/** What the check says on the code host. Fixed words: nothing from the pull request or a model is published. */
const SUMMARIES: Readonly<Record<OwnCheckState, string>> = {
  pending: "The reviews of this commit are not finished.",
  success: "The required reviews passed for this commit.",
  failure: "A required review of this commit asks for changes.",
};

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
  const result = evaluateGate([reviewAtHead, externalReview], snapshot, { config, inputs });
  if (result.kind === "pass") return "success";
  const reasons = result.blockers.map((blocker) => blocker.reason.replace(/-expired$/u, ""));
  if (reasons.some((reason) => CHANGES.has(reason))) return "failure";
  return reasons.some((reason) => UNREAD.has(reason)) ? null : "pending";
}

/** The state of the check named `name` by producer `sourceId` among `runs`. Null: there is none. Pure. */
export function standingState(
  runs: readonly CheckRun[],
  name: string,
  sourceId: string,
): OwnCheckState | null {
  const own = runs.find((run) => run.name === name && run.sourceId === sourceId);
  if (own === undefined) return null;
  if (own.status !== "completed") return "pending";
  return own.conclusion === "success" ? "success" : "failure";
}

/** What to publish, and where. */
export interface ReviewCheck {
  readonly threadKey: string;
  readonly head: string;
  readonly state: OwnCheckState;
  /** The check results at `head`, when the caller has just read them. */
  readonly runs?: readonly CheckRun[];
}

/**
 * How {@link publishReviewCheck} ended. `stands`: the code host shows this
 * state. `off`: not asked for, or nothing may be written here (shadow mode,
 * no consent). `refused`: the code host does not let Hail publish checks.
 */
export type ReviewCheckResult = "stands" | "off" | "refused";

/**
 * Publishes Hail's own check for the reviews of a commit
 * (`checks.publish`), when it does not say so already.
 *
 * Invariants:
 * - Off by default, and nothing is written or reserved in shadow mode.
 * - What stands is read from the code host and recognised by the producer's
 *   stable id, never by the name alone, which any other app may use.
 * - Consent is read again immediately before the write, and the write goes
 *   through {@link effect}, fenced by the job's lease and the ownership epoch.
 * - A refusal for want of permission is an answer and not a failure: it is
 *   logged, and the gate does not go on as if the check stood.
 */
export async function publishReviewCheck(
  deps: HandlerDeps,
  ctx: Pick<HandlerContext, "lease" | "log" | "job">,
  scope: Scope,
  { threadKey, head, state, runs }: ReviewCheck,
): Promise<ReviewCheckResult> {
  const { host, repo, settings } = scope;
  const name = settings.reviewCheck;
  if (name === undefined || writeModeOf(host, repo) !== "live") return "off";
  const { checks } = host;
  const refused = (reason: string): ReviewCheckResult => {
    ctx.log.event("checks.publish-refused", { repo: repo.slug, head, state, reason });
    return "refused";
  };
  if (checks.ownSource === undefined || checks.publishOwn === undefined) {
    return refused("not-supported");
  }
  const publish = checks.publishOwn.bind(checks);
  const source = await checks.ownSource();
  const read = async () => currentChecks(await checks.atCommit(repo, head), head);
  if (standingState(runs ?? (await read()), name, source) === state) return "stands";
  if (!(await readConsentOrRetry(deps, scope.pr)).granted) return "off";
  const key = `${head}:${state}:${ctx.job.id}`;
  try {
    const result = await effect(
      deps,
      ctx,
      scope,
      { threadKey, kind: REVIEW_CHECK_EFFECT, key, head },
      () => publish(repo, { name, sha: head, state, summary: SUMMARIES[state] }),
      async () => ({ happened: standingState(await read(), name, source) === state }),
    );
    if (result.status === "not-owned") throw ownershipLost();
    if (result.status === "shadowed") return "off";
  } catch (error) {
    if (isHostError(error, "forbidden")) return refused("forbidden");
    throw error;
  }
  ctx.log.event("checks.published", { repo: repo.slug, head, state });
  return "stands";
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
