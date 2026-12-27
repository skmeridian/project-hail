/** Running one review by an agent: checkout, turn, one repair, parsed result. */
import { errorText } from "../../core/retry.js";
import type { HandlerContext, VerdictRecord } from "../../core/types.js";
import type { RunResult } from "../../runners/types.js";
import type { RenderedPrompt } from "../prompts.js";
import { parseReviewResult } from "../protocol/parse.js";
import type { ParsedResult, ReviewResult } from "../types.js";
import { runTurn } from "./agentTurn.js";
import type { Ticket, TicketRefusal, TurnInput } from "./agentTurn.js";
import type { Scope } from "./common.js";
import type { AgentStepDeps, BaseChangeLimits, BaseChanges, Checkout, TakenName } from "./ports.js";
import { repairPrompt } from "./reviewPrompt.js";
import { watchRuns } from "./runWatch.js";
import { isStillNeeded } from "./stillNeeded.js";
import { answeredBefore, questionId, settleSuperseded } from "./superseded.js";

/** What one review run is given besides its turn and ticket. */
export interface ReviewRun {
  readonly scope: Scope;
  /** The commit under review. */
  readonly headSha: string;
  /** Opens the read-only checkout of `headSha`. */
  readonly checkout: () => Promise<Checkout>;
  /**
   * `review.base_changes`, or null when the review is told nothing about what
   * the base did meanwhile: neither the question whether the change is still
   * needed nor the names the base has given away.
   */
  readonly baseLimits: BaseChangeLimits | null;
  /** Earlier reviews, one of which may have answered that question. */
  readonly history: readonly VerdictRecord[];
  readonly render: (baseChanges: BaseChanges | null, taken: readonly TakenName[]) => RenderedPrompt;
  readonly nonce: string;
  /** Called once when the first run handed back an answer, before the answer is judged. */
  readonly onAnswer?: () => Promise<void>;
}

/**
 * Opens the checkout and reads from it what the base did to the same files.
 * `baseChanges` is null when there is nothing to ask: no such file, or an
 * earlier review among `history` or a person has answered the same.
 * `baseUnknown` when git cannot tell: then nothing is asked either, and the
 * review has to say so. `taken` are the new files whose name the base has
 * given away.
 */
async function openMaterial(
  deps: AgentStepDeps,
  ctx: HandlerContext,
  threadKey: string,
  { scope, headSha, baseLimits: limits, history, checkout: open }: ReviewRun,
) {
  const checkout = await open();
  try {
    if (limits === null) return { checkout, baseChanges: null, baseUnknown: false, taken: [] };
    // A hint for the reviewer, no part of the verdict: without it the review goes on.
    const taken = await checkout.takenNames().catch((error: unknown) => {
      if (ctx.signal.aborted) throw error;
      ctx.log.event("review.names-unread", { head: headSha, error: errorText(error) });
      return [];
    });
    if (taken.length > 0) {
      ctx.log.event("review.names-taken", { head: headSha, files: taken.length });
    }
    const found = await checkout.baseChanges(limits);
    if (found === "unknown") {
      ctx.log.event("review.no-common-commit", { head: headSha });
      return { checkout, baseChanges: null, baseUnknown: true, taken };
    }
    if (found === null) return { checkout, baseChanges: null, baseUnknown: false, taken };
    const { baseTip: base, files } = found;
    const asked =
      !answeredBefore(history, found) &&
      !(await isStillNeeded(deps.kit, scope, threadKey, questionId(found)));
    const shown = files.filter(({ diff }) => diff !== null).length;
    const fields = { head: headSha, base, files: files.length, shown, asked };
    ctx.log.event("review.base-changed", fields);
    return { checkout, baseChanges: asked ? found : null, baseUnknown: false, taken };
  } catch (error) {
    await checkout.release();
    throw error;
  }
}

/** What a review run gave back. */
export interface ReviewRan {
  readonly parsed: ParsedResult<ReviewResult>;
  readonly result: RunResult;
  /** Whether the run that gave `parsed` was given the change. Not so after a repair turn. */
  readonly heldChange: boolean;
  readonly ticket: Ticket;
  readonly rendered: RenderedPrompt;
  readonly baseChanges: BaseChanges | null;
  readonly baseUnknown: boolean;
  /** New files whose name or number the base has given away. */
  readonly taken: readonly TakenName[];
}

/**
 * Runs a review turn in a read-only checkout and parses its result, with at
 * most one repair turn. The one way a review by an agent is run, for the
 * internal review and for an external reviewer that is a local agent.
 *
 * Invariants:
 * - The checkout is released in `finally`, and a ticket whose checkout could
 *   not be made leaves no reservation and no open run behind.
 * - The repair turn is another run, perhaps by another agent, and is given the
 *   unreadable answer but not the change. `heldChange` says so, and the verdict
 *   rule takes findings from it and never a pass.
 */
export async function runReview(
  deps: AgentStepDeps,
  ctx: HandlerContext,
  turn: TurnInput,
  ticket: Ticket,
  review: ReviewRun,
): Promise<ReviewRan | TicketRefusal> {
  const { headSha, nonce } = review;
  let material;
  try {
    material = await openMaterial(deps, ctx, turn.threadKey, review);
  } catch (error) {
    // Nothing ran: the reservation must not stand and the run's row must not stay open.
    await deps.budget.release(ticket.reservationId);
    await deps.runs.finish(ticket.runId, { state: "exited", exitCode: null, failure: "launch" });
    throw error;
  }
  const { checkout, baseChanges, baseUnknown, taken } = material;
  let processLeft = false;
  try {
    await ctx.heartbeat();
    const rendered = review.render(baseChanges, taken);
    const run = {
      prompt: rendered.text,
      nonce,
      cwd: checkout.cwd,
      scratchDir: checkout.scratchDir,
      workspaceId: checkout.workspaceId,
      headSha,
      watch: watchRuns(deps.kit, ctx),
      onActivity: () => ctx.activity(),
      onProcessLeft: () => {
        processLeft = true;
      },
    };
    const first = await runTurn(deps, turn, run, ticket);
    if (first.kind !== "ran") return first;
    const unfinished: ParsedResult<ReviewResult> = {
      ok: false,
      why: "missing",
      detail: "the run did not reach a final answer",
    };
    let { result } = first;
    if (result.ok) await review.onAnswer?.();
    let used = first.ticket;
    let heldChange = result.answeredApart !== true;
    let parsed = result.ok ? parseReviewResult(result.finalMessage, { nonce }) : unfinished;
    if (!parsed.ok && result.ok) {
      // One bounded repair turn: the validation error goes back, the reviewed material does not.
      ctx.log.event("review.repair", { why: parsed.why });
      const repair = await runTurn(deps, turn, {
        ...run,
        prompt: repairPrompt(parsed, nonce, result.finalMessage),
      });
      if (repair.kind === "ran") {
        result = repair.result;
        used = repair.ticket;
        heldChange = false;
        parsed = result.ok ? parseReviewResult(result.finalMessage, { nonce }) : unfinished;
      }
    }
    if (parsed.ok) {
      const findings = settleSuperseded(parsed.value.findings, baseChanges !== null);
      parsed = { ok: true, value: { ...parsed.value, findings } };
    }
    return { parsed, result, heldChange, ticket: used, rendered, baseChanges, baseUnknown, taken };
  } finally {
    await checkout.release({ processLeft });
  }
}
