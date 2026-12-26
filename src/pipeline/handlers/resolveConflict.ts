/**
 * The step that has an agent settle a conflict with the base branch
 * (`run.resolve-conflict`). The host merges, judges the files the agent left,
 * makes the commit and pushes it.
 */
import type { OutcomeWithFollowUps } from "../../core/followUps.js";
import type { HandlerContext } from "../../core/types.js";
import { repeatedConflictText } from "../limits/conflictTries.js";
import { parseResult } from "../protocol/parse.js";
import type { ResolveResult } from "../types.js";
import { openTicket, runTurn } from "./agentTurn.js";
import type { TurnInput, TurnOutcome, TurnRun } from "./agentTurn.js";
import type { ConflictTry, HandlerDeps } from "./deps.js";
import { mergeCheckFailure } from "./fixCheckStop.js";
import { markDone, standingRow } from "./effect.js";
import { logIgnoredSpec } from "./ignoredSpec.js";
import { waitNotices } from "./pausedNotice.js";
import { agentStepDeps } from "./ports.js";
import type { AgentStepDeps, RoleSettings, StepHandler } from "./ports.js";
import { readConsentOrRetry } from "./post.js";
import { logRepoInstructions } from "./repoInstructions.js";
import { renderResolvePrompt } from "./resolvePrompt.js";
import { repairPrompt } from "./reviewPrompt.js";
import { watchRuns } from "./runWatch.js";
import { governRound, refusalStop, stopNotice, stopWith, withoutConsent } from "./shared.js";
import type {
  ConflictCheckout,
  LaidOutConflict,
  ResolvePorts,
  SyncSettings,
  UnresolvedReason,
} from "./syncPorts.js";
import {
  alreadyShadowed,
  barred,
  headChanged,
  idle,
  noLongerWanted,
  pushMerge,
  UPDATE_SKIPPED_EVENT,
} from "./syncPush.js";
import type { Update } from "./syncPush.js";
import { enter } from "./updateBranch.js";

/**
 * The record that an agent tried the conflict of a head with one commit of the
 * base branch and did not settle it: key `<head>:<base>`, detail
 * `{ reason, why }`. A trusted retry clears it.
 */
export const RESOLVE_ENDED_EFFECT = "resolve-ended";

/** A failure in the host's words. Nothing an agent wrote is in it. */
interface Failure {
  readonly reason: string;
  readonly why: string;
}

const WHY: Readonly<Record<UnresolvedReason, string>> = {
  "markers-left": "The agent left conflict markers in a file.",
  "outside-conflict": "The agent changed files that did not conflict.",
  "not-text":
    "A conflicted file is not text (binary, a link or a submodule), so there are no two sides to combine.",
  lockfile: "A lockfile that both sides changed could not be regenerated.",
};

const UNDECIDED: Failure = {
  reason: "undecided",
  why: "The agent did not settle the conflict: somebody has to decide between the two sides.",
};

/** The one notice of a conflict that stays open. */
function unsettled(
  { threadKey, headSha, target }: Update,
  { reason, why }: Failure,
): OutcomeWithFollowUps {
  const notice = stopNotice(
    "conflict-unresolved",
    { threadKey, head: headSha, retryTag: target.settings.tags.retry },
    { reason, what: "The conflict with the base branch was not resolved.", why },
    ["Merge the base branch into this branch, settle the conflict and push."],
  );
  return stopWith(notice, "the conflict was not resolved");
}

