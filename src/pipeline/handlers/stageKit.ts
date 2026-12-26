import type { Independence } from "../../runners/types.js";
import type { HandlerContext, NewJob, Outcome, VerdictLog } from "../../core/types.js";
import type { PrRef, PullRequest, RepoRef } from "../../forge/types.js";
import { writeModeOf } from "../../forge/writeGuard.js";
import type { WriteMode } from "../../forge/writeGuard.js";
import type { AgentReviewRecord, ReviewerChain, ReviewerRegistry } from "../../reviewers/types.js";
import { buildNotice, retryAction } from "../notices.js";

import { ignore, isOutcome, readPr, scopeOf, stopJob } from "./common.js";
import type { Scope } from "./common.js";
import type { HandlerDeps } from "./deps.js";
import { recordFact, standingRow } from "./effect.js";
import type { RoleSettings } from "./ports.js";
import { finishLostRoundAtStage } from "./fixRecovery.js";
import { readConsentOrRetry } from "./post.js";

/** The external reviewer set-up of one repository, built by composition from the base branch's configuration. */
export interface ExternalReviewSetup {
  readonly chain: ReviewerChain;
  readonly reviewers: ReviewerRegistry;
  /**
   * How long the chain may stay unanswered at one head, in milliseconds,
   * counted from when the head was first seen. Past it the thread stops with
   * one notice, so a reviewer that never falls silent cannot hold it for ever.
   */
  readonly waitMs: number;
  /**
   * Above 0 the chain's reviewers take turns: one of them reviews a commit,
   * and the next takes over after this many reviewed commits. Omitted or 0:
   * all of them are asked. See `externalSeat.ts`.
   */
  readonly rotateEveryRounds?: number;
  /**
   * Reviewers whose answer no event reports here, such as a check in a
   * repository without webhooks. While one of them is awaited the step looks
   * again by itself. Absent: every answer arrives as an event.
   */
  readonly unreported?: readonly string[];
  /** How the chain's `agent` reviewers are run, by reviewer id. Absent: there are none. */
  readonly agents?: ReadonlyMap<string, ExternalAgentSettings>;
  /** The branches Hail merges into besides the default branch (`merge.base_branches`). Absent: none. */
  readonly baseBranches?: readonly string[];
}

/** How Hail runs a local agent on behalf of one external reviewer. */
export interface ExternalAgentSettings {
  /** The agents, their rotation and failover, the prompt and the limits: like any role. */
  readonly role: RoleSettings;
  /** Differ from the agents whose fix is the reviewed commit. */
  readonly notFixer: Independence;
  /** Differ from the agent that did the internal review of the same commit. */
  readonly notReviewer: Independence;
}

/**
 * What the stage handlers (external review, gate, merge) need on top of the
 * shared bundle. Composition supplies every member; a handler reads no
 * configuration itself.
 */
export interface StageDeps extends HandlerDeps {
  /** The append-only record of accepted verdicts. */
  readonly verdicts: VerdictLog;
  /** The reviewer chain of a repository, or null when none is configured. */
  externalReview(repo: RepoRef): ExternalReviewSetup | null;
  /** Results the host recorded for `agent` reviewers at this head. Absent: no agent reviewer is configured. */
  agentReviews?(threadKey: string, head: string): Promise<readonly AgentReviewRecord[]>;
  /**
   * True only with evidence that a person's own account pushed exactly this
   * commit. A commit's author and committer names are not evidence: whoever
   * makes the commit chooses them. Absent, or false: not established.
   */
  pushedByPerson?(threadKey: string, head: string): Promise<boolean>;
}

/** An outcome together with the jobs stored with it in one write. */
export type StageOutcome = Outcome & { readonly followUps?: readonly NewJob[] };

/** Effect kind under which the first sighting of a head is recorded. */
export const HEAD_SEEN_EFFECT = "head-seen";

/**
 * When Hail first saw this head, from its own record; the first call records
 * "now". Waits about a head are measured from here.
 *
 * Invariant: the answer for one head never moves, however often the head is
 * evaluated, so re-evaluating cannot extend a wait. A sighting in shadow mode
 * is flagged and does not count once the repository is live.
 */
