/** One paid build of a planned issue: the agent's turns, the host's checks, and one saved result. */
import type { ProofRuling } from "../build/judgeProof.js";
import { parseBuild } from "../protocol/build.js";
import type { BuildAnswer, ParsedResult, ProvingTest } from "../types.js";
import type { TicketRefusal } from "./agentTurn.js";
import type { BuildCheckResult } from "./buildCheck.js";
import { PlanStoppedError } from "./planRun.js";
import type { PlanStop, PlanTurn } from "./planRun.js";

type BadAnswer = Extract<ParsedResult<never>, { readonly ok: false }>;

/** What the agent is asked. */
export type BuildQuestion =
  | { readonly kind: "build" }
  /** Its last answer had no result that can be read. */
  | { readonly kind: "repair"; readonly problem: BadAnswer; readonly raw: string }
  /** The host's checks did not pass. `tell` can hold output of the repository's code: untrusted text. */
  | { readonly kind: "correct"; readonly code: string; readonly tell: string };

/** A paid answer together with the work it speaks of. */
export interface StoredBuildAnswer {
  readonly raw: string;
  /** The nonce the answer was asked with; a later attempt has another one. */
  readonly nonce: string;
  /** Whether this is the answer to the one repair. */
  readonly repaired: boolean;
  /** The id of the kept patch; null when the agent changed nothing. */
  readonly work: string | null;
}

export type BuildEnd =
  | {
      readonly kind: "saved";
      readonly commit: string;
      readonly answer: BuildAnswer;
      readonly proof: ProofRuling;
      readonly holds: readonly string[];
    }
  /** The agent did not build it and says why. Its work, if any, is kept. */
  | { readonly kind: "not-built"; readonly answer: BuildAnswer }
  /** This attempt failed. The caller counts it. */
  | { readonly kind: "failed"; readonly code: string }
  /** The host does not take this work, and another attempt would not change that. */
  | { readonly kind: "refused"; readonly code: string; readonly rules: readonly string[] }
  /** The person took it back, closed it, held it or changed its text. No attempt. */
  | { readonly kind: "stopped"; readonly reason: PlanStop }
  /** No agent may run. A person changes it. */
  | { readonly kind: "no-agent"; readonly refusal: TicketRefusal }
  /** Nothing about the issue: try again later. A stored answer is then used again. */
  | { readonly kind: "interrupted"; readonly code: string };

/** What became of the work in the checkout. */
export type KeptWork =
  { readonly kind: "kept"; readonly work: string | null } | { readonly kind: "too-large" };

export interface BuildRunPorts {
  /**
   * The answer of an earlier run at the same question, if it was stored. A
   * failed attempt makes the next question a new one: else its answer, which
   * did not pass, would be read again for ever.
   */
  readonly stored: () => Promise<StoredBuildAnswer | null>;
  /** Replaces the stored answer, in one statement. */
  readonly storeAnswer: (answer: StoredBuildAnswer) => Promise<void>;
  /** Puts exactly this kept work into the checkout. False: it is gone or does not apply. */
  readonly resume: (work: string) => Promise<boolean>;
  /** Throws {@link PlanStoppedError} when the run was ended because the issue was withdrawn, closed, held or changed. */
  readonly ask: (question: BuildQuestion) => Promise<PlanTurn>;
  /**
   * Commits what the agent left in the tree and names the head. Null: the
   * files are those of the base. Throws when a process may still write there.
   */
  readonly commit: () => Promise<string | null>;
  /** Looks for secrets in everything the commit adds. */
  readonly holdsSecret: (commit: string) => Promise<boolean>;
  /** Stores the work as a patch outside the checkout. */
  readonly keep: () => Promise<KeptWork>;
  readonly check: (commit: string, tests: readonly ProvingTest[]) => Promise<BuildCheckResult>;
  readonly checkStop: () => Promise<PlanStop | null>;
  /** Saves the checked commit for good. Saving the same one again changes nothing. */
  readonly save: (commit: string) => Promise<"kept" | "too-large">;
  /** Gives the checkout back, if one was made. */
  readonly close: () => Promise<void>;
}

export interface BuildRunInput {
  readonly nonce: string;
  /** How often the agent may correct what the host's checks found. */
  readonly corrections: number;
  /** The test that the plan names; used when the builder names none. */
  readonly planTest: ProvingTest | null;
}

/**
 * Runs one attempt.
 *
 * Invariants:
 * - An answer counts only together with the work it speaks of. The work is
 *   kept first and the answer stored after it with the id of that work, so a
 *   worker that dies loses at most the turn that was running. An answer whose
 *   work cannot be put back is not used, and the agent is asked again.
 * - Work with a secret in it is stored nowhere.
 * - Every check sees the commit that is saved. After another turn all of them
 *   run again for the new one.
 * - The person's word is read last, right before the result is saved.
 * - An error goes through, and nothing is done after it but giving the
 *   checkout back. So a lost lease writes nothing.
 */
