import type { CheckConclusion, CheckRun, CheckStatus } from "../types.js";
import type { WirePolicyEvaluation, WireStatus } from "./wire.js";

/**
 * Pure translation of Azure DevOps statuses and policy evaluations to
 * `CheckRun`. The rule every mapping follows: only a state the service
 * documents as success becomes `success`; anything unrecognised becomes
 * `unknown`, which the gate never counts as green.
 */

function completed(conclusion: CheckConclusion): {
  status: CheckStatus;
  conclusion: CheckConclusion;
} {
  return { status: "completed", conclusion };
}

function statusProgress(state: string): { status: CheckStatus; conclusion?: CheckConclusion } {
  switch (state) {
    case "succeeded":
      return completed("success");
    case "failed":
    case "error":
      return completed("failure");
    case "notApplicable":
      return completed("skipped");
    case "pending":
      return { status: "in_progress" };
    case "notSet":
      return { status: "queued" };
    default:
      return completed("unknown");
  }
}

/** The check name of a status: `genre/name`, or the bare name when the genre is empty. */
export function statusName(status: WireStatus): string {
  const genre = status.context.genre ?? "";
  return genre === "" ? status.context.name : `${genre}/${status.context.name}`;
}

/**
 * The producer of a status: the identity that created it, as `user:<id>`.
 * Undefined when the status names none; such a status never satisfies a
 * requirement that is bound to a producer.
 */
export function statusProducer(status: WireStatus): string | undefined {
  const id = (status.createdBy?.id ?? "").trim().toLowerCase();
  return id === "" ? undefined : `user:${id}`;
}

/**
 * One commit status or pull request status as a check. `headSha` is the
 * commit the caller established the status is for (the commit a commit
 * status was posted on, or the source commit of the iteration a pull request
 * status names); it is left out when there is none, and the check is then
 * never current.
 */
export function statusCheckOf(status: WireStatus, source: string, headSha?: string): CheckRun {
  const progress = statusProgress(status.state);
  const at = status.updatedDate ?? status.creationDate;
  const sourceId = statusProducer(status);
  return {
    name: statusName(status),
    ...progress,
    source,
    ...(status.targetUrl == null ? {} : { url: status.targetUrl }),
    ...(progress.status === "completed" && at != null ? { completedAt: at } : {}),
    ...(headSha === undefined ? {} : { headSha }),
    ...(status.creationDate == null ? {} : { createdAt: status.creationDate }),
    ...(sourceId === undefined ? {} : { sourceId }),
  };
}

function stamp(status: WireStatus): number {
  const parsed = Date.parse(status.updatedDate ?? status.creationDate ?? "");
  return Number.isNaN(parsed) ? 0 : parsed;
}

/**
 * The newest status per producer and name. A status list holds every
 * posting, so an old success must not outlive a newer failure with the same
 * name; on equal times the later entry in the list wins. Statuses from
 * different producers are kept apart, so a status posted under a known name
 * by another account cannot replace the real one.
 */
export function latestStatuses(statuses: readonly WireStatus[]): WireStatus[] {
  const latest = new Map<string, WireStatus>();
  for (const status of statuses) {
    const key = JSON.stringify([statusProducer(status) ?? null, statusName(status)]);
    const known = latest.get(key);
    if (known === undefined || stamp(status) >= stamp(known)) latest.set(key, status);
  }
  return [...latest.values()];
}

function policyProgress(status: string): { status: CheckStatus; conclusion?: CheckConclusion } {
  switch (status) {
    case "approved":
      return completed("success");
    case "rejected":
      return completed("failure");
    case "notApplicable":
      return completed("skipped");
    case "running":
      return { status: "in_progress" };
    case "queued":
      return { status: "queued" };
    default:
      // `broken` and anything undocumented: the policy did not pass.
      return completed("unknown");
  }
}

function policyName(evaluation: WirePolicyEvaluation): string {
  const type = evaluation.configuration.type?.displayName ?? "";
  const settings = evaluation.configuration.settings;
  const own =
    typeof settings === "object" && settings !== null && "displayName" in settings
      ? settings.displayName
      : undefined;
  const base = `policy/${type === "" ? "unnamed" : type}`;
  return typeof own === "string" && own !== "" ? `${base}/${own}` : base;
}

/**
 * Branch policy evaluations of one pull request as checks. Disabled policies
 * are left out. A blocking policy has source `policy`, an optional one
 * `policy-optional`, so configuration can ignore the optional ones. Two
 * evaluations that would share a name get their configuration id appended,
 * because collapsing them could hide a failing policy behind a passing one.
 *
 * `sourceId` is the policy configuration (`policy:<id>`), which only a
 * project administrator can create. No `headSha` is set: an evaluation
 * record names the pull request, not a commit, and a build policy can be
 * configured to stay satisfied after a push. Hail therefore never counts a
 * policy evaluation as a current result for a head; the service enforces its
 * own policies when the pull request is completed.
 */
export function policyChecksOf(evaluations: readonly WirePolicyEvaluation[]): CheckRun[] {
  const enabled = evaluations.filter((e) => e.configuration.isEnabled !== false);
  const counts = new Map<string, number>();
  for (const e of enabled) counts.set(policyName(e), (counts.get(policyName(e)) ?? 0) + 1);
  return enabled.map((e, index) => {
    const base = policyName(e);
    const unique = (counts.get(base) ?? 0) > 1;
    const progress = policyProgress(e.status);
    return {
      name: unique ? `${base}#${String(e.configuration.id ?? index)}` : base,
      ...progress,
      source: e.configuration.isBlocking === false ? "policy-optional" : "policy",
      ...(e.configuration.id == null ? {} : { sourceId: `policy:${String(e.configuration.id)}` }),
      ...(progress.status === "completed" && e.completedDate != null
        ? { completedAt: e.completedDate }
        : {}),
    };
  });
}
