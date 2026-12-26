/**
 * Tells a failure of the network or of the CI system from a failure of the
 * code, by rule and without a model.
 */
import type { BrokenOffJob } from "../../forge/types.js";
import { findFailingLine } from "./failingLine.js";
import { failedSteps } from "./logSteps.js";

/** What the runner writes into the log when it is shut down. Never enough alone: a test can print it. */
const RUNNER_STOPPED = /^##\[error\]The runner has received a shutdown signal\b/mu;

/** What a download prints when the network or the server at the other end failed. */
const NETWORK: readonly RegExp[] = [
  /\b(?:ECONNRESET|ETIMEDOUT|EAI_AGAIN)\b/u,
  /\bconnection (?:reset by peer|timed out)\b/iu,
  /\b(?:could not resolve host|temporary failure in name resolution|network is unreachable)\b/iu,
  /\bTLS handshake timeout\b/iu,
  /\b(?:502 Bad Gateway|503 Service (?:Temporarily )?Unavailable|504 Gateway Time-?out)\b/iu,
];

/** A suite that could not be loaded ran no test: an import or a syntax error, which is the code. */
const NOT_LOADED: readonly RegExp[] = [
  /\btest suite failed to run\b/iu,
  /^ERROR collecting\b/mu,
  /\bCannot find (?:module|package)\b/u,
  /\b(?:ModuleNotFoundError|ImportError|SyntaxError)\b/u,
  /\b(?:no tests ran|0 tests ran|no test files found)\b/iu,
];

/** True when `text` says that tests could not be loaded, so that none of them ran. */
export function failedToLoad(text: string): boolean {
  return NOT_LOADED.some((pattern) => pattern.test(text));
}

/**
 * Whether a failed check failed for a reason outside the code. `log` is the
 * cleaned log of its job, not trimmed, or null when it could not be read;
 * `brokenOff` is how the CI system says its job was broken off, or null.
 *
 * Invariants:
 * - Positive evidence only. Everything else is taken for real, also when in
 *   doubt. There are three kinds: the runner went away and left a step
 *   unfinished; a step was cancelled and the runner wrote that it was shut
 *   down; every step that failed only prepared the job and shows a network
 *   error.
 * - That a runner was lost is never read from the log alone, because the code
 *   under test can print the same words.
 * - A network error in any other step proves nothing: the code under test can
 *   print one, and its test runner may be one that no rule here can read.
 * - Running out of time is no evidence at all: a test that hangs does that.
 * - A failed test or a suite that did not load outweighs all evidence.
 *
 * The answer may only lead to running the same commit again. It never makes a
 * failure count as passed.
 */
export function failedOutsideCode(
  log: string | null,
  brokenOff: BrokenOffJob["step"] | null,
): boolean {
  // A runner that went away often leaves no log at all.
  if (log === null) return brokenOff === "unfinished";
  const said = findFailingLine(log);
  if (said?.test !== undefined || said?.loadFailed === true || failedToLoad(log)) return false;
  if (brokenOff === "unfinished") return true;
  if (brokenOff === "cancelled") return RUNNER_STOPPED.test(log);
  const steps = failedSteps(log);
  return (
    steps.length > 0 &&
    steps.every(({ setup, text }) => setup && NETWORK.some((pattern) => pattern.test(text)))
  );
}