/**
 * Builds the handler for `run.resolve-conflict`.
 *
 * Invariants (each has a test):
 * - The host merges first. A merge that turns out clean, also because the
 *   lockfiles were made again, is pushed like a branch update. A model is
 *   called only for a conflict in a text file somebody wrote, and never for
 *   one in a protected path.
 * - Whatever keeps the fixer away keeps this step away, before anything is
 *   spent: consent, an `off`, a hold, a fork, a shared or stacked branch, a
 *   spent budget, and an agent that may read outside its checkout.
 * - The agent gets both sides as quoted data and a checkout without
 *   credentials. It makes no commit: the host does, from the files, when no
 *   marker is left and nothing but the conflicted files changed.
 * - A conflicted file that is still what git left counts as settled only when
 *   the agent's result names it with the choice to keep it.
 * - A merge an agent had a part in is pushed only when the configured checks
 *   passed on that very commit, or none is configured. Whether the update is
 *   still wanted is asked before them and again after them.
 * - The governor's answer is the only limit. A try is counted before the model
 *   starts. Only a commit that arrived ends a try as settled, and only one
 *   whose model certainly never started is given back.
 * - A conflict no agent settled ends in one notice, and is not handed to a
 *   model again until the head or the base moves or a person asks.
 * - The push, the reads before it, shadow mode and a repeated job are those of
 *   `syncPush.ts`. The agents that ran are authors of the new head.
 */
export function createResolveConflictHandler(kit: HandlerDeps, ports: ResolvePorts): StepHandler {
  const deps = agentStepDeps(kit);
  return async (ctx) => {
    const entered = await enter(kit, ctx, { tries: ports.tries });
    if (!("update" in entered)) return entered;
    const { update, settings } = entered;
    const { target, threadKey, headSha } = update;
    const { host, pr, pull, repo } = target;
    if (await alreadyShadowed(update)) {
      ctx.log.event(UPDATE_SKIPPED_EVENT, { reason: "update-already-shadowed" });
      return {
        kind: "ignored",
        reason: "update-already-shadowed",
        summary: "shadow mode already ran the update of this head",
      };
    }
    const { conflicts } = await host.prs.mergeability(pr);
    if (conflicts !== "conflicting") return idle(update, settings, "no-conflict");
    const resolver = ports.resolverFor(repo);
    if (resolver === null || settings.policy !== "merge-base") {
      const why = "The configuration leaves conflicts to a person.";
      return unsettled(update, { reason: "not-configured", why });
    }
    if (pull.headIsFork) {
      const why = "The head of this pull request is in a fork, and Hail never pushes to a fork.";
      return unsettled(update, { reason: "fork-head", why });
    }
    const bar = await barred(update, pull);
    if (bar !== null) return bar;

    const checkout = await ports.acquire({
      ...{ pull, headSha, threadKey },
      ...{ jobId: ctx.job.id, signal: ctx.signal },
    });
    if ("movedTo" in checkout) return headChanged(update, headSha, checkout.movedTo);
    const keep: { processLeft?: true } = {};
    try {
      await ctx.heartbeat();
      const merged = await checkout.mergeBase();
      if (merged.kind === "up-to-date") return await idle(update, settings, "contains-base");
      const { baseSha } = merged;
      const question = { threadKey, headSha, step: "update", baseSha } as const;
      if (merged.kind === "merged") {
        const governed = await governRound(deps, { ...question, conflict: false }, ctx.log);
        if (governed.stopped !== null) return governed.stopped;
        return await pushMerge(update, settings, checkout, merged);
      }

      const ended = {
        ...{ threadKey, kind: RESOLVE_ENDED_EFFECT },
        ...{ key: `${headSha}:${baseSha}`, head: headSha },
      };
      const row = await standingRow(kit, target, ended);
      if (row?.state === "confirmed") {
        // The same notice again: a job that died before it was queued must not lose it.
        const { reason, why } = row.detail ?? {};
        return unsettled(update, {
          reason: typeof reason === "string" ? reason : "no-result",
          why: typeof why === "string" ? why : "An earlier attempt did not settle the conflict.",
        });
      }
      const conflict = await checkout.openConflict();
      const impossible = beyondAnAgent(conflict, checkout.regenerates, (path) =>
        resolver.isProtected(path),
      );
      if (impossible !== null) return unsettled(update, impossible);
      const conflictFiles = conflict.files.map(({ path }) => ({ path }));
      const asking = { ...question, conflict: true, conflictFiles };
      const governed = await governRound(deps, asking, ctx.log);
      if (governed.stopped !== null) return governed.stopped;
      const { conflictTry, repeated } = governed;
      if (conflictTry === null) {
        throw new Error("the governor allowed a conflict resolution without a numbered try");
      }
      const consent = await readConsentOrRetry(kit, pr);
      if (!consent.granted) return withoutConsent(consent);

      const answer = await resolve(deps, ports, update, {
        ...{ checkout, conflict, baseSha, conflictTry, resolver: resolver.role },
        repoConfigTrusted: consent.authorTrusted,
        onProcessLeft: () => {
          keep.processLeft = true;
        },
      });
      if ("outcome" in answer) return answer.outcome;
      const left = answer.result === null ? NO_RESULT : await conclude(checkout, answer.result);
      const done = "head" in left ? await check(update, settings, checkout, left.head) : left;
      if ("outcome" in done) return done.outcome;
      if ("head" in done) {
        const made = { baseSha, head: done.head };
        return await pushMerge(update, settings, checkout, made, answer.started);
      }
      ctx.log.event("resolve.failed", { head: headSha, base: baseSha, reason: done.reason });
      const again = repeatedConflictText(repeated);
      const failure = { ...done, why: again === null ? done.why : `${done.why} ${again}` };
      await markDone(kit, target, ended, failure);
      return unsettled(update, failure);
    } finally {
      await checkout.release(keep);
    }
  };
}

