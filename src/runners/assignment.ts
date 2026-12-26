/**
 * Role assignment: which runner does a role's next run use. One pure function
 * over configuration, the round counter and the open breakers, so the same
 * inputs always give the same answer on every host and the whole rule set can
 * be table-tested.
 *
 * Invariants:
 * - A runner whose enforcement is below the role's minimum is never chosen,
 *   not as first choice and not as failover. Weakening confinement to keep
 *   work flowing is not an option; the role halts instead, loudly.
 * - A paused runner is never chosen. When nothing can run now the answer is
 *   `paused`, which re-queues the job without spending an attempt.
 * - The excluded runner (the author of the change under review, say) is
 *   never chosen.
 * - A runner that reads configuration from the repository checkout is never
 *   chosen for a pull request whose content is not trusted, not as first
 *   choice and not as failover. Not knowing whether it is trusted counts as
 *   untrusted.
 */
import { satisfiesEnforcement } from "./types.js";
import type { BreakerStore } from "../core/types.js";
import { pauseFor, readBreakers } from "./breakers.js";
import type { ThreadSubject } from "./breakers.js";
import type { AssignmentDecision, AssignmentInput, Breaker, RoleAssignment } from "./types.js";

/**
 * The first-choice order for a round, before breakers and enforcement.
 *
 * A pinned runner is the only first choice. Otherwise rotation starts at
 * `runners[block mod n]`, where `block = floor((round - 1) / rotateEveryRounds)`,
 * and continues through the list; without rotation the list is used as written.
 * Rounds below 1 count as round 1.
 */
export function preferenceOrder(assignment: RoleAssignment, round: number): string[] {
  if (assignment.pinned !== undefined) return [assignment.pinned];
  const runners = [...new Set(assignment.runners)];
  const every = assignment.rotateEveryRounds ?? 0;
  if (runners.length === 0 || !Number.isInteger(every) || every <= 0) return runners;
  const safeRound = Number.isFinite(round) ? Math.max(1, Math.floor(round)) : 1;
  const start = Math.floor((safeRound - 1) / every) % runners.length;
  return [...runners.slice(start), ...runners.slice(0, start)];
}

function earliest(dates: readonly (Date | null)[]): Date | undefined {
  const times = dates.filter((date): date is Date => date !== null).map((date) => date.getTime());
  return times.length === 0 ? undefined : new Date(Math.min(...times));
}

function retryTime(breaker: Breaker): Date | null {
  return breaker.until ?? breaker.nextProbeAt;
}

/**
 * Decides the runner for one run.
 *
 * 1. Candidates are the first-choice order, then the failover list, without
 *    duplicates and without the excluded runner.
 * 2. Candidates the role cannot use are dropped: not offering the profile,
 *    enforcing it below `minEnforcement`, or needing trusted repository
 *    configuration on a pull request that is not trusted. None left: `halt`.
 * 3. A breaker wider than one runner (global, repository, thread) pauses all: `paused`.
 * 4. The first remaining candidate that is not paused runs. Among first
 *    choices only the leading usable one is considered; a pause moves on to
 *    the failover list, not to the next rotation member, so rotation stays
 *    what the operator configured.
 * 5. All paused: `paused`, with the earliest time any of them may resume.
 *
 * `failoverFrom` names the configured first choice whenever another runner
 * runs. The role's model override is dropped on such a swap (a model id
 * belongs to one runner; the substitute uses its own default); the effort
 * tier is kept because the ladder is shared.
 */
