import type { FailureClass } from "./classify.js";
import { classifyFailure } from "./classify.js";
import type { ChecksDeadline } from "./deadline.js";
import { isPastDeadline } from "./deadline.js";
import type { LogTrimOptions, TrimmedLog } from "./log.js";
import { DEFAULT_LOG_TRIM, trimFailureLog } from "./log.js";
import type { ChecksConfig, ChecksVerdict, NormalisedCheck } from "./types.js";

/** One check the host will ask the forge to run again. */
export interface RerunTarget {
  readonly name: string;
  readonly pipelineId?: string;
  readonly class: FailureClass;
  /** Which automatic re-run of this check at this head this would be, counting from 1. */
  readonly attempt: number;
}

/** One failure handed to the fixer: the job's name and its trimmed log, nothing else. */
export interface FixerFailure {
  readonly name: string;
  readonly class: FailureClass;
  readonly url?: string;
  /** The failing section of the job log, or null when the host could not read a log. Untrusted data. */
  readonly log: TrimmedLog | null;
}

/**
 * What the host does about a checks verdict. Decided by rule; no model is
 * asked. `block` carries a stable `reason`: the notice is posted once per
 * (reason, head).
 */
export type ChecksReaction =
  | { readonly kind: "proceed"; readonly head: string }
  | {
      readonly kind: "wait";
      readonly head: string;
      readonly reason: string;
      readonly until: Date;
      /** `on-event`: park and resume on a check event. `poll`: read again; no event will announce the change. */
      readonly recheck: "on-event" | "poll";
    }
  | {
      readonly kind: "rerun";
      readonly head: string;
      readonly reason: string;
      readonly checks: readonly RerunTarget[];
    }
  | {
      readonly kind: "hand-to-fixer";
      readonly head: string;
      readonly failures: readonly FixerFailure[];
    }
  | {
      readonly kind: "block";
      readonly head: string;
      readonly reason: string;
      /** One plain sentence built from codes and counts; check names are listed separately as data. */
      readonly message: string;
      readonly checks: readonly string[];
      readonly actions: readonly string[];
    };

/** Everything {@link decideReaction} decides from. */
export interface ReactionInput {
  readonly verdict: ChecksVerdict;
  /** Failing job logs by check name, for the checks whose log the host read. */
  readonly logs: ReadonlyMap<string, string>;
  /** Automatic re-runs already requested per check name at this head. */
  readonly reruns: ReadonlyMap<string, number>;
  /** Whether the forge can re-run a check. */
  readonly canRerun: boolean;
  readonly deadline: ChecksDeadline;
  readonly now: Date;
  readonly config: ChecksConfig;
  readonly logTrim?: LogTrimOptions;
}

type Intent = "rerun" | "fix" | "block";

interface Judged {
  readonly check: NormalisedCheck;
  readonly class: FailureClass;
  readonly intent: Intent;
  readonly attempt: number;
}

function judge(check: NormalisedCheck, input: ReactionInput): Judged {
  const { config } = input;
  const { class: cls } = classifyFailure(check, input.logs.get(check.name) ?? null, config);
  const done = Math.max(0, input.reruns.get(check.name) ?? 0);
  const attempt = done + 1;
  switch (cls) {
    case "needs-human":
      return { check, class: cls, intent: "block", attempt };
    case "real":
      return { check, class: cls, intent: "fix", attempt };
    case "flaky":
      // Re-run once; a second failure is believed.
      return { check, class: cls, intent: input.canRerun && done < 1 ? "rerun" : "fix", attempt };
    case "infrastructure":
    case "cancelled":
    case "timed-out": {
      const allowed = input.canRerun && done < Math.max(0, config.maxInfrastructureReruns);
      return { check, class: cls, intent: allowed ? "rerun" : "block", attempt };
    }
  }
}

function block(
  head: string,
  reason: string,
  message: string,
  checks: readonly NormalisedCheck[],
  actions: readonly string[],
): ChecksReaction {
  return { kind: "block", head, reason, message, checks: checks.map((c) => c.name), actions };
}

/** True when an unfinished check has been waiting longer than the limit. Unknown age is not stuck: the deadline bounds it. */
function isStuck(check: NormalisedCheck, now: Date, stuckAfterMs: number): boolean {
  if (check.since === undefined) return false;
  const since = Date.parse(check.since);
  return !Number.isNaN(since) && now.getTime() - since >= Math.max(0, stuckAfterMs);
}

const RETRIGGER = "Push a new commit or re-run the checks to have them evaluated again.";

