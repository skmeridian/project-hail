import { clampToBound, LIMIT_BOUNDS } from "../../util/limitBounds.js";
import type { LimitBoundKey } from "../../util/limitBounds.js";
import { noticeFor } from "./loopNotice.js";
import type { Halt } from "./loopNotice.js";
import type {
  BoundAction,
  ExtendGrant,
  GrantUse,
  LimitId,
  LoopBound,
  LoopDecision,
  LoopLimitsConfig,
  LoopState,
  LoopWarning,
} from "./loopTypes.js";
import { detectNoProgress } from "./progress.js";
import {
  evaluateSizeLimits,
  fixPushFindings,
  lineBounds,
  linesPerRound,
  pullPushFindings,
  SIZE_CEILING,
} from "./size.js";
import { NOT_MEASURED_YET } from "./sizeTypes.js";
import type { SizeFacts, SizeLimitsConfig, UnmeasuredSize } from "./sizeTypes.js";
import { workingMs } from "./workingTime.js";

const whole = (value: number): number =>
  Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;

/**
 * True when a grant raises a limit. A grant of `fix.max_rounds_per_pr` buys a
 * complete round, so it also raises the fix limit at the head it was given
 * at, and the limits of the reviews that check that fix.
 *
 * Invariants:
 * - No other grant raises a second limit: a grant for one commit never adds
 *   to a count of the whole pull request.
 * - A bought review round belongs to the head the fix pushed. Elsewhere the
 *   raise shows only once that round has run and is in the count, so no other
 *   review can use it up.
 */
function covers(grant: ExtendGrant, limit: LimitId, state: LoopState): boolean {
  if (grant.limit === limit) return true;
  if (grant.limit !== "fix.max_rounds_per_pr") return false;
  const atGrant = state.step === "fix" && grant.headSha === state.headSha;
  if (limit === "fix.max_rounds_per_head") return atGrant;
  if (limit !== "review.max_rounds_per_pr" && limit !== "external.max_rounds_per_pr") return false;
  const check = limit === "review.max_rounds_per_pr" ? "review" : "external";
  if (state.checks[check] === null) return false;
  const answers = state.fixedHeads.filter((fixed) => fixed.from === grant.headSha);
  return atGrant || answers.some((fixed) => fixed[check] || fixed.head === state.headSha);
}

/** Reads grants and keeps what this decision has used, so one unit is never used twice. */
class Grants {
  private readonly spent = new Map<string, number>();

  constructor(private readonly state: LoopState) {}

  private matching(limit: LimitId): ExtendGrant[] {
    const perHead = limit.endsWith("per_head");
    return this.state.grants.filter(
      (grant) =>
        covers(grant, limit, this.state) && (!perHead || grant.headSha === this.state.headSha),
    );
  }

  /** Units in force for a limit: used earlier, or used by this decision. */
  inForce(limit: LimitId): number {
    return this.matching(limit).reduce(
      (sum, grant) =>
        sum + Math.min(whole(grant.used), whole(grant.amount)) + (this.spent.get(grant.id) ?? 0),
      0,
    );
  }

  /** Grants of the limit that were used earlier. */
  usedFor(limit: LimitId): ExtendGrant[] {
    return this.matching(limit).filter((grant) => whole(grant.used) > 0);
  }

  /** Uses the rest of the first unexpired grant with any left, and returns that grant. */
  takeWhole(limit: LimitId): ExtendGrant | null {
    const before = new Map(this.spent);
    if (this.take(limit, Number.MAX_SAFE_INTEGER) === 0) return null;
    return this.matching(limit).find(({ id }) => this.spent.get(id) !== before.get(id)) ?? null;
  }

  /** Uses up to `units` from the first unexpired grant with any left; returns what was used. */
  take(limit: LimitId, units: number): number {
    for (const grant of this.matching(limit)) {
      // A complete round is bought before its fix, never at one of its reviews.
      if (grant.limit !== limit && this.state.step !== "fix") continue;
      const expiry = grant.expiresAt.getTime();
      if (!(this.state.now.getTime() < expiry)) continue;
      const left = whole(grant.amount) - whole(grant.used) - (this.spent.get(grant.id) ?? 0);
      if (left <= 0) continue;
      const used = Math.min(left, units);
      this.spent.set(grant.id, (this.spent.get(grant.id) ?? 0) + used);
      return used;
    }
    return 0;
  }