export function assign(input: AssignmentInput): AssignmentDecision {
  const { assignment, breakers, enforcement } = input;
  const role = assignment.role;
  const needsTrust = (runner: string): boolean =>
    input.requiresTrustedRepoConfig?.[runner] === true && input.repoConfigTrusted !== true;
  const enforced = (runner: string): boolean => {
    const offered = enforcement[runner];
    if (offered === undefined) return false;
    return (
      assignment.minEnforcement === undefined ||
      satisfiesEnforcement(offered, assignment.minEnforcement)
    );
  };
  const usable = (runner: string): boolean => enforced(runner) && !needsTrust(runner);
  const allowed = (runner: string): boolean => input.exclude?.includes(runner) !== true;

  const preferred = preferenceOrder(assignment, input.round);
  const configuredFirst = preferred[0];
  const first = preferred.filter(allowed).find(usable);
  const failover = [...new Set(assignment.failover)].filter(
    (runner) => allowed(runner) && usable(runner) && runner !== first,
  );
  const candidates = first === undefined ? failover : [first, ...failover];

  if (configuredFirst === undefined && candidates.length === 0) {
    return { kind: "halt", reason: `No runner is configured for role "${role}".` };
  }
  if (candidates.length === 0) {
    const untrusted = [...new Set([...preferred, ...assignment.failover])].filter(
      (runner) => allowed(runner) && enforced(runner) && needsTrust(runner),
    );
    if (untrusted.length > 0) {
      return {
        kind: "halt",
        reason:
          `No runner for role "${role}" may be used on this pull request: ` +
          `${untrusted.map((runner) => `"${runner}"`).join(", ")} would read configuration from the ` +
          "repository checkout, and the pull request's content is not trusted (a fork or an author " +
          "who is not on the allowlist).",
      };
    }
    const need =
      assignment.minEnforcement === undefined
        ? `offers the "${assignment.profile}" profile`
        : `enforces the "${assignment.profile}" profile at "${assignment.minEnforcement}" or stronger`;
    const authors = [...new Set([...preferred, ...assignment.failover])].filter(
      (runner) => !allowed(runner) && usable(runner),
    );
    if (authors.length > 0) {
      const names = authors.map((runner) => `"${runner}"`).join(", ");
      return {
        kind: "halt",
        reason:
          `Every agent that could take role "${role}" wrote the change under review (${names}). ` +
          'Add another agent to the role\'s "agents" or "failover" list, or set ' +
          "review.distinct_from_fixer to prefer to accept a review by the change's own author then.",
      };
    }
    return {
      kind: "halt",
      reason: `No configured runner ${need} for role "${role}".`,
    };
  }

  const blocked: Breaker[] = [];
  for (const runner of candidates) {
    if (input.busy?.includes(runner) === true) continue;
    const pause = pauseFor(breakers, runner);
    if (pause !== undefined) {
      blocked.push(pause);
      if (pause.scope !== "runner") break;
      continue;
    }
    const swapped = runner !== configuredFirst;
    const model = swapped ? undefined : assignment.model;
    const effort = assignment.effort;
    return {
      kind: "run",
      runnerId: runner,
      ...(model === undefined ? {} : { model }),
      ...(effort === undefined ? {} : { effort }),
      ...(swapped && configuredFirst !== undefined ? { failoverFrom: configuredFirst } : {}),
    };
  }

  if (blocked.length === 0) {
    return { kind: "paused", reason: `Every sign-in for role "${role}" is in use.` };
  }
  const wide = blocked.find((breaker) => breaker.scope !== "runner");
  const retryAt = earliest(wide === undefined ? blocked.map(retryTime) : [retryTime(wide)]);
  const what =
    wide === undefined
      ? `Every runner for role "${role}" is paused (${blocked
          .map((breaker) => `${breaker.scopeId}: ${breaker.reason}`)
          .join(", ")}).`
      : `Agent work is paused at ${wide.scope} scope (${wide.reason}).`;
  return {
    kind: "paused",
    reason: what,
    held: wide === undefined ? blocked : [wide],
    ...(retryAt === undefined ? {} : { retryAt }),
  };
}

/** Cheaper settings chosen by the exhaustion policy's `downgrade` action. */
export interface Downgrade {
  readonly model?: string;
  readonly effort?: string;
}

/**
 * Applies a downgrade to a decision: same runner, cheaper settings. Only a
 * `run` decision changes, and only the settings the downgrade names. A model
 * downgrade is skipped after a failover, because the model id was chosen for
 * the runner that is no longer running the role.
 */
export function applyDowngrade(
  decision: AssignmentDecision,
  downgrade: Downgrade | undefined,
): AssignmentDecision {
  if (decision.kind !== "run" || downgrade === undefined) return decision;
  const model = decision.failoverFrom === undefined ? downgrade.model : undefined;
  return {
    ...decision,
    ...(model === undefined ? {} : { model }),
    ...(downgrade.effort === undefined ? {} : { effort: downgrade.effort }),
  };
}

/**
 * Reads the breakers fresh and decides. The thin IO shell around
 * {@link assign}. Fails closed: when the breakers cannot be read nobody knows
 * what is paused, so the answer is `paused` and the job is re-queued without
 * spending an attempt, rather than run on a runner that may be exhausted.
 */
export async function assignFromStore(
  store: BreakerStore,
  subject: ThreadSubject,
  now: Date,
  input: Omit<AssignmentInput, "breakers">,
): Promise<AssignmentDecision> {
  let breakers: Breaker[];
  try {
    breakers = await readBreakers(store, subject, now);
  } catch {
    return {
      kind: "paused",
      reason: "The breaker state could not be read, so agent work is treated as paused.",
    };
  }
  return assign({ ...input, breakers });
}

/**
 * The log event for a decision, or `null` when the first choice runs as
 * configured. Event names are a stable contract: `assignment.failover` when
 * another runner stands in, `assignment.paused` and `assignment.halt` otherwise.
 */
export function assignmentLogEvent(
  role: string,
  decision: AssignmentDecision,
): { readonly event: string; readonly fields: Readonly<Record<string, string>> } | null {
  if (decision.kind === "run") {
    if (decision.failoverFrom === undefined) return null;
    return {
      event: "assignment.failover",
      fields: { role, from: decision.failoverFrom, to: decision.runnerId },
    };
  }
  const fields: Record<string, string> = { role, reason: decision.reason };
  if (decision.kind === "paused" && decision.retryAt !== undefined) {
    fields["retry_at"] = decision.retryAt.toISOString();
  }
  return { event: decision.kind === "paused" ? "assignment.paused" : "assignment.halt", fields };
}
