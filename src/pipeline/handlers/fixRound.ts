/**
 * One fix round inside a checkout, from the first run to the record of what
 * the fixer claimed. The start of a round and what follows it are the
 * caller's: a round at the pull request's head and one on a commit of shadow
 * mode differ there and nowhere else.
 */
import type { OutcomeWithFollowUps } from "../../core/followUps.js";
import { barsFor } from "../../runners/independence.js";
import { failureLogText } from "../checks/failureText.js";
import { ROUND_STEPS } from "../limits/roundSteps.js";
import { dispositionCoverage } from "../protocol/coverage.js";
import { parseResult } from "../protocol/parse.js";
import type { CheckedFixResult } from "../protocol/parse.js";
import type { ClaimJudgement, ParsedResult } from "../types.js";
import { runTurn } from "./agentTurn.js";
import type { Ticket, TurnInput } from "./agentTurn.js";
import { LOG_NOT_AVAILABLE } from "./checkLogs.js";
import { outOfTime } from "./common.js";
import { markDone } from "./effect.js";
import { FIX_CLAIMS_EFFECT, fixClaimsKey } from "./fixClaims.js";
import type { CommandTests, FixCheckout, FixSettings } from "./fixPorts.js";
import { answerable, finishInCheckout } from "./fixPush.js";
import type { ChecksFailed, FixScene, Pushed } from "./fixPush.js";
import { checkOutputRoom, renderFixPrompt } from "./fixPrompt.js";
import type { FailedCheck, FixPromptInput } from "./fixPrompt.js";
import { openFixSize } from "./fixSize.js";
import type { AgentStepDeps } from "./ports.js";
import { repairPrompt } from "./reviewPrompt.js";
import { watchRuns } from "./runWatch.js";
import { governRound, refusalStop } from "./shared.js";
import { fixTurns, recordFixTurn } from "./turns.js";

const totalOf = (byHead: Readonly<Record<string, number>>): number =>
  Object.values(byHead).reduce((sum, runs) => sum + runs, 0);

/**
 * The turn of a fix round: whose turns the earlier rounds of the pull request
 * used, and who is kept from this one. `raisedBy` names the agents whose
 * findings it answers; it is asked only when `fix.distinct_from_reviewer` is on.
 */
export async function fixTurn(
  deps: AgentStepDeps,
  scene: Pick<FixScene, "ctx" | "scope" | "threadKey">,
  fix: FixSettings,
  spentByHead: Readonly<Record<string, number>>,
  authorTrusted: boolean,
  raisedBy: () => readonly string[],
): Promise<TurnInput> {
  const { ctx, scope, threadKey } = scene;
  const apart = fix.distinctFromReviewer;
  const { assignment } = fix.fix;
  return {
    ...{ jobId: ctx.job.id, threadKey, repo: scope.pr.repo.slug },
    ...{ role: fix.fix.assignment.role, profile: "workspace-write", settings: fix.fix },
    turns: await fixTurns(deps, scope, threadKey, assignment, totalOf(spentByHead) + 1),
    bars: apart === "off" ? [] : barsFor("fix.distinct_from_reviewer", apart, raisedBy()),
    repoConfigTrusted: authorTrusted,
    ...{ now: ctx.clock.now(), queuedAt: ctx.job.createdAt, log: ctx.log },
  };
}

/** The check's output goes to a model: redacted and cut like the log of a code host's check. */
function shownCheck(failed: FailedCheck, { checkLog, fix }: FixSettings): FailedCheck {
  if (failed.refusedPush === true) return failed;
  const { name, output, unstable, notItsFault } = failed;
  const maxBytes = Math.min(checkLog.maxBytes, checkOutputRoom(fix.maxDataChars));
  const shown = (text: string): string | null =>
    failureLogText(text, { check: name, maxBytes, locate: checkLog.locateSecrets });
  const others = notItsFault?.names.flatMap((one) => shown(one) ?? []);
  return {
    ...{ name, output: shown(output) ?? LOG_NOT_AVAILABLE },
    ...(unstable ? { unstable } : {}),
    ...(notItsFault && others ? { notItsFault: { ...notItsFault, names: others } } : {}),
  };
}

/** A round that finished, with the ids of the findings nobody answered. */
export interface FinishedRound extends Pushed {
  readonly unanswered: readonly string[];
}

/** What becomes of the checkout when the round ends. */
interface Keep {
  /** Whether the work in it is saved. */
  work: boolean;
  /** A process could not be ended and may still write to the checkout: nothing is taken from it and nobody gets it next. */
  processLeft?: true;
}

/**
 * A checkout in which the operator's setup ran, once for the round. One that
 * the setup spoiled is given back, and the agent gets a new one without a
 * setup. A setup that failed holds nothing back: the finding may be about it.
 */