export async function headSince(
  deps: HandlerDeps,
  target: Pick<StageTarget, "host" | "repo">,
  threadKey: string,
  head: string,
): Promise<Date> {
  const key = { threadKey, kind: HEAD_SEEN_EFFECT, key: head, head };
  const read = async (): Promise<Date | null> => {
    const at = (await standingRow(deps, target, key))?.detail?.["at"];
    const ms = typeof at === "string" ? Date.parse(at) : Number.NaN;
    return Number.isNaN(ms) ? null : new Date(ms);
  };
  const known = await read();
  if (known !== null) return known;
  const now = deps.clock.now();
  await recordFact(deps, target, key, { at: now.toISOString() });
  // Another job may have recorded it first; the stored time wins.
  return (await read()) ?? now;
}

function setUpStop(
  ctx: HandlerContext,
  event: string,
  stop: Omit<Parameters<typeof buildNotice>[0], "kind" | "what">,
): StageOutcome {
  const { reason, why } = stop;
  const what = "The pull request was not processed.";
  const notice = buildNotice({ ...stop, kind: "config-invalid", what });
  return { ...ignore(ctx, event, reason, why), followUps: [stopJob(notice)] };
}

/**
 * The end of a job in a repository whose writes are off: one stop per head.
 * Nothing can be posted while they are off, so the notice handler logs it and
 * records that it stands; it does not count once writes are on.
 */
export function writesOff(
  ctx: HandlerContext,
  event: string,
  threadKey: string,
  head: string,
): StageOutcome {
  const why = "Writes are switched off for this repository.";
  const actions = ["Ask the operator to switch them on."];
  return setUpStop(ctx, event, { threadKey, head, reason: "writes-off", why, actions });
}

/** The end of a gate or merge job in a repository without a gate: one notice per head. */
export function gateMissing(
  ctx: HandlerContext,
  event: string,
  threadKey: string,
  head: string,
  retryTag: string,
): StageOutcome {
  const why = "No usable merge gate is configured for this repository.";
  const actions = ["Ask the operator to configure the merge gate.", retryAction({ retryTag })];
  return setUpStop(ctx, event, { threadKey, head, reason: "gate-not-configured", why, actions });
}

/** The pull request a stage job is about, read fresh, with everything a stage decides from. */
export interface StageTarget extends Scope {
  readonly pull: PullRequest;
  /** `live`, or `shadow`: writes are held back by the guard and every record is flagged. */
  readonly mode: Exclude<WriteMode, "off">;
}

/**
 * Opens a stage job: ownership and configuration first (`scopeOf`), then the
 * pull request read fresh, then the write mode. Returns the outcome that ends
 * the job when there is nothing to act on.
 *
 * Invariants: nothing is taken from the job payload but the thread key; a
 * repository that is not owned or not configured is left alone before any
 * forge call; a closed or vanished pull request ends the job quietly; writes
 * that are off stop an open one with one notice per head. What a crashed fix
 * round did not get to post at this head is posted before the stage starts,
 * so it is there before a merge whichever stages are switched on.
 */
export async function openStage(
  deps: HandlerDeps,
  ctx: HandlerContext,
  event: string,
): Promise<StageTarget | StageOutcome> {
  const scope = await scopeOf(deps, ctx, event);
  if (isOutcome(scope)) return scope;
  const mode = writeModeOf(scope.host, scope.repo);
  const pull = await readPr(scope);
  if (pull?.state !== "open") {
    return ignore(ctx, event, "not-open", `the pull request is ${pull?.state ?? "gone"}`);
  }
  if (mode === "off") return writesOff(ctx, event, ctx.job.threadKey, pull.headSha);
  await finishLostRoundAtStage(deps, ctx, scope, pull);
  return { ...scope, pull, mode };
}

/**
 * Reads consent now and turns "no" into the outcome that ends the job, or
 * returns null when consent holds.
 *
 * Invariants: called immediately before a side effect, never earlier; "no"
 * ends the job without a notice (there is no consent to post one); consent
 * that could not be read is never "granted": the job is retried.
 */
export async function consentStop(
  deps: HandlerDeps,
  ctx: HandlerContext,
  event: string,
  pr: PrRef,
): Promise<StageOutcome | null> {
  const decision = await readConsentOrRetry(deps, pr);
  if (decision.granted) return null;
  return ignore(ctx, event, "no-consent", `consent is absent (${decision.reason})`);
}
