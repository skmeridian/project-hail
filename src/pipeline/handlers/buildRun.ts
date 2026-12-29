/** One paid build of a planned issue: the agent's turns, the host's checks, and one saved result. */
import type { ProofRuling } from "../build/judgeProof.js";
import { parseBuild } from "../protocol/build.js";
import type { BuildAnswer, ParsedResult, ProvingTest } from "../types.js";
import type { TicketRefusal } from "./agentTurn.js";
import type { BuildCheckResult, BuildHold } from "./buildCheck.js";
import type { BuildSave } from "./buildPorts.js";
import { keptAnswer, PlanStoppedError } from "./planRun.js";
import type { BuildCorrection } from "./issuePrompt.js";
import type { TurnCount } from "./issueTurn.js";
import type { PlanStop, PlanTurn } from "./planRun.js";

type BadAnswer = Extract<ParsedResult<never>, { readonly ok: false }>;

/** What the agent is asked. */
export type BuildQuestion =
  | { readonly kind: "build" }
  /** Its last answer had no result that can be read. */
  | { readonly kind: "repair"; readonly problem: BadAnswer; readonly raw: string }
  /** The host's checks did not pass. `tell` can hold output of the repository's code: untrusted text. */
  | { readonly kind: "correct"; readonly code: BuildCorrection; readonly tell: string };

/** A paid answer together with the work it speaks of. */
export interface StoredBuildAnswer {
  readonly raw: string;
  /** The nonce the answer was asked with; a later attempt has another one. */
  readonly nonce: string;
  /** How many corrections this attempt has paid for or begun, and how many repairs. */
  readonly corrections: number;
  readonly repairs: number;
  /** The id of the kept patch; null when the agent changed nothing. */
  readonly work: string | null;
  /** The agents that worked on it, each once. */
  readonly runners: readonly string[];
}

export type BuildEnd =
  | {
      readonly kind: "saved";
      readonly commit: string;
      readonly answer: BuildAnswer;
      readonly proof: ProofRuling;
      readonly holds: readonly BuildHold[];
      /** The agents that wrote it. */
      readonly runners: readonly string[];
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
  /**
   * The host could not find out whether the work is good. The work and its
   * answer are used again, without a new turn. It can stay so for ever, as
   * with a check that always runs out of time: the caller limits how long.
   */
  | { readonly kind: "unchecked"; readonly code: string }
  /** The base is not in the default branch's history any more. What was stored for it is of no use. */
  | { readonly kind: "base-gone" }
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
  /**
   * Notes for good that a first turn of this issue begins. It has no answer
   * yet to be counted in, so the caller limits how many of them it allows.
   */
  readonly began: () => Promise<void>;
  /** Takes the last `began` back: no model started. */
  readonly notBegun: () => Promise<void>;
  /** Replaces the stored answer, in one statement. */
  readonly storeAnswer: (answer: StoredBuildAnswer) => Promise<void>;
  /** Puts exactly this kept work into the checkout. False: it is gone or does not apply. */
  readonly resume: (work: string) => Promise<boolean>;
  /**
   * Counts the turn when an agent, a budget and a checkout are there, right
   * before the agent starts, and takes it back when certainly no model
   * started: a pause and an overload spend nothing, a crash during the turn
   * does. Throws {@link PlanStoppedError} when the run was ended because
   * the issue was withdrawn, closed, held or changed.
   */
  readonly ask: (question: BuildQuestion, count: TurnCount) => Promise<PlanTurn>;
  /**
   * Commits what the agent left in the tree and names the head. Null: the
   * files are those of the base. Throws when a process may still write there.
   */
  readonly commit: () => Promise<string | null>;
  /** Looks for secrets in everything the commits add. `incomplete`: not all of it could be scanned. */
  readonly secrets: () => Promise<"none" | "found" | "incomplete">;
  /** Stores the work as a patch outside the checkout. */
  readonly keep: () => Promise<KeptWork>;
  readonly check: (commit: string, tests: readonly ProvingTest[]) => Promise<BuildCheckResult>;
  readonly checkStop: () => Promise<PlanStop | null>;
  /** Saves the files of the checked commit for good, and names the commit that holds them. */
  readonly save: (commit: string) => Promise<BuildSave>;
  /** Gives the checkout back, if one was made. */
  readonly close: () => Promise<void>;
}

