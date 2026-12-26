import type { FileTries } from "./conflictTries.js";
import type { WorkSpan } from "../../core/workLog.js";
import { LIMIT_BOUNDS } from "../../util/limitBounds.js";
import type { LimitBoundKey } from "../../util/limitBounds.js";
import type { LoopStep } from "../handlers/deps.js";
import { DEFAULT_NO_PROGRESS } from "./progress.js";
import type { NoProgressConfig, Progress, ReviewRound } from "./progress.js";
import { DEFAULT_SIZE_LIMITS } from "./sizeTypes.js";
import type {
  ChangeMeasure,
  FixTotals,
  SizeReading,
  UnmeasuredSize,
  SizeFinding,
  SizeLimitId,
  SizeLimitsConfig,
} from "./sizeTypes.js";

/** The rounds the loop runs. Defined once, beside the question the handlers ask. */
export type { LoopStep };

/**
 * What a loop bound does when reached. There is no `warn`: a bound that only
 * warned would not bound anything.
 */
export type BoundAction = "stop" | "park";

/** A loop bound with its action. A count equal to `max` means the bound is reached. */
export interface LoopBound {
  readonly max: number;
  readonly action: BoundAction;
}

/** Everything that bounds the loop of one repository. */
export interface LoopLimitsConfig {
  readonly size: SizeLimitsConfig;
  /** Rounds of each step: at one head, and over the whole life of the pull request. */
  readonly rounds: Readonly<
    Record<Exclude<LoopStep, "update">, { readonly perHead: LoopBound; readonly perPr: LoopBound }>
  > & { readonly update: { readonly perFile: LoopBound; readonly perPr: LoopBound } };
  /** Requests to external reviewers that ended without a verdict. */
  readonly unanswered: { readonly perHead: LoopBound; readonly perPr: LoopBound };
  /** Time in which jobs of the pull request were running since the loop started, in milliseconds. */
  readonly maxElapsedMs: LoopBound;
  readonly noProgress: NoProgressConfig & { readonly action: BoundAction };
  /** How long a parked thread waits for a command before the wait expires, in milliseconds. */
  readonly parkTimeoutMs: number;
  /** The command word that grants an extension, as configured; shown in notices. */
  readonly extendCommand: string;
}

const bound = (key: LimitBoundKey, action: BoundAction = "stop"): LoopBound => ({
  max: LIMIT_BOUNDS[key].default,
  action,
});

/** The limits in force when a repository configures none. */
export const DEFAULT_LOOP_LIMITS: LoopLimitsConfig = {
  size: DEFAULT_SIZE_LIMITS,
  rounds: {
    review: {
      perHead: bound("review.max_rounds_per_head"),
      perPr: bound("review.max_rounds_per_pr", "park"),
    },
    fix: {
      perHead: bound("fix.max_rounds_per_head"),
      perPr: bound("fix.max_rounds_per_pr", "park"),
    },
    external: {
      perHead: bound("external.max_rounds_per_head"),
      perPr: bound("external.max_rounds_per_pr", "park"),
    },
    update: {
      perFile: bound("update.max_attempts_per_file"),
      perPr: bound("update.max_rounds_per_pr", "park"),
    },
  },
  unanswered: {
    perHead: bound("external.max_unanswered_per_head"),
    perPr: bound("external.max_unanswered_per_pr", "park"),
  },
  maxElapsedMs: bound("max_elapsed", "park"),
  noProgress: { ...DEFAULT_NO_PROGRESS, action: "park" },
  parkTimeoutMs: LIMIT_BOUNDS.park_timeout.default,
  extendCommand: "bot:extend",
};

/** Every limit the governor enforces, by configuration path under `limits`. */
export type LimitId =
  | SizeLimitId
  | `${Exclude<LoopStep, "update">}.max_rounds_per_head`
  | `${LoopStep}.max_rounds_per_pr`
  | "update.max_attempts_per_file"
  | "external.max_unanswered_per_head"
  | "external.max_unanswered_per_pr"
  | "max_elapsed"
  | "no_progress";

/**
 * A one-off extension of one limit on one pull request, written by an
 * authorised `extend` command and audited by whoever stores it. The governor
 * only reads grants; the handler records the use it returns.
 *
 * A grant of `fix.max_rounds_per_pr` buys one complete round: the fix, the
 * review that checks it, and the external review where that is required.
 * Those reviews are bound to the head that fix pushes; no other head can use
 * them. A grant of a per-head limit raises nothing outside its own head.
 *
 * `amount` is in the limit's unit: rounds for round limits and `no_progress`,
 * lines or files for size limits, minutes for `max_elapsed`. Round limits and
 * `no_progress` use one unit per round; the others use the whole grant the
 * first time it is needed. A used unit stays in force; an unused one is void
 * after `expiresAt`. A grant never lifts a limit past its hard ceiling.
 */
