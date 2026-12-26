/** Runs the steps on a code host and lays the answers of two of them side by side. */
import { isHostError } from "../../src/forge/types.js";
import { MERGE_STEPS } from "./mergeSteps.js";
import { PUSH_STEPS } from "./pushSteps.js";
import { QUEUE_STEPS } from "./queueSteps.js";
import { FIRST_STEPS, NOT_TRIED, NotTriedError } from "./steps.js";
import type { RunContext, Step } from "./steps.js";

/** All steps, in order. */
export const STEPS: readonly Step[] = [
  ...FIRST_STEPS,
  ...MERGE_STEPS,
  ...PUSH_STEPS,
  ...QUEUE_STEPS,
];

/** How one step ended. */
export interface Answer {
  /** `ok`, the kind of a refusal, the name of another error, or `not tried`. */
  readonly result: string;
  /** What a read showed afterwards; empty unless the step ended well. */
  readonly after: string;
}

const NOT_RUN: Answer = { result: "not tried", after: "" };

/**
 * Runs every step in order. One that fails stops no other; those that need
 * what it did not make are not tried. Once `stopped` says so, nothing more is.
 *
 * Invariant: an answer never holds the text of an error, which may quote the code host.
 */
export async function runSteps(
  steps: readonly Step[],
  context: RunContext,
  stopped: () => boolean = () => false,
): Promise<Answer[]> {
  const answers: Answer[] = [];
  for (const step of steps) {
    if (stopped()) {
      answers.push(NOT_RUN);
      continue;
    }
    try {
      answers.push({ result: "ok", after: await step.run(context) });
    } catch (error) {
      const other = error instanceof Error ? error.name : "error";
      const result = isHostError(error) ? error.kind : other;
      answers.push(error instanceof NotTriedError ? NOT_RUN : { result, after: "" });
    }
  }
  return answers;
}

/** One line of the result. */
export interface CompareRow {
  readonly tried: string;
  readonly real: string;
  readonly fake: string;
  readonly verdict: "as expected" | "UNEXPECTED" | "FAKE DIFFERS" | "not tried";
}

const words = ({ result, after }: Answer): string =>
  after === "" ? result : `${result}: ${after}`;

function verdictOf(step: Step, real: Answer, fake: Answer): CompareRow["verdict"] {
  if (real.result === "not tried") return "not tried";
  // The real answer is judged first; the fake only against an answer that is right.
  if (real.result !== step.expected || real.after.includes("NOT ")) return "UNEXPECTED";
  return step.noFake !== undefined || words(real) === words(fake) ? "as expected" : "FAKE DIFFERS";
}

/** Compares the answers step by step. Both lists are in the order of `steps`. */
export function compare(
  steps: readonly Step[],
  real: readonly Answer[],
  fake: readonly Answer[],
): CompareRow[] {
  return steps.map((step, index) => {
    const [ours, theirs] = [fake[index] ?? NOT_RUN, real[index] ?? NOT_RUN];
    return {
      tried: `${step.op}: ${step.what}`,
      ...{ real: words(theirs), fake: step.noFake ?? words(ours) },
      verdict: verdictOf(step, theirs, ours),
    };
  });
}

/** The result as a Markdown table, with the writes no step tries at the end. */
export function formatTable(rows: readonly CompareRow[]): string {
  const line = (...cells: readonly string[]): string => `| ${cells.join(" | ")} |`;
  return [
    line("Tried", "Code host", "Our fake", "Result"),
    line("---", "---", "---", "---"),
    ...rows.map(({ tried, real, fake, verdict }) => line(tried, real, fake, verdict)),
    ...Object.entries(NOT_TRIED).map(([op, why]) => line(op, why, "", "not tried")),
  ].join("\n");
}
