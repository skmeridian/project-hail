/**
 * Tells a failure of the network or of the CI system from a failure of the
 * code, by rule and without a model.
 */
import { findFailingLine } from "./failingLine.js";

/** What a runner, a proxy or a package registry prints when the job did not get to judge the code. */
const OUTSIDE_THE_CODE: readonly RegExp[] = [
  /\b(?:ECONNRESET|ETIMEDOUT|EAI_AGAIN)\b/u,
  /\bconnection (?:reset by peer|timed out)\b/iu,
  /\b(?:could not resolve host|temporary failure in name resolution|network is unreachable)\b/iu,
  /\bTLS handshake timeout\b/iu,
  /\b(?:502 Bad Gateway|503 Service (?:Temporarily )?Unavailable|504 Gateway Time-?out)\b/iu,
  /\brunner has received a shutdown signal\b/iu,
  /\brunner\b.{0,80}\blost communication with the server\b/iu,
  /\bno space left on device\b/iu,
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
 * Whether a failed check failed for a reason outside the code. `output` is
 * its cleaned log, or null when it could not be read.
 *
 * Invariants:
 * - Positive evidence only: the check ran out of time, or its output says so
 *   in words this rule knows. Everything else is taken for real.
 * - A failed test or a suite that did not load outweighs that evidence: a
 *   test may well print a connection error of its own.
 * - Without an output there is nothing to outweigh it with, so only a check
 *   that ran out of time counts then.
 *
 * The answer may only lead to running the same commit again. It never makes a
 * failure count as passed.
 */
export function failedOutsideCode(
  check: { readonly timedOut: boolean },
  output: string | null,
): boolean {
  if (output === null) return check.timedOut;
  if (findFailingLine(output)?.test !== undefined || failedToLoad(output)) return false;
  return check.timedOut || OUTSIDE_THE_CODE.some((pattern) => pattern.test(output));
}