const NO_RESULT: Failure = {
  reason: "no-result",
  why: "The agent handed back no usable result.",
};

/** Why no agent may or can settle this conflict; null when one may try. Asked before anything is spent. */
function beyondAnAgent(
  { files, lockfiles }: LaidOutConflict,
  regenerates: boolean,
  isProtected: (path: string) => boolean,
): Failure | null {
  if ([...files.map(({ path }) => path), ...lockfiles].some(isProtected)) {
    return {
      reason: "conflict-protected",
      why: "A file that only a person may change is in conflict with the base branch.",
    };
  }
  // With a lockfile alone, its regeneration was tried by the merge and failed.
  if (lockfiles.length > 0 && (!regenerates || files.length === 0)) {
    return { reason: "lockfile", why: WHY.lockfile };
  }
  if (files.some(({ text }) => text === null)) {
    return { reason: "not-text", why: WHY["not-text"] };
  }
  return null;
}

/** The host's judgement of the files: the merge commit it made, or why there is none to push. */
async function conclude(
  checkout: ConflictCheckout,
  result: ResolveResult,
): Promise<{ readonly head: string } | Failure> {
  if (!result.resolved) return UNDECIDED;
  const done = await checkout.conclude();
  if (done.kind === "unresolved") {
    const why = done.reasons.map((reason) => WHY[reason]).join(" ");
    return { reason: done.reasons[0] ?? "no-result", why };
  }
  // Nobody touched such a file, so only a stated choice tells a decision from an oversight.
  const kept = new Set(
    result.choices.filter(({ choice }) => choice === "keep").map(({ path }) => path),
  );
  return done.untouched.every((path) => kept.has(path)) ? { head: done.head } : UNDECIDED;
}

/**
 * Runs the configured checks on the merge commit, as on a fix. The same head
 * when it may be pushed; `outcome` when the update is not wanted any more.
 */
async function check(
  update: Update,
  settings: SyncSettings,
  checkout: ConflictCheckout,
  head: string,
): Promise<{ readonly head: string } | Failure | { readonly outcome: OutcomeWithFollowUps }> {
  const { kit, ctx, headSha } = update;
  const outcome = await noLongerWanted(update, settings);
  if (outcome !== null) return { outcome };
  // The commands may take minutes, so a stop ends them.
  const ran = await watchRuns(kit, ctx)((signal) => checkout.runChecks(head, signal));
  if (ran.stopped !== null) throw ran.stopped;
  const checks = ran.value;
  if (checks.kind !== "none") {
    ctx.log.event("resolve.checks", {
      ...{ outcome: checks.kind, head: headSha },
      ...("name" in checks ? { command: checks.name } : {}),
    });
  }
  return mergeCheckFailure(checks) ?? { head };
}

/** What the resolver is run with. */
interface Attempt {
  readonly checkout: ConflictCheckout;
  readonly conflict: LaidOutConflict;
  readonly baseSha: string;
  readonly resolver: RoleSettings;
  readonly repoConfigTrusted: boolean;
  readonly conflictTry: ConflictTry;
  readonly onProcessLeft: () => void;
}

