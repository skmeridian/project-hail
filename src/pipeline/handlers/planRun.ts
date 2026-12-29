/** One read-only planner run, with durable answer recovery and bounded repair. */
import type { PlanAnswer } from "../types.js";
import { parsePlan } from "../protocol/build.js";
import { repairPrompt } from "./reviewPrompt.js";
import type { RenderedPrompt } from "../prompts.js";
import type { RoleSettings } from "./ports.js";

export type PlanStop = "label-gone" | "closed" | "hold";
/** Opaque identity of the accounted first turn and its reserved budget. */
export interface PlanTurnSession {
  readonly id: string;
}
export type PlanRunResult =
  | { readonly kind: "plan"; readonly plan: PlanAnswer; readonly raw: string }
  | { readonly kind: "no-usable-answer"; readonly reason: string; readonly raw: string | null }
  | { readonly kind: "stopped"; readonly reason: PlanStop }
  | { readonly kind: "out-of-budget" }
  /** The run ended for a reason that says nothing about the issue. Not stored: try again later. */
  | { readonly kind: "interrupted"; readonly reason: string };

export interface PlanCheckout {
  readonly cwd: string;
  readonly scratchDir: string;
  readonly workspaceId: string;
  release(): Promise<void>;
}

export interface ReadOnlyBaseCheckoutPort {
  /** The implementation records a ledger intent before creating the checkout. */
  open(input: {
    readonly baseCommit: string;
    readonly profile: "read-only";
  }): Promise<PlanCheckout>;
}

export interface PlanRunPorts {
  /** A durable lookup by stable run id, including an answer stored before final parsing. */
  readonly stored: (runId: string) => Promise<{
    readonly raw: string | null;
    /** The nonce the stored answer was asked with; a later attempt has another one. */
    readonly nonce: string;
    /** Whether the one repair was used on this answer. */
    readonly repaired: boolean;
    readonly failure?: string;
    readonly final?: PlanRunResult;
  } | null>;
  /** Persists the raw answer before it is parsed or checked. Must be idempotent by run id. */
  readonly storeRaw: (
    runId: string,
    answer: {
      readonly raw: string | null;
      readonly nonce: string;
      readonly repaired: boolean;
      readonly failure?: string;
    },
  ) => Promise<void>;
  /**
   * Stores the interpreted ending for recovery after the raw answer is
   * durable. A stop is never stored: when it is over, the paid answer is used.
   */
  readonly storeFinal: (runId: string, result: PlanRunResult) => Promise<void>;
  readonly baseCommit: string;
  /** Fully resolved role assignment, including label-selected model and effort, budget estimate and time limit. */
  readonly settings: RoleSettings;
  readonly checkout: ReadOnlyBaseCheckoutPort;
  readonly checkStop: () => Promise<PlanStop | null>;
  /** Delegates to the existing accounted agentTurn path; prompt-only runners are refused upstream. */
  readonly agentTurn: (input: {
    readonly role: "plan";
    readonly profile: "read-only";
    readonly settings: RoleSettings;
    readonly prompt: string;
    readonly cwd: string;
    readonly scratchDir: string;
    readonly workspaceId: string;
  }) => Promise<
    | { readonly kind: "answer"; readonly text: string; readonly session: PlanTurnSession }
    | { readonly kind: "out-of-budget" }
    | {
        readonly kind: "failed";
        readonly reason: string;
        /** A rate limit, a time-out, a worker that shuts down: nothing about the issue. */
        readonly transient: boolean;
      }
  >;
  /** The existing format repair, on the first turn's session and reservation. */
  readonly repair: (prompt: string, session: PlanTurnSession) => Promise<string | null>;
  readonly nonce: string;
  readonly prompt: Pick<RenderedPrompt, "text">;
}

const noAnswer = (reason: string, raw: string | null): PlanRunResult => ({
  kind: "no-usable-answer",
  reason,
  raw,
});

/**
 * Runs once per run id; an invalid first result gets only the existing one
 * repair turn. The consent is read before every return of a plan, also one
 * from an earlier attempt. No budget and an interruption are not stored.
 *
 * The run id names the question, not the attempt: issue, round, base commit
 * and text digest. The caller limits the attempts and waits between them.
 */
export async function runPlan(runId: string, ports: PlanRunPorts): Promise<PlanRunResult> {
  const initialStop = await ports.checkStop();
  if (initialStop !== null) return { kind: "stopped", reason: initialStop };
  const prior = await ports.stored(runId);
  if (prior?.final !== undefined) return prior.final;
  if (prior !== null) {
    const { raw, nonce, failure, repaired } = prior;
    const parsed = raw === null ? null : parsePlan(raw, { nonce });
    // An answer whose repair never ran lost its session with the old attempt, so it is asked again.
    if (parsed === null || parsed.ok || repaired) {
      const result: PlanRunResult =
        parsed?.ok === true && raw !== null
          ? { kind: "plan", plan: parsed.value, raw }
          : noAnswer(parsed?.ok === false ? parsed.why : (failure ?? "no-answer"), raw);
      await ports.storeFinal(runId, result);
      return result;
    }
  }
  const checkout = await ports.checkout.open({
    baseCommit: ports.baseCommit,
    profile: "read-only",
  });
  try {
    const duringStop = await ports.checkStop();
    if (duringStop !== null) return { kind: "stopped", reason: duringStop };
    const turn = await ports.agentTurn({
      role: "plan",
      profile: "read-only",
      settings: ports.settings,
      prompt: ports.prompt.text,
      cwd: checkout.cwd,
      scratchDir: checkout.scratchDir,
      workspaceId: checkout.workspaceId,
    });
    if (turn.kind === "out-of-budget") return { kind: "out-of-budget" };
    if (turn.kind === "failed") {
      if (turn.transient) return { kind: "interrupted", reason: turn.reason };
      await ports.storeRaw(runId, {
        raw: null,
        nonce: ports.nonce,
        repaired: false,
        failure: turn.reason,
      });
      const result = noAnswer(turn.reason, null);
      await ports.storeFinal(runId, result);
      return result;
    }
    // The raw answer is durable first, so a retry never asks the model again.
    let raw = turn.text;
    await ports.storeRaw(runId, { raw, nonce: ports.nonce, repaired: false });
    const stopped = await ports.checkStop();
    if (stopped !== null) return { kind: "stopped", reason: stopped };
    let parsed = parsePlan(raw, { nonce: ports.nonce });
    if (!parsed.ok) {
      const repaired = await ports.repair(repairPrompt(parsed, ports.nonce, raw), turn.session);
      if (repaired !== null) {
        raw = repaired;
        await ports.storeRaw(runId, { raw, nonce: ports.nonce, repaired: true });
        parsed = parsePlan(raw, { nonce: ports.nonce });
      }
      const afterRepairStop = await ports.checkStop();
      if (afterRepairStop !== null) return { kind: "stopped", reason: afterRepairStop };
    }
    const result: PlanRunResult = parsed.ok
      ? { kind: "plan", plan: parsed.value, raw }
      : noAnswer(parsed.why, raw);
    await ports.storeFinal(runId, result);
    return result;
  } finally {
    await checkout.release();
  }
}
