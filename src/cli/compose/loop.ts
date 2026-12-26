import { reviewStagesOf } from "../../config/reviewStages.js";
import type { HailConfig, RepoConfig } from "../../config/types.js";
import type { BudgetWindow, PauseUntil } from "../../core/types.js";
import type { ConsentPolicy, ForgeCapabilities } from "../../forge/types.js";
import type { BudgetRule } from "../../pipeline/budget.js";
import type { ChecksConfig } from "../../pipeline/checks/types.js";
import { defaultConsentPolicy } from "../../pipeline/consent/policy.js";
import type { ExhaustionConfig, ExhaustionStep, PolicyKey } from "../../pipeline/exhaustion.js";
import type { SyncSettings } from "../../pipeline/handlers/syncPorts.js";
import { matchesAnyPath } from "../../pipeline/limits/pathGlob.js";
import type { MergeConfig, MergeWindow } from "../../pipeline/merge/types.js";
import type { MergeOrder } from "../../pipeline/ordering/turn.js";
import { parseDuration } from "../../util/duration.js";
import { fillHead } from "../../util/headPlaceholder.js";

/**
 * The consent policy of a repository. `auto` is settled here against what the
 * forge can do, with the configured label and words; every other mode is passed
 * on as written. The words are part of the policy only where they give
 * consent; elsewhere they are tags like any other. Consent itself is still
 * read fresh before every side effect.
 */
export function toConsentPolicy(repo: RepoConfig, capabilities: ForgeCapabilities): ConsentPolicy {
  const { consent } = repo;
  switch (consent.mode) {
    case "auto":
      return defaultConsentPolicy(capabilities, consent);
    case "label":
      return { mode: "label", label: consent.label };
    case "reviewer":
      return { mode: "reviewer" };
    case "command":
      return { mode: "command", on: consent.on, off: consent.off };
    case "branch":
      return { mode: "branch", pattern: consent.pattern };
  }
}

/**
 * Maps `checks` onto the checks model. Decisions the configuration does not
 * offer are fixed at their strict value: only the required set decides, a
 * neutral check does not pass, a real failure goes to the fixer when the
 * repository has one and blocks otherwise, and a check is stuck after the
 * whole wait has passed.
 */
export function toChecksConfig(repo: RepoConfig): ChecksConfig {
  const { checks } = repo;
  const deadlineMs = parseDuration(checks.wait_timeout);
  return {
    required: checks.required.map((entry) =>
      typeof entry === "string" ? { name: entry } : { name: entry.name, sourceId: entry.source },
    ),
    ignore: checks.ignore,
    scope: "required",
    allowNoChecks: checks.allow_no_checks,
    skippedPasses: checks.skipped_passes,
    neutralPasses: false,
    deadlineMs,
    stuckAfterMs: deadlineMs,
    onFailure: repo.fix.enabled ? "fix" : "block",
    maxInfrastructureReruns: checks.rerun.infrastructure,
    flaky: checks.rerun.flaky,
    infrastructureMarkers: [],
  };
}

const DAY_INDEX: Readonly<Record<string, number>> = {
  sun: 0,
  mon: 1,
  tue: 2,
  wed: 3,
  thu: 4,
  fri: 5,
  sat: 6,
};

/**
 * Minutes east of UTC of an IANA time zone at one instant. The merge module
 * takes a fixed offset, so the offset is computed for the moment of the
 * decision; a caller that keeps the result across a clock change would use
 * the wrong one.
 *
 * @throws {RangeError} for an unknown zone (the loader has already refused those).
 */
export function utcOffsetMinutes(timeZone: string, at: Date): number {
  const part = new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "longOffset" })
    .formatToParts(at)
    .find((entry) => entry.type === "timeZoneName");
  const match = /^GMT(?:([+-])(\d{2}):(\d{2}))?$/u.exec(part?.value ?? "");
  if (match === null) throw new RangeError("the time zone's offset could not be determined");
  const minutes = Number(match[2] ?? 0) * 60 + Number(match[3] ?? 0);
  return match[1] === "-" ? -minutes : minutes;
}

/**
 * The wait on a reviewer that has no `silence` configured. Such a reviewer is
 * never declared silent, but a parked pull request still needs an end, so a
 * person is told after a day.
 */
export const UNBOUNDED_REVIEWER_WAIT_MS = 86_400_000;

/** Rewrites a configured commit template into the merge module's placeholders. */
function template(text: string | undefined, fallback: string, repo: RepoConfig): string {
  if (text === undefined) return fallback;
  if (text.includes("{author}")) {
    // The merge module builds commit messages from trusted fields only, and an author login is not one.
    throw new Error(
      `merge templates of ${repo.slug}: {author} is not available to the merge module`,
    );
  }
  return fillHead(text, "{head}").replaceAll("{repo}", repo.slug);
}

/**
 * How long a repository's external reviewers are waited for at one commit:
 * the longest reviewer's silence times its summons, and a day for a reviewer
 * that is never silent. The external stage and the merge gate use this one
 * value.
 */
export function externalWaitMs(config: HailConfig, repo: RepoConfig): number {
  const waits = repo.external_review.reviewers.map((id) => {
    const reviewer = config.reviewers[id];
    return reviewer?.silence === undefined
      ? UNBOUNDED_REVIEWER_WAIT_MS
      : parseDuration(reviewer.silence) * reviewer.max_summons_per_head;
  });
  return waits.length === 0 ? UNBOUNDED_REVIEWER_WAIT_MS : Math.max(...waits);
}

/**
 * Maps `sync` onto what the branch update decides from. A fast-forward merge
 * needs an up-to-date branch whatever `sync` says, as it does at the gate.
 */