/** What the resolver's one turn is started with. */
function turnOf(
  deps: AgentStepDeps,
  ctx: HandlerContext,
  { target, threadKey, headSha }: Update,
  { resolver, repoConfigTrusted }: Attempt,
): TurnInput {
  return {
    ...{ jobId: ctx.job.id, threadKey, repo: target.pr.repo.slug },
    ...{ role: resolver.assignment.role, profile: "workspace-write", settings: resolver },
    // The first agent of the role takes every try: whose turn a try used is not recorded.
    turns: [],
    // Nobody is barred: there are no findings to answer, and whoever settles this may not review it.
    bars: [],
    ...{ repoConfigTrusted, look: deps.readingLook() },
    ...{ now: ctx.clock.now(), queuedAt: ctx.job.createdAt, log: ctx.log },
    ...waitNotices(deps.kit, ctx, target, { threadKey, head: headSha }),
  };
}

/**
 * One run of the resolver, and at most one repair turn for an answer that
 * could not be read. `result` is null without a usable answer; what the files
 * hold is for the host to judge.
 */
async function resolve(
  deps: AgentStepDeps,
  { tries }: ResolvePorts,
  update: Update,
  attempt: Attempt,
): Promise<
  | { readonly outcome: OutcomeWithFollowUps }
  | { readonly result: ResolveResult | null; readonly started: readonly string[] }
> {
  const { ctx, target, threadKey, headSha } = update;
  const { log } = ctx;
  const { checkout, conflict, baseSha, resolver, conflictTry } = attempt;
  const at = { threadKey, head: headSha, retryTag: target.settings.tags.retry };
  const nonce = deps.newNonce();
  const instructions = await deps.instructionsFor(target.pull);
  logIgnoredSpec(log, instructions, headSha);
  logRepoInstructions(log, instructions, headSha);
  const prompt = renderResolvePrompt({
    ...{ pull: target.pull, headSha, baseSha, conflict, instructions, nonce },
    settings: resolver,
  });
  const turn = turnOf(deps, ctx, update, attempt);
  const ticket = await openTicket(deps, turn);
  if ("kind" in ticket) return { outcome: refusalStop(ticket, at) };
  const evidence = { mayHaveStarted: false };
  const run: TurnRun = {
    ...{ prompt: prompt.text, nonce, headSha, evidence, watch: watchRuns(deps.kit, ctx) },
    ...{ cwd: checkout.cwd, scratchDir: checkout.scratchDir, workspaceId: checkout.workspaceId },
    onActivity: () => {
      ctx.activity();
    },
    onProcessLeft: attempt.onProcessLeft,
  };
  const merge = { threadKey, headSha, baseSha, conflictTry };
  try {
    // Before the model starts, so that a crash leaves the try counted.
    await tries.started({ ...merge, files: conflict.files.map(({ path }) => ({ path })) });
  } catch (error) {
    await deps.budget.release(ticket.reservationId);
    await deps.runs.finish(ticket.runId, { state: "exited", exitCode: null, failure: "launch" });
    throw error;
  }
  let first: TurnOutcome;
  try {
    first = await runTurn(deps, turn, run, ticket);
  } finally {
    if (!evidence.mayHaveStarted) await tries.returned(merge);
  }
  if (first.kind !== "ran") return { outcome: refusalStop(first, at) };
  const started = [...first.started];
  const read = ({ result }: Extract<TurnOutcome, { kind: "ran" }>) =>
    result.ok ? parseResult("resolve", result.finalMessage, { nonce }) : null;
  let parsed = read(first);
  if (parsed !== null && !parsed.ok) {
    log.event("resolve.repair", { why: parsed.why });
    const again = repairPrompt(parsed, nonce, first.result.finalMessage);
    const repair = await runTurn(deps, turn, { ...run, prompt: again });
    if (repair.kind === "ran") {
      started.push(...repair.started);
      parsed = read(repair);
    }
  }
  return { result: parsed?.ok === true ? parsed.value : null, started };
}
