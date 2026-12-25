/**
 * One fix round inside a checkout, from the first run to the record of what
 * the fixer claimed. The start of a round and what follows it are the
 * caller's: a round at the pull request's head and one on a commit of shadow
 * mode differ there and nowhere else.
 */
import type { OutcomeWithFollowUps } from "../../core/followUps.js";
import { ROUND_STEPS } from "../limits/roundSteps.js";
import { dispositionCoverage } from "../protocol/coverage.js";
import { parseResult } from "../protocol/parse.js";
import type { CheckedFixResult } from "../protocol/parse.js";
import type { ClaimJudgement, ParsedResult } from "../types.js";
import { runTurn } from "./agentTurn.js";
import type { Ticket, TurnInput } from "./agentTurn.js";
import { assertSameMode } from "./common.js";
import { knownOf, markDone } from "./effect.js";
import type { FixCheckout, FixSettings } from "./fixPorts.js";
import { answerable, finishInCheckout } from "./fixPush.js";
import type { FixScene, Pushed } from "./fixPush.js";
import type { AgentStepDeps } from "./ports.js";
import { repairPrompt } from "./reviewPrompt.js";
import { refusalStop } from "./shared.js";

/**
 * What the fixer claimed about each finding of a head, keyed by the head it
 * was given: `{ claims: [{ fingerprint, claimed, judged }] }`, host-computed
 * values only. The loop governor reads it to see a finding return after a
 * claimed fix. The first finished round of a head is the one recorded.
 */
export const FIX_CLAIMS_EFFECT = "fix-claims";

/** The turn of a fix round: whose it is and which round of the pull request it is. */
export function fixTurn(
  scene: Pick<FixScene, "ctx" | "scope" | "threadKey">,
  fix: FixSettings,
  spentByHead: Readonly<Record<string, number>>,
  authorTrusted: boolean,
): TurnInput {
  const { ctx, scope, threadKey } = scene;
  return {
    ...{ jobId: ctx.job.id, threadKey, repo: scope.pr.repo.slug },
    ...{ role: fix.fix.assignment.role, profile: "workspace-write", settings: fix.fix },
    round: Object.values(spentByHead).reduce((sum, runs) => sum + runs, 1),
    repoConfigTrusted: authorTrusted,
    ...{ now: ctx.clock.now(), log: ctx.log, writes: scope.writes },
  };
}

/** A round that finished, with the ids of the findings nobody answered. */
export interface FinishedRound extends Pushed {
  readonly unanswered: readonly string[];
}

/**
 * Runs the fixer in the checkout, asks once more for an answer that cannot be
 * read, and hands the tree to the host (`finishInCheckout`).
 *
 * Invariants:
 * - The ticket's budget is given back when no checkout can be made.
 * - A run that gave a final answer is spent once in the step ledger, at the
 *   commit the round started from, before anything is judged.
 * - Work is preserved unless it was pushed, stored or refused, and the
 *   checkout is released on every path.
 */
export async function runFixRound(
  deps: AgentStepDeps,
  scene: FixScene,
  start: { readonly prompt: string; readonly nonce: string },
  turn: TurnInput,
  ticket: Ticket,
  acquire: () => Promise<FixCheckout>,
): Promise<OutcomeWithFollowUps | FinishedRound> {
  const { ctx, scope, threadKey, pull, startSha: headSha } = scene;
  const { log } = ctx;
  const { prompt, nonce } = start;
  const at = { threadKey, head: pull.headSha };
  let checkout: FixCheckout;
  try {
    checkout = await acquire();
  } catch (error) {
    await deps.budget.release(ticket.reservationId);
    await deps.runs.finish(ticket.runId, { state: "exited", exitCode: null, failure: "launch" });
    throw error;
  }

  const keep = { work: true };
  let ended: OutcomeWithFollowUps | Pushed;
  try {
    await ctx.heartbeat();
    const run = {
      ...{ prompt, nonce },
      cwd: checkout.cwd,
      scratchDir: checkout.scratchDir,
      headSha,
      signal: ctx.signal,
      onActivity: () => ctx.activity(),
    };
    const first = await runTurn(deps, turn, run, ticket);
    if (first.kind !== "ran") return refusalStop(first, at);
    const unfinished: ParsedResult<CheckedFixResult> = {
      ok: false,
      why: "missing",
      detail: "the run did not reach a final answer",
    };
    let answer = first.result;
    const authors = [...first.started];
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
      assertSameMode(scope);
      await deps.steps.spend({ threadKey, headSha, step: ROUND_STEPS.fix }, scope.writes);
    }
    ended = await finishInCheckout(deps, scene, checkout, parsed, keep, authors);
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
    await checkout.release();
  }
  if (!("newHead" in ended)) return ended;

  const { newHead, result, judged, mode } = ended;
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
  const record = { threadKey, kind: FIX_CLAIMS_EFFECT, key: headSha, head: headSha };
  await markDone(deps.kit, knownOf(scope.writes), record, { claims });
  return { ...ended, unanswered };
}