export async function runBuild(input: BuildRunInput, ports: BuildRunPorts): Promise<BuildEnd> {
  try {
    return await buildOnce(input, ports);
  } finally {
    await ports.close();
  }
}

/** The head of the checkout, or the end when it holds a secret. */
async function cleanCommit(
  ports: BuildRunPorts,
): Promise<{ readonly commit: string | null } | { readonly end: BuildEnd }> {
  const commit = await ports.commit();
  if (commit === null || !(await ports.holdsSecret(commit))) return { commit };
  return { end: { kind: "refused", code: "build-secret-found", rules: [] } };
}

type Asked =
  | { readonly end: BuildEnd }
  | { readonly answer: StoredBuildAnswer; readonly commit: string | null };

/** One question. Whatever it ends with, the work is kept before anything is said about it. */
async function ask(
  input: BuildRunInput,
  ports: BuildRunPorts,
  question: BuildQuestion,
): Promise<Asked> {
  let turn: PlanTurn | PlanStoppedError;
  try {
    turn = await ports.ask(question);
  } catch (error) {
    if (!(error instanceof PlanStoppedError)) throw error;
    turn = error;
  }
  // No agent ran, so there is nothing new in the checkout, or not even a checkout.
  if (!(turn instanceof PlanStoppedError) && turn.kind === "refused") {
    return { end: { kind: "no-agent", refusal: turn.refusal } };
  }
  const clean = await cleanCommit(ports);
  if ("end" in clean) return clean;
  const kept: KeptWork = clean.commit === null ? { kind: "kept", work: null } : await ports.keep();
  if (turn instanceof PlanStoppedError) return { end: { kind: "stopped", reason: turn.reason } };
  if (turn.kind === "failed") {
    const kind = turn.transient ? "interrupted" : "failed";
    return {
      end: { kind, code: turn.transient ? "build-agent-interrupted" : "build-agent-failed" },
    };
  }
  if (kept.kind === "too-large") {
    return { end: { kind: "refused", code: "build-work-too-large", rules: [] } };
  }
  const { nonce } = input;
  const repaired = question.kind === "repair";
  const answer: StoredBuildAnswer = { raw: turn.text, nonce, repaired, work: kept.work };
  await ports.storeAnswer(answer);
  return { answer, commit: clean.commit };
}

/** The stored answer with its work back in the checkout, or null when the agent has to be asked. */
async function recovered(ports: BuildRunPorts): Promise<Asked | null> {
  const answer = await ports.stored();
  if (answer === null) return null;
  if (answer.work === null) return { answer, commit: null };
  if (!(await ports.resume(answer.work))) return null;
  const clean = await cleanCommit(ports);
  return "end" in clean ? clean : { answer, commit: clean.commit };
}

async function buildOnce(input: BuildRunInput, ports: BuildRunPorts): Promise<BuildEnd> {
  const withdrawn = await ports.checkStop();
  if (withdrawn !== null) return { kind: "stopped", reason: withdrawn };
  let asked = (await recovered(ports)) ?? (await ask(input, ports, { kind: "build" }));
  let corrections = 0;
  for (;;) {
    if ("end" in asked) return asked.end;
    const { answer, commit } = asked;
    const parsed = parseBuild(answer.raw, { nonce: answer.nonce });
    if (!parsed.ok) {
      if (answer.repaired) return { kind: "failed", code: "build-no-usable-answer" };
      asked = await ask(input, ports, { kind: "repair", problem: parsed, raw: answer.raw });
      continue;
    }
    const built = parsed.value;
    // The outcome word alone decides; commits beside another word are never published.
    if (built.outcome !== "built") return { kind: "not-built", answer: built };
    if (commit === null) return { kind: "failed", code: "build-no-commit" };

    const tests =
      built.tests.length > 0 || input.planTest === null ? built.tests : [input.planTest];
    const checked = await ports.check(commit, tests);
    if (checked.kind === "refused") return checked;
    if (checked.kind === "unread") return { kind: "interrupted", code: checked.code };
    if (checked.kind === "again") {
      if (corrections >= input.corrections) return { kind: "failed", code: checked.code };
      corrections += 1;
      const { code, tell } = checked;
      asked = await ask(input, ports, { kind: "correct", code, tell });
      continue;
    }

    const reason = await ports.checkStop();
    if (reason !== null) return { kind: "stopped", reason };
    if ((await ports.save(commit)) === "too-large") {
      return { kind: "refused", code: "build-work-too-large", rules: [] };
    }
    const { proof, holds } = checked;
    return { kind: "saved", commit, answer: built, proof, holds };
  }
}