export function toSyncSettings({ merge, sync }: Pick<RepoConfig, "merge" | "sync">): SyncSettings {
  return {
    policy: sync.policy,
    requireUpToDate: sync.require_up_to_date || merge.strategy === "fast-forward",
    maxAttempts: sync.max_attempts,
    backoffMs: parseDuration(sync.backoff),
  };
}

/**
 * Maps `merge` and `sync` onto the merge module's policy, for a decision
 * taken at `now` (the windows' time zone becomes a fixed offset at that
 * instant). Waits the configuration has no key for reuse the nearest one:
 * unknown mergeability is waited on for the gate's whole retry budget, a
 * queue entry is stuck after the checks' wait, and the external reviewers
 * are waited on for the longest reviewer's silence times its summons.
 *
 * Whether an external review is required comes from `reviewStagesOf`, the
 * one source for stage requirements, and never from the length of the
 * reviewer list: a chain whose stage is `advisory` or `off` is not required.
 *
 * @throws {Error} when a commit template uses a placeholder the merge module does not have.
 */
export function toMergeConfig(config: HailConfig, repo: RepoConfig, now: Date): MergeConfig {
  const { merge, sync, gate, checks } = repo;
  const offset = utcOffsetMinutes(merge.timezone, now);
  const windows: MergeWindow[] = merge.windows.map((window) => ({
    days: window.days.map((day) => DAY_INDEX[day] ?? 0),
    start: window.from,
    end: window.to,
    utcOffsetMinutes: offset,
  }));
  return {
    mode: merge.mode,
    strategy: merge.strategy,
    deleteBranch: merge.delete_branch,
    protectedBranches: merge.protected_branches,
    baseBranches: merge.base_branches,
    titleTemplate: template(merge.title_template, "{title} (#{number})", repo),
    bodyTemplate: template(merge.body_template, "", repo),
    trailers: [],
    sync: { policy: sync.policy, requireUpToDate: sync.require_up_to_date },
    windows,
    freezes: merge.freeze.map((freeze) => ({
      from: new Date(freeze.from),
      to: new Date(freeze.to),
      label: freeze.reason,
    })),
    mergeabilityWaitMs: parseDuration(gate.retry_delay) * gate.max_attempts,
    queueStuckAfterMs: parseDuration(checks.wait_timeout),
    checksWaitMs: parseDuration(checks.wait_timeout),
    externalWaitMs: externalWaitMs(config, repo),
    externalReviewRequired: reviewStagesOf(repo).external === "required",
    allowUnreviewed: merge.allow_unreviewed,
    retryTag: repo.commands.retry,
  };
}

/**
 * Maps `budgets.limits` onto budget rules. Each rule gets a stable id from
 * its position (`limit-1`, ...), a `wall_clock` limit becomes seconds, and a
 * limit without its own soft ratio takes the general one.
 */
export function toBudgetRules(config: HailConfig): BudgetRule[] {
  return config.budgets.limits.map((entry, index) => {
    const window: BudgetWindow =
      entry.window === "rolling"
        ? { kind: "rolling", hours: entry.hours ?? 24 }
        : { kind: entry.window };
    const limit =
      typeof entry.limit === "string" ? Math.ceil(parseDuration(entry.limit) / 1000) : entry.limit;
    return {
      id: `limit-${String(index + 1)}`,
      scope: entry.scope,
      ...(entry.id === undefined ? {} : { scopeId: entry.id }),
      window,
      unit: entry.unit,
      limit,
      softRatio: entry.soft_ratio ?? config.budgets.soft_ratio,
    };
  });
}

type Action = HailConfig["exhaustion"]["provider"][number];

function step(action: Action): ExhaustionStep {
  if (action === "failover") return { do: "failover" };
  if (action === "stop") return { do: "stop" };
  if ("failover" in action) return { do: "failover", runners: action.failover };
  if ("downgrade" in action) {
    const { model, effort } = action.downgrade;
    return {
      do: "downgrade",
      ...(model === undefined ? {} : { model }),
      ...(effort === undefined ? {} : { effort }),
    };
  }
  const until = action.pause.until;
  const pause: PauseUntil =
    until === "reset" || until === "manual"
      ? { kind: until }
      : { kind: "duration", ms: parseDuration(until) };
  return { do: "pause", until: pause };
}

/**
 * Maps `exhaustion` onto the exhaustion policy. The configured `provider`
 * list applies to a runner that reports its usage is gone; a runner that is
 * signed out or outdated keeps the built-in policy (fail over, else wait for
 * a person), because waiting for a reset would never end.
 */
export function toExhaustionConfig(config: HailConfig): ExhaustionConfig {
  const { exhaustion } = config;
  const steps = (actions: readonly Action[]): ExhaustionStep[] => actions.map(step);
  const policies: Partial<Record<PolicyKey, readonly ExhaustionStep[]>> = {
    "provider.usage-exhausted": steps(exhaustion.provider),
    "budget.run": steps(exhaustion.run),
    "budget.thread": steps(exhaustion.thread),
    "budget.repo": steps(exhaustion.repo),
    "budget.runner": steps(exhaustion.runner),
    "budget.global": steps(exhaustion.global),
  };
  return {
    policies,
    probe: {
      baseSeconds: Math.ceil(parseDuration(exhaustion.reprobe.interval) / 1000),
      maxSeconds: Math.ceil(parseDuration(exhaustion.reprobe.max_interval) / 1000),
    },
    webhook: exhaustion.notify.webhook !== undefined,
  };
}

/** How overlapping pull requests of a repository take turns. Pure. */
export function toMergeOrder({ queue }: RepoConfig): MergeOrder {
  return {
    ...{ order: queue.conflict_order, maxWaitMs: parseDuration(queue.conflict_wait) },
    ignores: (path) => matchesAnyPath(queue.conflict_ignore, path),
  };
}
