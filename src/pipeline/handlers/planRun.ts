/** One read-only planner run, with durable answer recovery and bounded repair. */
import { createHash } from "node:crypto";
import { MAX_PLAN_ANSWER_BYTES } from "../../core/planAnswers.js";
import { storable } from "../../util/storable.js";
import type { PlanAnswer } from "../types.js";
import { parsePlan } from "../protocol/build.js";
import { repairPrompt } from "./reviewPrompt.js";
import type { TicketRefusal } from "./agentTurn.js";

export type PlanStop = "label-gone" | "closed" | "hold" | "text-changed";

/** Stable id for one paid answer; every input that changes the question is part of the key. */
export function planRunId(input: {
  readonly forge: string;
  readonly repoId: string;
  readonly issue: number;
  readonly round: number;
  readonly base: string;
  readonly textDigest: string;
  readonly answerId: string | null;
  /** The words of that answer as they are now: changed ones are another question. */
  readonly answerDigest?: string | null;
  /** Answers of this round that could not be used. Each one makes the next question a new one. */
  readonly badAnswers?: number;
}): string {
  if (
    !Number.isSafeInteger(input.issue) ||
    input.issue < 1 ||
    !Number.isSafeInteger(input.round) ||
    input.round < 1
  ) {
    throw new TypeError("plan run id: issue and round must be positive integers");
  }
  return createHash("sha256")
    .update(
      JSON.stringify([
        input.forge,
        input.repoId,
        input.issue,
        input.round,
        input.base,
        input.textDigest,
        input.answerId,
        input.answerDigest ?? null,
        ...((input.badAnswers ?? 0) === 0 ? [] : [input.badAnswers]),
      ]),
      "utf8",
    )
    .digest("hex");
}

export type PlanRunResult =
  | { readonly kind: "plan"; readonly plan: PlanAnswer; readonly raw: string }
  | { readonly kind: "no-usable-answer"; readonly reason: string; readonly raw: string }
  /** The agent crashed or ran out of time. Not stored: the next attempt is a real one, and the caller counts it. */
  | { readonly kind: "failed"; readonly reason: string }
  | { readonly kind: "stopped"; readonly reason: PlanStop }
  /** No agent may run: the budget, or an agent that may not work here. Not stored: a person changes it. */
  | { readonly kind: "refused"; readonly refusal: TicketRefusal }
  /** The run ended for a reason that says nothing about the issue. Not stored: try again later. */
  | { readonly kind: "interrupted"; readonly reason: string };

/** What a run leaves behind for good. */
export type PlanEnding = Extract<PlanRunResult, { readonly kind: "plan" | "no-usable-answer" }>;

/** How one question to the planner ended. */
export type PlanTurn =
  | {
      readonly kind: "answer";
      readonly text: string;
      /** Every agent that started for it: after a failover an earlier one may have changed files too. */
      readonly runners?: readonly string[];
    }
  | { readonly kind: "refused"; readonly refusal: TicketRefusal }
  | {
      readonly kind: "failed";
      readonly reason: string;
      /** The agent went silent, or its provider was overloaded: nothing about the issue. */
      readonly transient: boolean;
    };

/** Thrown out of a question when the issue was withdrawn, closed or held meanwhile. Its answer does not count. */
export class PlanStoppedError extends Error {
  constructor(readonly reason: PlanStop) {
    super(`planning stopped: ${reason}`);
    this.name = "PlanStoppedError";
  }
}

/** A paid answer as it was stored. */
export interface StoredPlanAnswer {
  readonly raw: string;
  /** The nonce the stored answer was asked with; a later attempt has another one. */
  readonly nonce: string;
  /** Whether the one repair was used on this answer. */
  readonly repaired: boolean;
}