export interface BuildRunInput {
  readonly nonce: string;
  /** How often the agent may correct what the host's checks found, over all runs of this attempt. */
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
 * - Corrections and the one repair are counted in the stored answer before
 *   the turn begins. So an attempt pays for a limited number of turns, however
 *   often it is interrupted.
 * - Work with a secret in it, or that could not be scanned, is stored nowhere.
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
  const secrets = commit === null ? "none" : await ports.secrets();
  if (secrets === "none") return { commit };
  const code = secrets === "found" ? "build-secret-found" : "build-scan-incomplete";
  return { end: { kind: "refused", code, rules: [] } };
}

type Asked =
  | { readonly end: BuildEnd }
  | { readonly answer: StoredBuildAnswer; readonly commit: string | null };

/** One question. Whatever it ends with, the work is kept before anything is said about it. */
async function ask(
  input: BuildRunInput,
  ports: BuildRunPorts,
  question: BuildQuestion,
  before: StoredBuildAnswer | null,
): Promise<Asked> {
  const spent = {
    corrections: (before?.corrections ?? 0) + (question.kind === "correct" ? 1 : 0),
    repairs: (before?.repairs ?? 0) + (question.kind === "repair" ? 1 : 0),
  };
  const count: TurnCount =
    before === null
      ? { begin: () => ports.began(), undo: () => ports.notBegun() }
      : {
          begin: () => ports.storeAnswer({ ...before, ...spent }),
          undo: () => ports.storeAnswer(before),
        };
  let turn: PlanTurn | PlanStoppedError;
  try {
    turn = await ports.ask(question, count);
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
    if (turn.reason === "base-moved") return { end: { kind: "base-gone" } };
    const kind = turn.transient ? "interrupted" : "failed";
    return {
      end: { kind, code: turn.transient ? "build-agent-interrupted" : "build-agent-failed" },
    };
  }
  if (kept.kind === "too-large") {
    return { end: { kind: "refused", code: "build-work-too-large", rules: [] } };
  }
  const { nonce } = input;
  const answer: StoredBuildAnswer = {
    raw: keptAnswer(turn.text),
    nonce,
    ...spent,
    work: kept.work,
    runners: [...new Set([...(before?.runners ?? []), ...(turn.runners ?? [])])],
  };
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
  let asked = (await recovered(ports)) ?? (await ask(input, ports, { kind: "build" }, null));
  for (;;) {
    if ("end" in asked) return asked.end;
    const { answer, commit } = asked;
    const parsed = parseBuild(answer.raw, { nonce: answer.nonce });
    if (!parsed.ok) {
      if (answer.repairs > 0) return { kind: "failed", code: "build-no-usable-answer" };
      const { raw } = answer;
      asked = await ask(input, ports, { kind: "repair", problem: parsed, raw }, answer);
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
    if (checked.kind === "unread") return { kind: "unchecked", code: checked.code };
    if (checked.kind === "again") {
      if (answer.corrections >= input.corrections) return { kind: "failed", code: checked.code };
      const { code, tell } = checked;
      asked = await ask(input, ports, { kind: "correct", code, tell }, answer);
      continue;
    }

    const reason = await ports.checkStop();
    if (reason !== null) return { kind: "stopped", reason };
    const saved = await ports.save(commit);
    if (saved.kind === "too-large") {
      return { kind: "refused", code: "build-work-too-large", rules: [] };
    }
    const { proof, holds } = checked;
    const { runners } = answer;
    return { kind: "saved", commit: saved.commit, answer: built, proof, holds, runners };
  }
}