  /** True when a `no_progress` grant was used in the present lap: no review has been recorded since. */
  coversLap(): boolean {
    const now = this.state.history.length;
    return this.matching("no_progress").some(
      (grant) => whole(grant.used) > 0 && grant.usedAtHistory === now,
    );
  }

  /**
   * The grant one more conflict resolution may use up, past the limit per
   * file. One grant is one attempt: `gone` are those an attempt has used. A
   * grant that raised the limit per pull request at this head covers the
   * files as well, so one command is enough when both limits are reached.
   */
  forConflict(gone: readonly string[]): string | null {
    const limit = "update.max_attempts_per_file";
    const inForce = this.state.grants.find(
      (grant) =>
        !gone.includes(grant.id) &&
        (grant.limit === limit ||
          (grant.limit === "update.max_rounds_per_pr" && grant.headSha === this.state.headSha)) &&
        whole(grant.used) + (this.spent.get(grant.id) ?? 0) > 0,
    );
    return inForce?.id ?? this.takeWhole(limit)?.id ?? null;
  }

  uses(): GrantUse[] {
    return [...this.spent].map(([grantId, units]) => ({ grantId, units }));
  }
}

/**
 * Checks one measured value against a limit, using grants when it is over.
 * `counter`: the value counts completed rounds, the limit is reached when
 * they equal it, and one grant unit buys one round. Otherwise the value may
 * equal the limit and a grant is used whole. Returns null when within.
 *
 * `atCeiling` is judged on the measured value, not on the limit in force: a
 * value the ceiling itself does not allow is one no extension can cover,
 * however low the configured limit is.
 */
function check(
  grants: Grants,
  limit: LimitId,
  actual: number,
  base: number,
  ceiling: number,
  mode: { readonly counter: boolean },
): Omit<Halt, "action"> | null {
  const within = (max: number): boolean => (mode.counter ? actual < max : actual <= max);
  let max = Math.min(ceiling, base + grants.inForce(limit));
  while (!within(max) && max < ceiling) {
    const used = grants.take(limit, mode.counter ? 1 : Number.MAX_SAFE_INTEGER);
    if (used === 0) break;
    max = Math.min(ceiling, max + used);
  }
  return within(max) ? null : { limit, actual, max, atCeiling: !within(ceiling) };
}

/**
 * Checks the working time over the life of the pull request: the time since its
 * first opt-in in which one of its jobs was running. A grant allows its amount of working time from the moment it was
 * given, however long the loop had run by then. The ceiling is on the whole.
 */
function checkElapsed(grants: Grants, state: LoopState, base: number): Omit<Halt, "action"> | null {
  const limit = "max_elapsed";
  const { ceiling } = LIMIT_BOUNDS[limit];
  const workedAt = (at: Date): number => workingMs(state.loopStartedAt, at, state.work);
  const worked = workedAt(state.now);
  const actual = Number.isFinite(worked) ? worked : Infinity;
  const raised = (grant: ExtendGrant): number =>
    Math.min(ceiling, workedAt(grant.grantedAt) + whole(grant.amount) * 60_000);
  let max = Math.max(base, ...grants.usedFor(limit).map(raised));
  while (actual > max && max < ceiling) {
    const grant = grants.takeWhole(limit);
    if (grant === null) break;
    max = Math.max(max, raised(grant));
  }
  return actual <= max ? null : { limit, actual, max, atCeiling: actual > ceiling };
}

/**
 * Checks the files that conflict now. One file at the limit holds the whole
 * resolution back: a model resolves them together, and the files that are
 * new to the conflict do not make the old one easier.
 */