function reactToRed(input: ReactionInput): ChecksReaction {
  const { verdict, config } = input;
  const head = verdict.head;
  const judged = verdict.failing.map((check) => judge(check, input));
  const toFix = judged.filter((j) => j.intent === "fix");
  const toBlock = judged.filter((j) => j.intent === "block");
  const toRerun = judged.filter((j) => j.intent === "rerun");

  if (toFix.length > 0) {
    if (config.onFailure === "block") {
      return block(
        head,
        "checks-failed",
        `${String(toFix.length)} required check(s) failed and automatic fixing of check failures is turned off.`,
        toFix.map((j) => j.check),
        ["Fix the failing checks and push.", RETRIGGER],
      );
    }
    const trim = input.logTrim ?? DEFAULT_LOG_TRIM;
    return {
      kind: "hand-to-fixer",
      head,
      failures: toFix.map((j): FixerFailure => {
        const raw = input.logs.get(j.check.name);
        return {
          name: j.check.name,
          class: j.class,
          ...(j.check.url === undefined ? {} : { url: j.check.url }),
          log: raw === undefined ? null : trimFailureLog(raw, trim),
        };
      }),
    };
  }
  if (toBlock.length > 0) {
    const human = toBlock.filter((j) => j.class === "needs-human");
    if (human.length > 0) {
      return block(
        head,
        "checks-need-human",
        `${String(human.length)} required check(s) ended in a state that needs a person (for example an approval, or a result that does not count as passed).`,
        human.map((j) => j.check),
        ["Open the listed checks and take the action they ask for.", RETRIGGER],
      );
    }
    return block(
      head,
      input.canRerun ? "checks-rerun-exhausted" : "checks-rerun-unavailable",
      input.canRerun
        ? `${String(toBlock.length)} required check(s) were cancelled, timed out or hit an infrastructure problem, and the automatic re-run limit is used up.`
        : `${String(toBlock.length)} required check(s) were cancelled, timed out or hit an infrastructure problem, and this code host offers no way to re-run them automatically.`,
      toBlock.map((j) => j.check),
      ["Check the CI system, then re-run the listed checks by hand.", RETRIGGER],
    );
  }
  return {
    kind: "rerun",
    head,
    reason: "checks-rerun",
    checks: toRerun.map((j): RerunTarget => ({
      name: j.check.name,
      ...(j.check.pipelineId === undefined ? {} : { pipelineId: j.check.pipelineId }),
      class: j.class,
      attempt: j.attempt,
    })),
  };
}

/**
 * Decides what the host does about a checks verdict: proceed, wait, re-run,
 * hand the failure to the fixer, or block.
 *
 * Invariants:
 * - Only a `green` verdict proceeds.
 * - Waiting is bounded by the deadline; once it has passed, a wait is a block.
 * - A check queued or running past `stuckAfterMs` blocks with its own reason,
 *   so a wedged CI system ends in one notice, not an endless wait.
 * - "No checks configured" blocks at once: waiting cannot make it true.
 * - Automatic re-runs are bounded per check and head, and only happen for
 *   failures that a rule says did not judge the code.
 * - The fixer receives only failures believed to be real, each with the
 *   trimmed log of its own job.
 * - A verdict for a different head than the deadline's is not acted on.
 */
export function decideReaction(input: ReactionInput): ChecksReaction {
  const { verdict, deadline, now } = input;
  const head = verdict.head;
  if (deadline.head !== head) {
    return block(
      head,
      "checks-head-mismatch",
      "The checks verdict and the waiting period are for different commits.",
      [],
      [RETRIGGER],
    );
  }
  const late = isPastDeadline(deadline, now);
  switch (verdict.verdict) {
    case "green":
      return { kind: "proceed", head };
    case "red":
      return reactToRed(input);
    case "pending": {
      const stuck = verdict.waiting.filter((c) => isStuck(c, now, input.config.stuckAfterMs));
      if (stuck.length > 0) {
        return block(
          head,
          "checks-stuck",
          `${String(stuck.length)} required check(s) have been queued or running for longer than the configured limit and look stuck.`,
          stuck,
          ["Cancel and re-run the listed checks on the CI system.", RETRIGGER],
        );
      }
      return late
        ? block(
            head,
            "checks-timeout",
            `${String(verdict.waiting.length)} required check(s) did not finish within the configured waiting period.`,
            verdict.waiting,
            ["Check why the listed checks are still running.", RETRIGGER],
          )
        : { kind: "wait", head, reason: verdict.reason, until: deadline.at, recheck: "on-event" };
    }
    case "missing":
      if (verdict.reason === "no-checks-configured") {
        return block(
          head,
          "no-checks-configured",
          "No checks are required for this branch, and the configuration does not allow merging without checks.",
          [],
          [
            "Configure the required checks (checks.required) or protect the branch on the code host.",
            "Or set checks.allow_no_checks to true if merging without checks is intended.",
          ],
        );
      }
      if (verdict.reason === "checks-other-workflow") {
        return block(
          head,
          "checks-other-workflow",
          "The branch holds another version of a required check's workflow file than the branch Hail compares it with, so its result does not count.",
          verdict.absent.filter(({ detail }) => detail === "other-workflow"),
          [
            "Bring the branch up to date with its base, or let a person look when the pull request changes the workflow file.",
          ],
        );
      }
      return late
        ? block(
            head,
            "checks-missing",
            `${String(verdict.absent.length)} required check(s) never reported for this commit.`,
            verdict.absent,
            [
              "Make sure the listed checks run for this pull request, or remove them from the required set.",
              RETRIGGER,
            ],
          )
        : { kind: "wait", head, reason: verdict.reason, until: deadline.at, recheck: "on-event" };
    case "unreadable":
      return late
        ? block(
            head,
            "checks-unreadable",
            "The checks for this commit could not be read from the code host within the configured waiting period.",
            [],
            ["Check the code host's status and the bot's permissions.", RETRIGGER],
          )
        : { kind: "wait", head, reason: verdict.reason, until: deadline.at, recheck: "poll" };
  }
}
