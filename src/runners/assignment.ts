/**
 * Role assignment: which runner does a role's next run use. One pure function
 * over configuration, the earlier turns and the open breakers, so the same
 * inputs always give the same answer on every host and the whole rule set can
 * be table-tested.
 *
 * Invariants:
 * - A runner whose enforcement is below the role's minimum is never chosen,
 *   not as first choice and not as failover. Weakening confinement to keep
 *   work flowing is not an option; the role halts instead, loudly.
 * - A paused runner is never chosen. When nothing can run now the answer is
 *   `paused`, which re-queues the job without spending an attempt.
 * - A runner under a `require` bar (the author of the change under review,
 *   say) is never chosen. One under a `prefer` bar is chosen only when
 *   nobody else can run now.
 * - Independence wins over rotation, and a barred runner keeps its turn: it
 *   goes as soon as it is allowed. With three or more runners in each of two
 *   roles that rotate, nobody waits for ever, whatever the paces.
 * - A runner that reads configuration from the repository checkout is never
 *   chosen for a pull request whose content is not trusted, not as first
 *   choice and not as failover. Not knowing whether it is trusted counts as
 *   untrusted.
 */
import { satisfiesEnforcement } from "./types.js";
import type { BreakerStore } from "../core/types.js";
import { pauseFor, readBreakers } from "./breakers.js";
import type { ThreadSubject } from "./breakers.js";
import type { AssignmentDecision, AssignmentInput, Bar, Breaker, RoleAssignment } from "./types.js";

/**
 * The first-choice order for the next round, before breakers and enforcement.
 *
 * A pinned runner is the only first choice, and without rotation the list is
 * used as written. Otherwise the runner whose last turn is longest ago goes
 * first, and stays for `rotateEveryRounds` turns in a row. With nobody ever
 * barred this is plain round-robin. A runner that has waited longer than that
 * would have made it wait is overdue and goes next, even when another one's
 * turns in a row are not over.
 */
export function preferenceOrder(assignment: RoleAssignment, turns: readonly string[]): string[] {
  if (assignment.pinned !== undefined) return [assignment.pinned];
  const runners = [...new Set(assignment.runners)];
  const every = assignment.rotateEveryRounds ?? 0;
  if (runners.length === 0 || !Number.isInteger(every) || every <= 0) return runners;
  const past = turns.filter((runner) => runners.includes(runner));
  const waited = (runner: string): number => past.length - 1 - past.lastIndexOf(runner);
  // The sort is stable: runners that never had a turn keep the order of the list.
  const order = [...runners].sort((a, b) => waited(b) - waited(a));
  const [longest] = order;
  const current = past.at(-1);
  if (longest === undefined || current === undefined) return order;
  const inARow = past.length - 1 - past.findLastIndex((runner) => runner !== current);
  const overdue = waited(longest) > (runners.length - 1) * every;
  if (inARow >= every || overdue) return order;
  return [current, ...order.filter((runner) => runner !== current)];
}

function earliest(dates: readonly (Date | null)[]): Date | undefined {
  const times = dates.filter((date): date is Date => date !== null).map((date) => date.getTime());
  return times.length === 0 ? undefined : new Date(Math.min(...times));
}

function retryTime(breaker: Breaker): Date | null {
  return breaker.until ?? breaker.nextProbeAt;
}

/**
 * Decides the runner for one run, giving up `prefer` bars only when nobody
 * can run now: the last bar first, and never a `require` bar. While a runner
 * is only busy no bar is given up.
 */
export function assign(input: AssignmentInput): AssignmentDecision {
  let bars = input.bars ?? [];
  let decision = decide(input, bars);
  // The place of a busy runner becomes free by itself, so nobody stands in for it against a bar.
  if ((input.busy ?? []).length > 0) return decision;
  for (const bar of [...bars].reverse()) {
    if (decision.kind === "run") break;
    if (bar.strength !== "prefer") continue;
    bars = bars.filter((other) => other !== bar);
    decision = decide(input, bars);
    if (decision.kind === "run") return { ...decision, waived: bar.setting };
  }
  return decision;
}

/**
 * Decides with every given bar in force.
 *
 * 1. Candidates are the first-choice order, then the failover list, without
 *    duplicates and without the barred runners.
 * 2. Candidates the role cannot use are dropped: not offering the profile,
 *    enforcing it below `minEnforcement`, or needing trusted repository
 *    configuration on a pull request that is not trusted. None left: `halt`.
 * 3. A breaker wider than one runner (global, repository, thread) pauses all: `paused`.
 * 4. The first remaining candidate that is not paused runs. Among first
 *    choices only the leading usable one is considered; a pause moves on to
 *    the failover list, not to the next rotation member, so rotation stays
 *    what the operator configured. When the first choice itself is barred the
 *    turn needs a stand-in anyway: then every other member is considered, in
 *    rotation order, before the failover list.
 * 5. All paused: `paused`, with the earliest time any of them may resume.
 *
 * `failoverFrom` names the configured first choice whenever another runner
 * runs. The role's model override is dropped for a runner from the failover
 * list (a model id belongs to one runner; the substitute uses its own
 * default); a member of `agents` keeps it, as on its own turn. The effort
 * tier is kept because the ladder is shared.
 */
function decide(input: AssignmentInput, bars: readonly Bar[]): AssignmentDecision {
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
  const allowed = (runner: string): boolean => !bars.some((bar) => bar.agents.includes(runner));

  // A member that can never take the role here has no turn to wait for, so the others keep their pace.
  const rotating = (assignment.rotateEveryRounds ?? 0) > 0 && assignment.runners.some(usable);
  const runners = rotating ? assignment.runners.filter(usable) : assignment.runners;
  const preferred = preferenceOrder({ ...assignment, runners }, input.turns);
  const configuredFirst = preferred[0];
  const able = preferred.filter((runner) => allowed(runner) && usable(runner));
  const displaced = configuredFirst !== undefined && !allowed(configuredFirst);
  const chosen = displaced ? able : able.slice(0, 1);
  const failover = assignment.failover.filter((runner) => allowed(runner) && usable(runner));
  const candidates = [...new Set([...chosen, ...failover])];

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
    const barred = [...new Set([...preferred, ...assignment.failover])].filter(usable);
    const hit = bars.filter((bar) => bar.agents.some((runner) => barred.includes(runner)));
    if (hit.length > 0) {
      const who = hit.map((bar) => {
        const names = bar.agents.filter((runner) => barred.includes(runner));
        return `${bar.did} (${names.map((runner) => `"${runner}"`).join(", ")})`;
      });
      return {
        kind: "halt",
        barred: true,
        reason:
          `Every agent that could take role "${role}" ${who.join(" or ")}. ` +
          'Add another agent to the role\'s "agents" or "failover" list, or set ' +
          `${hit.map((bar) => bar.setting).join(" or ")} to prefer to accept the same agent then.`,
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
    const source = chosen.includes(runner) ? "agents" : "failover";
    const model = source === "failover" ? undefined : assignment.model;
    const effort = assignment.effort;
    return {
      kind: "run",
      runnerId: runner,
      ...(source === "failover" ? { source } : {}),
      turnOf: chosen.includes(runner) ? runner : (chosen[0] ?? runner),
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
 * downgrade is skipped for a backup, because the model id was chosen for the
 * role's own agents. One of those that takes another's turn does get it.
 */
export function applyDowngrade(
  decision: AssignmentDecision,
  downgrade: Downgrade | undefined,
): AssignmentDecision {
  if (decision.kind !== "run" || downgrade === undefined) return decision;
  const model = decision.source === "failover" ? undefined : downgrade.model;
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