async function prepared(
  deps: AgentStepDeps,
  ctx: FixScene["ctx"],
  acquire: () => Promise<FixCheckout>,
): Promise<{ checkout: FixCheckout; failedSetup: string | undefined }> {
  const checkout = await acquire();
  try {
    // Consent, a pause or a new owner end the setup as they end the agent.
    const watched = await watchRuns(deps.kit, ctx)((signal) => checkout.prepare(signal));
    if (watched.stopped !== null) throw watched.stopped;
    const { value } = watched;
    if (value.kind !== "unusable") {
      return { checkout, failedSetup: value.kind === "failed" ? value.command : undefined };
    }
  } catch (error) {
    await checkout.release();
    throw error;
  }
  await checkout.release();
  return { checkout: await acquire(), failedSetup: undefined };
}

/**
 * Runs the fixer in the checkout, asks once more for an answer that cannot be
 * read, and hands the tree to the host (`finishInCheckout`). When a configured
 * check fails on the commits, the fixer gets its output and corrects them in
 * the same checkout. The same goes, once, for a push that was refused only
 * because the commits change an existing test.
 *
 * Invariants:
 * - A correction is a round like any other: the governor is asked before it,
 *   about the commit the round started from, and it is counted there.
 * - A correction that no longer fits into the worker's time limit is not
 *   begun. The job goes back to the queue without spending an attempt, the
 *   rounds it ran stay counted, and the next worker starts a new round.
 * - A commit whose check failed is neither pushed nor stored, here and in
 *   shadow mode alike.
 * - The ticket's budget is given back when no checkout can be made, or the job
 *   ends while the operator's setup runs in it.
 * - A run that gave a final answer is spent once in the step ledger, at the
 *   commit the round started from, before anything is judged.
 * - What the host judged is recorded once per round, at that same commit, be
 *   it a head or a stored commit (`fixClaimsKey`). A round that ended in a
 *   failed check has its number and no record: nothing it claimed was judged,
 *   so its findings are not answered. A correction is recorded under its own
 *   number.
 * - A run whose commit the host could not check, by a fault of its own, keeps
 *   its number and is marked in its row (`markUnjudged`).
 * - Work is preserved unless it was pushed, stored or refused, and the
 *   checkout is released on every path.
 * - Nothing is taken from a checkout while a process of the agent is known
 *   to live: such a run has failed, and its work is not preserved either.
 */