function checkFiles(
  grants: Grants,
  conflict: NonNullable<LoopState["conflict"]>,
  base: number,
): { readonly halt: Omit<Halt, "action"> | null; readonly extension?: string } {
  const limit = "update.max_attempts_per_file";
  const { ceiling } = LIMIT_BOUNDS[limit];
  const files = conflict.files.filter(({ open }) => !(open < base)).sort((a, b) => b.open - a.open);
  const [worst] = files;
  if (worst === undefined) return { halt: null };
  const atCeiling = !(worst.open < ceiling);
  const extension = atCeiling ? null : grants.forConflict(conflict.extensions);
  if (extension !== null) return { halt: null, extension };
  const named = files.map(({ file }) => file);
  return { halt: { limit, actual: worst.open, max: base, atCeiling, files: named } };
}

/** Reasons an extension can always answer, however often they came up. */
const UNCAPPED: readonly string[] = ["oscillation", "claims-untestable"];

/** The highest thresholds configuration can set. A loop stuck by these is stuck whatever was configured or granted. */
const NO_PROGRESS_CEILING = {
  maxRepeatedFindings: LIMIT_BOUNDS["no_progress.max_repeated_findings"].ceiling,
  stalledRounds: LIMIT_BOUNDS["no_progress.stalled_rounds"].ceiling,
  flipFlopRounds: LIMIT_BOUNDS["no_progress.flip_flop_rounds"].ceiling,
};

/**
 * The room a fix has before it would pass a size limit: a fix that is stopped
 * after its run has spent its tokens for nothing. Returns the limits with no
 * room left, or else the lines the fix may change.
 */
function fixRoom(
  grants: Grants,
  size: SizeFacts,
  config: SizeLimitsConfig,
): { readonly halts: readonly Halt[]; readonly lines: number } {
  const halts: Halt[] = [];
  const perRound = "fix.max_changed_lines_per_round";
  let lines = Math.min(SIZE_CEILING[perRound], linesPerRound(config) + grants.inForce(perRound));
  for (const { limit, action, actual, max, ...more } of lineBounds(size, config)) {
    const ceiling = SIZE_CEILING[limit];
    const halt = check(grants, limit, actual + 1, max, ceiling, { counter: false });
    if (halt === null) {
      lines = Math.min(lines, Math.min(ceiling, max + grants.inForce(limit)) - actual);
      continue;
    }
    const configured = action === "park" ? "park" : "stop";
    const finding = { limit, action: configured, fixable: false, actual, max, ...more } as const;
    halts.push({ ...halt, actual, action: actionOf(halt, configured), finding, noRoom: true });
  }
  return { halts, lines };
}

/** At a hard ceiling the answer is `stop`: parking would wait for an extension that can never be granted. */
function actionOf(halt: Omit<Halt, "action">, configured: BoundAction): BoundAction {
  return halt.atCeiling ? "stop" : configured;
}

/**
 * The unmeasured changes that no later attempt can measure. Trying again
 * would only delay the stop, and no extension could cover either:
 *
 * - the totals, as the forge states them, are past a hard ceiling;
 * - the forge lists only part of the files, or files that the checkout does
 *   not have. Those are facts about this commit, not failures that pass.
 */
function unmeasurable(size: UnmeasuredSize): Halt[] {
  const totals = [
    ["pr.max_changed_lines", size.totals.changedLines],
    ["pr.max_files", size.totals.files],
  ] as const;
  const past = totals.flatMap(([limit, actual]): Halt[] => {
    const max = SIZE_CEILING[limit];
    if (actual === null || actual <= max) return [];
    const finding = { limit, action: "stop", fixable: false, actual, max } as const;
    return [{ limit, action: "stop", actual, max, atCeiling: true, finding, unmeasured: "total" }];
  });
  const { unmeasured } = size;
  const lasting = unmeasured === "file-list-truncated" || unmeasured === "sources-disagree";
  if (past.length > 0 || !lasting) return past;
  const [limit, max] = ["pr.max_files", SIZE_CEILING["pr.max_files"]] as const;
  return [{ limit, action: "stop", actual: 0, max, atCeiling: true, unmeasured }];
}

