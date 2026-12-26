/**
 * Tells a failure of the network or of the CI system from a failure of the
 * code, by rule and without a model.
 */
import { findFailingLine } from "./failingLine.js";
import { failedSteps } from "./logSteps.js";

/** What the runner itself reports when it could not go on. It marks its own errors with `##[error]`. */
const RUNNER_LOST: readonly RegExp[] = [
  /^##\[error\]The runner has received a shutdown signal\b/mu,
  /^##\[error\].{0,120}\blost communication with the server\b/mu,
  /^##\[error\]No space left on device\b/mu,
];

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
 * cleaned log of its job, not trimmed, or null when it could not be read.
 *
 * Invariants:
 * - Positive evidence only: the runner says that it was lost, or every step
 *   that failed only prepared the job and shows a network error. Everything
 *   else is taken for real, also when in doubt.
 * - A network error in any other step proves nothing: the code under test can
 *   print one, and its test runner may be one that no rule here can read.
 * - Running out of time is no evidence at all: a test that hangs does that.
 * - A failed test or a suite that did not load outweighs all evidence.
 *
 * The answer may only lead to running the same commit again. It never makes a
 * failure count as passed.
 */
export function failedOutsideCode(log: string | null): boolean {
  if (log === null) return false;
  const said = findFailingLine(log);
  if (said?.test !== undefined || said?.loadFailed === true || failedToLoad(log)) return false;
  if (RUNNER_LOST.some((pattern) => pattern.test(log))) return true;
  const steps = failedSteps(log);
  return (
    steps.length > 0 &&
    steps.every(({ setup, text }) => setup && NETWORK.some((pattern) => pattern.test(text)))
  );
}