export async function runFixRound(
  deps: AgentStepDeps,
  scene: FixScene,
  input: FixPromptInput,
  turn: TurnInput,
  ticket: Ticket,
  acquire: () => Promise<FixCheckout>,
): Promise<OutcomeWithFollowUps | FinishedRound> {
  const { ctx, scope, threadKey, pull, startSha: headSha } = scene;
  const { log } = ctx;
  const at = { threadKey, head: pull.headSha, retryTag: scope.settings.tags.retry };
  let checkout: FixCheckout;
  let failedSetup: string | undefined;
  try {
    ({ checkout, failedSetup } = await prepared(deps, ctx, acquire));
  } catch (error) {
    await deps.budget.release(ticket.reservationId);
    await deps.runs.finish(ticket.runId, { state: "exited", exitCode: null, failure: "launch" });
    throw error;
  }

  const watch = watchRuns(deps.kit, ctx);
  const keep: Keep = { work: true };
  const authors: string[] = [];
  /** Whose turns the rounds so far used, those in this checkout included. */
  const turns = [...turn.turns];
  /** The number the step ledger gave the latest round at this commit: the one whose answer is judged below. */
  let number = 1;
  /** One round: the agent's turn, a repair of an unreadable answer, and the host's half. */
  const round = async (
    prompted: FixPromptInput,
    turn: TurnInput,
    ticket?: Ticket,
  ): Promise<OutcomeWithFollowUps | Pushed | ChecksFailed> => {
    await ctx.heartbeat();
    const { nonce } = prompted;
    const run = {
      ...{ prompt: renderFixPrompt(prompted).text, nonce },
      cwd: checkout.cwd,
      scratchDir: checkout.scratchDir,
      workspaceId: checkout.workspaceId,
      headSha,
      watch,
      onActivity: () => ctx.activity(),
      onProcessLeft: () => {
        keep.work = false;
        keep.processLeft = true;
      },
    };
    const first = await runTurn(deps, turn, run, ticket);
    if (first.kind !== "ran") return refusalStop(first, at);
    const unfinished: ParsedResult<CheckedFixResult> = {
      ok: false,
      why: "missing",
      detail: "the run did not reach a final answer",
    };
    let answer = first.result;
    authors.push(...first.started);
    let parsed = answer.ok ? parseResult("fix", answer.finalMessage, { nonce }) : unfinished;
    if (!parsed.ok && answer.ok) {
      log.event("fix.repair", { why: parsed.why });
      const repair = await runTurn(deps, turn, {
        ...run,
        prompt: repairPrompt(parsed, nonce, answer.finalMessage),
      });
      if (repair.kind === "ran") {
        answer = repair.result;
        authors.push(...repair.started);
        parsed = answer.ok ? parseResult("fix", answer.finalMessage, { nonce }) : unfinished;
      }
    }
    if (first.result.ok) {
      // Before anything is judged: an answer that is refused later has cost its tokens all the same.
      number = await deps.steps.spend({ threadKey, headSha, step: ROUND_STEPS.fix });
      const spent = totalOf(await deps.steps.byHead(threadKey, ROUND_STEPS.fix));
      await recordFixTurn(deps, scope, threadKey, scene.fix.fix.assignment, spent, first.ticket);
      turns.push(first.ticket.turnOf);
      await openFixSize(deps, scope, { threadKey, startSha: headSha, round: number });
    }
    const { lineAllowance } = prompted;
    const answered = { ...scene, lineAllowance, round: number };
    return finishInCheckout(deps, answered, checkout, parsed, keep, authors, answer.failure);
  };

  let ended: OutcomeWithFollowUps | Pushed;
  try {
    const placed = {
      ...input,
      startHead: checkout.start,
      ...(checkout.onBase?.kind === "merged" ? { mergedBase: checkout.onBase.baseSha } : {}),
    };
    const start = failedSetup === undefined ? placed : { ...placed, failedSetup };
    let done = await round(start, turn, ticket);
    let refusedBefore = false;
    for (let more = 1; "failedCheck" in done; more += 1) {
      const { failedCheck, otherwise } = done;
      // Once in a job: a fixer that does it again would need the test changed, and a person decides
      // that. A job put off for lack of time starts afresh; the limits on rounds bound that.
      if (otherwise !== undefined && refusedBefore) {
        done = otherwise;
        break;
      }
      refusedBefore ||= otherwise !== undefined;
      const next = await governRound(
        deps,
        {
          ...{ threadKey, headSha: pull.headSha, step: "fix" },
          ...(headSha === pull.headSha ? {} : { unpushedSha: headSha }),
        },
        log,
        `The check "${failedCheck.name}" failed on the fixer's last attempt, which was not pushed.`,
      );
      if (next.stopped !== null) {
        done = otherwise ?? next.stopped;
        break;
      }
      // After the governor: a loop that is over ends here, with the notice that names the check.
      if (deps.anotherFixRoundFits?.() === false) {
        log.event("fix.correction-put-off", { head: headSha, rounds: more });
        throw outOfTime();
      }
      done = await round(
        {
          ...{ ...start, lineAllowance: next.lineAllowance },
          failedCheck: shownCheck(failedCheck, scene.fix),
        },
        { ...turn, turns: [...turns], now: ctx.clock.now() },
      );
    }
    ended = done;
  } finally {
    if (keep.work) {
      try {
        const saved = await checkout.preserve("no-push");
        if (saved.kind !== "nothing-to-save") {
          log.event("fix.work-preserved", { outcome: saved.kind, head: headSha });
        }
      } catch {
        log.event("fix.preserve-failed", { head: headSha });
      }
    }
    await checkout.release(keep);
  }
  if (!("newHead" in ended)) return ended;

  const { newHead, result, judged, mode, checks: notes = {} } = ended;
  const { unstable = [], old = [], unreliable = [] } = notes;
  const counts = (tests: readonly CommandTests[]) =>
    tests.map(({ command, count }) => ({ command, count }));
  const { unanswered } = dispositionCoverage(answerable(scene), result);
  log.event("fix.claims", {
    head: newHead,
    mode,
    verified: judged.filter((claim) => claim.judgement === "verified").length,
    refuted: judged.filter((claim) => claim.judgement === "refuted").length,
    unanswered: unanswered.length,
  });
  const claims = scene.findings.map(({ id, fingerprint }) => {
    const claim = judged.find((item) => item.finding === id);
    const judgement: ClaimJudgement = claim?.judgement ?? "unanswered";
    return {
      fingerprint: { ...fingerprint },
      claimed: claim?.claimed ?? null,
      judged: judgement,
    };
  });
  const key = fixClaimsKey(headSha, number);
  const record = { threadKey, kind: FIX_CLAIMS_EFFECT, key, head: headSha };
  await markDone(deps.kit, scope, record, {
    claims,
    ...(unreliable.length === 0 ? {} : { unreliable: counts(unreliable) }),
    ...(unstable.length === 0 ? {} : { unstable: [...unstable] }),
    ...(old.length === 0 ? {} : { old: counts(old) }),
  });
  return { ...ended, unanswered };
}
