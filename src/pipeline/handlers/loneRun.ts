import type { CheckoutRequest } from "./ports.js";

/** A test that failed for a merge queue, as far as its check names it. Untrusted text. */
export interface FailedTest {
  readonly file: string;
  /** Absent: the file did not load, so no test in it has a result. */
  readonly name?: string;
}

/** Why a run says nothing about whose failure it is. */
export type LoneRunGap =
  /** The head cannot be merged with the current base. */
  | "conflict"
  /** No command in `checks.claim_tests` covers the file. */
  | "no-command"
  /** The file, or the test in it, is not there. */
  | "not-found"
  /** The pull request changes what decides how tests run. */
  | "harness-changed"
  /** It failed once and passed once with the same files. */
  | "unreliable"
  /** The run did not get to a result. */
  | "not-finished";

/** What one test did at the head merged with the base (run again when it fails), and on the base alone. */
export type LoneRun =
  /** It fails with the pull request, twice, and not without it. */
  | { readonly kind: "failed" }
  /** It passed. An unreliable test passes now and then as well, so this clears nobody. */
  | { readonly kind: "passed" }
  /** It fails without the pull request too. */
  | { readonly kind: "fails-on-base" }
  | { readonly kind: "unknown"; readonly gap: LoneRunGap };

/** The runs of all tests together. */
export interface LoneRuns {
  /** The tip of the base branch the head was merged with. */
  readonly baseSha: string;
  readonly result: LoneRun;
  /** The test that decided `result`. Absent for `passed` and for a conflict. */
  readonly test?: FailedTest;
}

/** What to run: the pull request at one commit, for one job. */
export interface LoneRunRequest extends Omit<CheckoutRequest, "profile"> {
  /** At least one. */
  readonly tests: readonly FailedTest[];
}

/**
 * Runs failed tests of a merge queue with this pull request alone.
 *
 * Invariants an implementation keeps:
 * - The head is merged with the current base in a checkout of the host's own.
 *   That commit is never pushed and never stored, and is gone with the
 *   checkout. No agent runs in it.
 * - Tests run as those of a fix claim do: without credentials, under a time
 *   limit, and only through a command the operator configured.
 * - What could not be found out is `unknown`, never `passed`.
 * - Each test may take three runs with their setup: two with the pull request
 *   and one on the base. The caller counts that where a job's time is bounded.
 * - The caller has read consent, holds and the operator's stop, and reads
 *   them again before it uses the answer.
 */
export interface LoneRunPort {
  run(request: LoneRunRequest): Promise<LoneRuns>;
}

/** The order in which one test decides for all of them. */
const WEIGHT: Readonly<Record<LoneRun["kind"], number>> = {
  ...{ failed: 0, unknown: 1, "fails-on-base": 2, passed: 3 },
};

/**
 * What the runs say together. Pure.
 *
 * Invariants: one test that fails because of the pull request is enough. Short
 * of that, one that could not be judged leaves the whole answer open, so
 * `passed` means that every test ran and passed.
 */
export function judgeLoneRuns(
  runs: readonly { readonly test: FailedTest; readonly run: LoneRun }[],
): Pick<LoneRuns, "result" | "test"> {
  const [first] = [...runs].sort((a, b) => WEIGHT[a.run.kind] - WEIGHT[b.run.kind]);
  if (first === undefined) return { result: { kind: "unknown", gap: "not-found" } };
  const { run, test } = first;
  return run.kind === "passed" ? { result: run } : { result: run, test };
}