export interface PlanRunPorts {
  /** A durable lookup by stable run id, including an answer stored before final parsing. */
  readonly stored: (
    runId: string,
  ) => Promise<(StoredPlanAnswer & { readonly final?: PlanEnding }) | null>;
  /** Persists the raw answer before it is parsed or checked. Must be idempotent by run id. */
  readonly storeRaw: (runId: string, answer: StoredPlanAnswer) => Promise<void>;
  /**
   * Stores the interpreted ending for recovery after the raw answer is
   * durable. A stop is never stored: when it is over, the paid answer is used.
   */
  readonly storeFinal: (runId: string, result: PlanEnding) => Promise<void>;
  readonly checkStop: () => Promise<PlanStop | null>;
  /**
   * Asks the planner once, in a read-only checkout of the base commit that is
   * made at the first question and kept for the repair. See `createPlanTurns`.
   */
  readonly ask: (prompt: string) => Promise<PlanTurn>;
  /** Gives the checkout back, if one was made. */
  readonly close: () => Promise<void>;
  readonly nonce: string;
  /** The whole first question; see `renderPlannerPrompt`. */
  readonly prompt: string;
}

/**
 * The answer as it is stored, and as every attempt reads it: Postgres refuses
 * some characters, and a text over its limit keeps its end, where the result is.
 */
export function keptAnswer(text: string): string {
  // No character of a string takes more than three bytes.
  return storable(text.slice(-Math.floor(MAX_PLAN_ANSWER_BYTES / 3)));
}

const failed = ({
  reason,
  transient,
}: Extract<PlanTurn, { readonly kind: "failed" }>): PlanRunResult => ({
  kind: transient ? "interrupted" : "failed",
  reason,
});

const noAnswer = (reason: string, raw: string): PlanEnding => ({
  kind: "no-usable-answer",
  reason,
  raw,
});

/**
 * Runs once per run id; an invalid first result gets only the existing one
 * repair turn. The consent is read before every return of a plan, also one
 * from an earlier attempt. Only an answer is
 * stored: a refusal, an interruption and a failure are not.
 *
 * The run id names the question, not the attempt: issue, round, base commit
 * and text digest. The caller limits the attempts and waits between them.
 */
export async function runPlan(runId: string, ports: PlanRunPorts): Promise<PlanRunResult> {
  try {
    return await planOnce(runId, ports);
  } catch (error) {
    if (error instanceof PlanStoppedError) return { kind: "stopped", reason: error.reason };
    throw error;
  } finally {
    await ports.close();
  }
}

async function planOnce(runId: string, ports: PlanRunPorts): Promise<PlanRunResult> {
  const { nonce } = ports;
  const goOn = async (): Promise<void> => {
    const stop = await ports.checkStop();
    if (stop !== null) throw new PlanStoppedError(stop);
  };
  const end = async (result: PlanEnding): Promise<PlanRunResult> => {
    await ports.storeFinal(runId, result);
    return result;
  };
  await goOn();
  const prior = await ports.stored(runId);
  if (prior?.final !== undefined) return prior.final;
  if (prior !== null) {
    const { raw, repaired } = prior;
    const parsed = parsePlan(raw, { nonce: prior.nonce });
    if (parsed.ok) return end({ kind: "plan", plan: parsed.value, raw });
    // An answer whose repair never ran is asked again: its checkout went with the old attempt.
    if (repaired) return end(noAnswer(parsed.why, raw));
  }
  const first = await ports.ask(ports.prompt);
  if (first.kind === "refused") return first;
  if (first.kind === "failed") return failed(first);
  // The raw answer is durable first, so a retry never asks the model again.
  let raw = keptAnswer(first.text);
  await ports.storeRaw(runId, { raw, nonce, repaired: false });
  await goOn();
  let parsed = parsePlan(raw, { nonce });
  if (!parsed.ok) {
    const second = await ports.ask(repairPrompt(parsed, nonce, raw));
    if (second.kind === "refused") return second;
    if (second.kind === "failed") return failed(second);
    raw = keptAnswer(second.text);
    await ports.storeRaw(runId, { raw, nonce, repaired: true });
    await goOn();
    parsed = parsePlan(raw, { nonce });
  }
  return end(parsed.ok ? { kind: "plan", plan: parsed.value, raw } : noAnswer(parsed.why, raw));
}