/**
 * Whether the commit a fixer made may be pushed: by the two limits on what a
 * fixer pushes, and by the limits on the whole pull request, which would
 * otherwise stop the next step at a commit that is already there. They are
 * judged like before a round: `warn` lets it pass, an extension raises the
 * limit, and past the hard ceiling the answer is always `stop`.
 */
function decidePush(
  state: LoopState,
  { changedLines, pull, fixes }: NonNullable<LoopState["push"]>,
  config: LoopLimitsConfig,
): LoopDecision {
  const grants = new Grants(state);
  const warnings: LoopWarning[] = [];
  const halts: Halt[] = [];
  const findings = [
    ...fixPushFindings(changedLines, fixes, config.size),
    ...pullPushFindings(pull, config.size),
  ];
  for (const finding of findings) {
    const { limit, action, actual, max } = finding;
    if (action === "warn") {
      warnings.push({ key: `limit.${limit}`, finding });
      continue;
    }
    const halt = check(grants, limit, actual, max, SIZE_CEILING[limit], { counter: false });
    if (halt !== null) {
      halts.push({ ...halt, action: actionOf(halt, action), finding, refusedPush: true });
    }
  }
  return (
    conclude(halts, warnings, config) ?? { kind: "continue", warnings, consume: grants.uses() }
  );
}

/** The stop or park for the limits that were reached; null when none was. */
function conclude(
  halts: readonly Halt[],
  warnings: readonly LoopWarning[],
  config: LoopLimitsConfig,
): LoopDecision | null {
  const decisive = halts.find((halt) => halt.action === "stop") ?? halts[0];
  if (decisive === undefined) return null;
  return {
    kind: decisive.action,
    limit: decisive.limit,
    reached: [decisive.limit, ...halts.filter((halt) => halt !== decisive).map((h) => h.limit)],
    notice: noticeFor(decisive, config.extendCommand),
    ...(decisive.progress === undefined ? {} : { progress: decisive.progress }),
    ...(decisive.finding === undefined ? {} : { finding: decisive.finding }),
    warnings,
  };
}

/**
 * The loop governor: the one decision made before every review, fix and
 * external-review round. It combines the round counts of the step (at this
 * head and over the pull request's life), working time, the size limits and
 * the no-progress detector, and answers continue, stop or park.
 *
 * Invariants:
 * - The loop always ends. Every count is checked against a limit that is
 *   clamped to a hard ceiling, and no grant lifts a limit past its ceiling.
 * - At or past a hard ceiling the answer is always `stop`: never `continue`
 *   (a size limit set to `warn` stops there too) and never `park`.
 * - The life-time count is separate from the per-head count, so a new head
 *   cannot reset it.
 * - A stop or park carries exactly one notice, about the first limit with
 *   action `stop`, or else the first with `park`, in a fixed order.
 * - A fix and the review that checks it are one unit: a fix is refused when
 *   no round is left for that review.
 * - No fix starts without room for one more line under the size limits, and
 *   a `continue` for a fix says how many lines it may change.
 * - Before a push (`state.push`) only the size limits are judged, on the commit
 *   that would be pushed: the round has run, so whether it may start is no
 *   question any more.
 * - A size finding never routes to a fixer: it stops, parks or warns.
 * - A change that could not be measured never continues: it stops when no
 *   later attempt could measure it, and is otherwise `unmeasured`. The one
 *   exception is `NOT_MEASURED_YET`, which only a planning question gets: the
 *   job that runs the step asks again and is not given it.
 * - Grant units are used only by a `continue`; a stop or park uses none.
 * - An unreadable clock or count fails closed: it counts as past the ceiling, so the loop stops.
 * - Pure: same state and configuration, same decision.
 */