export interface ExtendGrant {
  readonly id: string;
  readonly limit: LimitId;
  readonly amount: number;
  /** Units already used, as recorded from earlier decisions. */
  readonly used: number;
  /** A grant of `max_elapsed` counts working time from here. */
  readonly grantedAt: Date;
  readonly expiresAt: Date;
  /** Required for a per-head limit: the head the grant was given at. It applies to no other head. */
  readonly headSha?: string;
  /**
   * For a used `no_progress` grant: how many recorded reviews (`history`)
   * there were when it was used. It stays in force until another review is
   * recorded, so it buys one lap, however often the governor is asked in it.
   */
  readonly usedAtHistory?: number;
  /** Stable account id of the human who granted it. For the audit record; never compared here. */
  readonly grantedBy: string;
}

/** Units of a grant that a `continue` decision used. The handler records them before the round starts. */
export interface GrantUse {
  readonly grantId: string;
  readonly units: number;
}

/** A head the fixer pushed, the reviewed head it answered, and whether each review ran at it. */
export interface FixedHead {
  readonly head: string;
  readonly from: string;
  readonly review: boolean;
  readonly external: boolean;
}

/** The facts the governor decides on. All are read by the handler; the governor reads nothing itself. */
export interface LoopState {
  /** The round about to run. */
  readonly step: LoopStep;
  readonly headSha: string;
  /** Completed rounds of this step at this head, and over the pull request's life. A new head resets only the first.
   * An update has no limit of the first kind: each update makes a new head. */
  readonly roundsAtHead: number;
  readonly roundsForPr: number;
  /**
   * Rounds so far, over the pull request's life, of the reviews that check a
   * fix. Null: that review is not part of this repository's loop.
   */
  readonly checks: { readonly review: number | null; readonly external: number | null };
  /** Requests to external reviewers that ended without a verdict. */
  readonly unanswered: { readonly atHead: number; readonly forPr: number };
  /**
   * Before a conflict resolution: how often each file that conflicts now was
   * tried, and the ids of the grants earlier attempts used up. Null for any
   * other step, and where the asker only plans and knows no files.
   */
  readonly conflict: {
    readonly files: readonly FileTries[];
    readonly extensions: readonly string[];
  } | null;
  /** Heads the fixer made out of a head at which a complete round was bought. */
  readonly fixedHeads: readonly FixedHead[];
  /** Recorded reviews and fix claims, oldest first. */
  readonly history: readonly ReviewRound[];
  /** The measured change, or why it could not be measured. */
  readonly size: SizeReading;
  /**
   * Set when the round has run and its commit is about to be pushed: only the
   * size limits are judged then, not whether a round may start.
   */
  readonly push?: {
    /** The lines this round changed. */
    readonly changedLines: number;
    /** The whole pull request as it would be with this commit. */
    readonly pull: ChangeMeasure;
    /** All pushes of the fixer, this round included. */
    readonly fixes: FixTotals;
  };
  /** When a job of the thread was running. Only that time counts towards `max_elapsed`. */
  readonly work: readonly WorkSpan[];
  /** When the loop started: the first opt-in of the pull request in this mode. No later one moves it. */
  readonly loopStartedAt: Date;
  readonly now: Date;
  readonly grants: readonly ExtendGrant[];
}

/** A limit that was passed but only warns. Post once per `(key, head)`. */
export interface LoopWarning {
  /** Stable code, for example `limit.file.max_lines`. */
  readonly key: string;
  readonly finding?: SizeFinding;
}

/** The text of the one notice a stop or park posts. Host-authored; paths appear only in `detail`. */
export interface LoopNotice {
  /** Stable lowercase code; with the head it is the notice's idempotency key. */
  readonly reason: string;
  readonly what: string;
  readonly why: string;
  /** What a human can do. Never empty. */
  readonly actions: readonly string[];
  /** Set when no `extend` lifts it: the limit is at its hard ceiling, or it is a check that no command skips. */
  readonly atCeiling?: true;
}

/** The governor's answer. */
export type LoopDecision =
  | {
      /**
       * No limit is reached, but the change could not be measured, so nobody
       * knows that it is within the size limits. No round may start: the
       * caller asks again later. Never a silent `continue`.
       */
      readonly kind: "unmeasured";
      readonly reason: UnmeasuredSize["unmeasured"];
      readonly warnings: readonly LoopWarning[];
    }
  | {
      readonly kind: "continue";
      readonly warnings: readonly LoopWarning[];
      /** Grant units this round uses. Record them, then run the round. */
      readonly consume: readonly GrantUse[];
      /**
       * Before a fix: the lines it may change without passing a size limit, at
       * least 1. Tell the fixer, and check the result before it is pushed.
       */
      readonly lineAllowance?: number;
      /** Before a conflict resolution past the limit per file: the grant it uses up. */
      readonly extension?: string;
    }
  | {
      /**
       * `stop`: the loop ends. `park`: the thread waits for a command. Either
       * way: exactly one notice. Never `park` at a hard ceiling: no extension
       * could be granted there, so the thread would wait for nothing.
       */
      readonly kind: BoundAction;
      /** The limit the notice is about. */
      readonly limit: LimitId;
      /** Every limit that was reached, the decisive one first. */
      readonly reached: readonly LimitId[];
      readonly notice: LoopNotice;
      /** Set when the limit is `no_progress`. */
      readonly progress?: Progress;
      /** Set when the limit is a size limit. Never fixable. */
      readonly finding?: SizeFinding;
      readonly warnings: readonly LoopWarning[];
    };
