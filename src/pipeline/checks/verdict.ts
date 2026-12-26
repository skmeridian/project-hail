import { byNameOrder, normaliseChecks, worstOf } from "./normalise.js";
import { acceptsProducer, requirementKey } from "./required.js";
import type { RequiredSet } from "./required.js";
import type { ChecksConfig, ChecksVerdict, NormalisedCheck, RawCheck, Read } from "./types.js";

type Bucket = "passed" | "failing" | "waiting" | "absent";

function bucketOf(
  check: NormalisedCheck,
  config: Pick<ChecksConfig, "skippedPasses" | "neutralPasses">,
): Bucket {
  switch (check.state) {
    case "success":
      return "passed";
    case "skipped":
      return config.skippedPasses ? "passed" : "failing";
    case "neutral":
      return config.neutralPasses ? "passed" : "failing";
    case "pending":
    case "running":
      return "waiting";
    case "failure":
    case "cancelled":
    case "timed-out":
      return "failing";
    case "stale":
    case "missing":
      return "absent";
  }
}

function unreadableVerdict(head: string, reason: string, transient = false): ChecksVerdict {
  return {
    verdict: "unreadable",
    head,
    reason,
    ...(transient ? { transient: true } : {}),
    checks: [],
    failing: [],
    waiting: [],
    absent: [],
  };
}

/** A failed read that should pass by itself: a rate limit or a transient error. */
function passes(read: { readonly why: "unreadable" | "rate-limited" | "transient" }): boolean {
  return read.why !== "unreadable";
}

/**
 * The checks verdict for a head commit.
 *
 * Invariants:
 * - `green` needs every required check to have passed for exactly this head.
 * - An unreadable input, or no head, is `unreadable`; the caller fails closed.
 * - A required check that never reported, or reported for another commit, is
 *   not success: the verdict is `missing` (or `pending` while others still run).
 * - A requirement bound to a producer id is satisfied only by a result from
 *   that producer. A configured requirement with no producer id is never
 *   satisfied (the verdict is `missing` with reason `required-unbound`); one
 *   the code host states without a producer takes any producer, as the host
 *   does. A result with no producer id satisfies nothing.
 * - A result whose workflow file the commit holds in another version counts for
 *   nothing, whatever it says and whether it still runs: only another commit or
 *   another file on the default branch can change that. A requirement it would
 *   answer is `missing` with reason `checks-other-workflow`, also when another
 *   producer passed or still runs under the same name: a job of that name
 *   somewhere else must not stand in for the one that is withheld. Only a
 *   failure under the name is reported instead.
 * - A result that names no commit is not for this head.
 * - An unreadable input that should pass by itself (a rate limit, a transient
 *   error) is marked `transient`: still unreadable, but a retry, not a stop.
 * - No required checks at all is green only when `allowNoChecks` is true.
 * - Precedence is unreadable, red, pending, missing, green: a known failure is
 *   reported at once, and "nothing reported yet" waits while anything runs.
 */
export function checksVerdict(
  runs: Read<readonly RawCheck[]>,
  required: Read<RequiredSet>,
  headSha: string,
  config: Pick<ChecksConfig, "allowNoChecks" | "skippedPasses" | "neutralPasses">,
): ChecksVerdict {
  if (headSha === "") return unreadableVerdict(headSha, "head-unknown");
  if (!runs.ok) return unreadableVerdict(headSha, "checks-unreadable", passes(runs));
  if (!required.ok) return unreadableVerdict(headSha, "required-unreadable", passes(required));

  const reported = normaliseChecks(runs.value, headSha);
  const seen = new Set<string>();
  const checks: NormalisedCheck[] = [];
  for (const spec of required.value.entries) {
    const key = requirementKey(spec);
    if (seen.has(key)) continue;
    seen.add(key);
    const { sourceId } = spec;
    if (sourceId === undefined && spec.byHost !== true) {
      // Nobody in particular is named, so nobody's result is accepted.
      checks.push({ name: spec.name, state: "missing", detail: "unbound" });
      continue;
    }
    const candidates = reported.filter(
      (c) => c.name === spec.name && acceptsProducer(spec, c.sourceId),
    );
    const withheld = reported.find(
      (c) =>
        c.name === spec.name &&
        c.state !== "stale" &&
        acceptsProducer(spec, c.otherWorkflow?.withheldSourceId),
    )?.otherWorkflow;
    const absent = {
      ...{ name: spec.name, state: "missing" as const },
      ...(sourceId === undefined ? {} : { sourceId }),
      ...(withheld === undefined
        ? {}
        : { detail: "other-workflow" as const, otherWorkflow: withheld }),
    };
    const worst = worstOf(candidates) ?? absent;
    const found = withheld !== undefined && bucketOf(worst, config) !== "failing" ? absent : worst;
    // The host and the configuration may name one check: list its result once.
    if (!checks.includes(found)) checks.push(found);
  }
  checks.sort(byNameOrder);

  const failing = checks.filter((c) => bucketOf(c, config) === "failing");
  const waiting = checks.filter((c) => bucketOf(c, config) === "waiting");
  const absent = checks.filter((c) => bucketOf(c, config) === "absent");
  const result = { head: headSha, checks, failing, waiting, absent };

  if (checks.length === 0) {
    return config.allowNoChecks
      ? { ...result, verdict: "green", reason: "no-checks-allowed" }
      : { ...result, verdict: "missing", reason: "no-checks-configured" };
  }
  if (failing.length > 0) return { ...result, verdict: "red", reason: "checks-failed" };
  // An unbound requirement will not resolve by waiting: say so before "pending".
  if (absent.some((c) => c.detail === "unbound")) {
    return { ...result, verdict: "missing", reason: "required-unbound" };
  }
  // Nor does this one, and waiting for the others first would only say it later.
  if (absent.some((c) => c.detail === "other-workflow")) {
    return { ...result, verdict: "missing", reason: "checks-other-workflow" };
  }
  if (waiting.length > 0) return { ...result, verdict: "pending", reason: "checks-pending" };
  if (absent.length > 0) return { ...result, verdict: "missing", reason: "checks-missing" };
  return { ...result, verdict: "green", reason: "checks-green" };
}