export function decideLoop(state: LoopState, config: LoopLimitsConfig): LoopDecision {
  if (state.push !== undefined) return decidePush(state, state.push, config);
  const grants = new Grants(state);
  const halts: Halt[] = [];
  const warnings: LoopWarning[] = [];
  const bounded = (
    key: LimitBoundKey & LimitId,
    actual: number,
    configured: LoopBound,
    mode: { readonly counter: boolean },
  ): void => {
    const base = clampToBound(key, configured.max);
    const halt = check(grants, key, actual, base, LIMIT_BOUNDS[key].ceiling, mode);
    if (halt === null) return;
    halts.push({ ...halt, step: state.step, action: actionOf(halt, configured.action) });
  };

  const { step } = state;
  const count = (value: number): number => (Number.isFinite(value) ? whole(value) : Infinity);
  const rounds = { counter: true };
  bounded(`${step}.max_rounds_per_pr`, count(state.roundsForPr), config.rounds[step].perPr, rounds);
  if (step !== "update") {
    const { perHead } = config.rounds[step];
    bounded(`${step}.max_rounds_per_head`, count(state.roundsAtHead), perHead, rounds);
  }
  let extension: string | undefined;
  if (state.conflict !== null) {
    const { max, action } = config.rounds.update.perFile;
    const base = clampToBound("update.max_attempts_per_file", max);
    const files = checkFiles(grants, state.conflict, base);
    if (files.halt !== null)
      halts.push({ ...files.halt, step, action: actionOf(files.halt, action) });
    extension = files.extension;
  }
  if (state.step === "external") {
    const { unanswered } = state;
    const { perHead, perPr } = config.unanswered;
    const mode = { counter: true };
    bounded("external.max_unanswered_per_pr", count(unanswered.forPr), perPr, mode);
    bounded("external.max_unanswered_per_head", count(unanswered.atHead), perHead, mode);
  }
  if (state.step === "fix") {
    // A fix nobody may check is not worth its tokens: both rounds are there, or neither starts.
    for (const check of ["review", "external"] as const) {
      const done = state.checks[check];
      if (done === null) continue;
      const max = config.rounds[check].perPr;
      bounded(`${check}.max_rounds_per_pr`, count(done), max, { counter: true });
    }
  }

  const late = checkElapsed(grants, state, clampToBound("max_elapsed", config.maxElapsedMs.max));
  if (late !== null) halts.push({ ...late, action: actionOf(late, config.maxElapsedMs.action) });

  const unmeasured = "unmeasured" in state.size ? state.size : null;
  if ("unmeasured" in state.size) {
    halts.push(...unmeasurable(state.size));
  } else {
    for (const finding of evaluateSizeLimits(state.size, config.size).findings) {
      if (finding.action === "warn") {
        warnings.push({ key: `limit.${finding.limit}`, finding });
        continue;
      }
      const ceiling = SIZE_CEILING[finding.limit];
      const halt = check(grants, finding.limit, finding.actual, finding.max, ceiling, {
        counter: false,
      });
      if (halt !== null) halts.push({ ...halt, action: actionOf(halt, finding.action), finding });
    }
  }

  let lineAllowance: number | undefined;
  if (state.step === "fix" && !("unmeasured" in state.size)) {
    const room = fixRoom(grants, state.size, config.size);
    halts.push(...room.halts.filter(({ limit }) => !halts.some((halt) => halt.limit === limit)));
    lineAllowance = room.lines;
  }

  const progress = detectNoProgress(state.history, config.noProgress);
  if (progress.kind === "no-progress") {
    // Oscillation has no threshold, and a missing setting can be added: neither has a ceiling. The round limits bound both.
    const worst = detectNoProgress(state.history, { ...config.noProgress, ...NO_PROGRESS_CEILING });
    const atCeiling = worst.kind === "no-progress" && !UNCAPPED.includes(worst.reason);
    if (atCeiling || (!grants.coversLap() && grants.take("no_progress", 1) === 0)) {
      const halt = { limit: "no_progress", actual: 0, max: 0, atCeiling, progress } as const;
      halts.push({ ...halt, action: actionOf(halt, config.noProgress.action) });
    }
  }

  const halted = conclude(halts, warnings, config);
  if (halted !== null) return halted;
  if (unmeasured !== null && unmeasured !== NOT_MEASURED_YET) {
    return { kind: "unmeasured", reason: unmeasured.unmeasured, warnings };
  }
  const room = lineAllowance === undefined ? {} : { lineAllowance };
  const used = extension === undefined ? {} : { extension };
  return { kind: "continue", warnings, consume: grants.uses(), ...room, ...used };
}
