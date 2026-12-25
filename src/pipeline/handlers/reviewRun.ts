/** Running one review by an agent: checkout, turn, one repair, parsed result. */
import type { HandlerContext } from "../../core/types.js";
import type { PullRequest } from "../../forge/types.js";
import type { RunResult } from "../../runners/types.js";
import { parseReviewResult } from "../protocol/parse.js";
import type { ParsedResult, ReviewResult } from "../types.js";
import { runTurn } from "./agentTurn.js";
import type { Ticket, TicketRefusal, TurnInput } from "./agentTurn.js";
import type { AgentStepDeps } from "./ports.js";
import { repairPrompt } from "./reviewPrompt.js";

/** What one review run is given besides its turn and ticket. */
export interface ReviewRun {
  /** The pull request at the head to review. */
  readonly pull: PullRequest;
  readonly prompt: string;
  readonly nonce: string;
  /** Called once when the first run handed back an answer, before the answer is judged. */
  readonly onAnswer?: () => Promise<void>;
}

/**
 * Runs a review turn in a read-only checkout and parses its result, with at
 * most one repair turn. The one way a review by an agent is run, for the
 * internal review and for an external reviewer that is a local agent.
 *
 * Invariant: the checkout is released in `finally`, and a ticket whose
 * checkout could not be made leaves no reservation and no open run behind.
 */
export async function runReview(
  deps: AgentStepDeps,
  ctx: HandlerContext,
  turn: TurnInput,
  ticket: Ticket,
  { pull, prompt, nonce, onAnswer }: ReviewRun,
): Promise<
  | {
      readonly parsed: ParsedResult<ReviewResult>;
      readonly result: RunResult;
      readonly ticket: Ticket;
    }
  | TicketRefusal
> {
  let checkout;
  try {
    checkout = await deps.checkouts.acquire({
      pull,
      headSha: pull.headSha,
      threadKey: turn.threadKey,
      jobId: ctx.job.id,
      profile: "read-only",
      signal: ctx.signal,
    });
  } catch (error) {
    // Nothing ran: the reservation must not stand and the run's row must not stay open.
    await deps.budget.release(ticket.reservationId);
    await deps.runs.finish(ticket.runId, { state: "exited", exitCode: null, failure: "launch" });
    throw error;
  }
  try {
    await ctx.heartbeat();
    const run = {
      prompt,
      nonce,
      cwd: checkout.cwd,
      scratchDir: checkout.scratchDir,
      headSha: pull.headSha,
      signal: ctx.signal,
      onActivity: () => ctx.activity(),
    };
    const first = await runTurn(deps, turn, run, ticket);
    if (first.kind !== "ran") return first;
    const unfinished: ParsedResult<ReviewResult> = {
      ok: false,
      why: "missing",
      detail: "the run did not reach a final answer",
    };
    let { result } = first;
    if (result.ok) await onAnswer?.();
    let used = first.ticket;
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
        parsed = result.ok ? parseReviewResult(result.finalMessage, { nonce }) : unfinished;
      }
    }
    return { parsed, result, ticket: used };
  } finally {
    await checkout.release();
  }
}
