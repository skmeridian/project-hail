import type {
  Actor,
  BotAccounts,
  ReviewThread,
  RulesLeftToHost,
  UnreadRules,
} from "../../forge/types.js";
import type { Readable, Unread } from "../types.js";

/**
 * Results that other modules compute and the gate only reads. Each is bound
 * to the commit it was computed for: the gate treats a result for any other
 * commit as not available, so a stale answer can never open it.
 */

/** A required check nobody in particular may satisfy, and who reported it. */
export interface UnboundCheck {
  readonly name: string;
  readonly reportedBy: readonly string[];
}

/**
 * What Hail knows of the code host's rules about a merge.
 *
 * Invariant: there is no "nothing known". A fact that is missing is `unread`,
 * and only a code host that cannot tell its rules at all is `not-asked`.
 */
export type HostRules =
  /** This code host cannot tell its rules. It alone holds a merge to them. */
  | { readonly state: "not-asked" }
  | {
      readonly state: "read";
      /** The rules, per source. Empty: there are none about the merge. */
      readonly sources: readonly RulesLeftToHost[];
      /** Rules the host did not show, unless it said that the account is bound by them. Null: none. */
      readonly hidden: readonly UnreadRules[] | null;
      /**
       * Who pushed the head. Null: no rule needs it, or the code host never
       * tells. A read value of null: nobody is named, perhaps not yet.
       */
      readonly lastPusher: Readable<Actor | null> | null;
      /** The commits the code host does not call verified. Null: no rule asks, or the code host never tells. */
      readonly unsigned: Readable<readonly string[]> | null;
      /** As in `RequiredChecks.conversations`. Absent: not known, which counts like true. */
      readonly conversations?: boolean;
      /** The commit was never pushed (shadow mode), so nobody approved it and nobody signed it. */
      readonly unpushed?: true;
      /**
       * Whether Hail's account may push to the branch is not known
       * (`RequiredChecks.pushUnknown`). `refuse`: the condition does not hold.
       * `leave-open`: it lets the gate pass, so that shadow mode goes on to its
       * end. Only for a repository in shadow mode, where no merge is sent: the
       * merge step ends at it (`openPush`) and never says "would merge".
       */
      readonly pushUnknown?: "refuse" | "leave-open";
    }
  /** The read failed just now. */
  | { readonly state: "unread"; readonly cause: Unread };

/** Rules about the merge that were read whole and ask for nothing. */
export const NO_HOST_RULES: HostRules = {
  ...{ state: "read", sources: [], hidden: null, lastPusher: null, unsigned: null },
  conversations: false,
};

/** The checks module's verdict for one head. */
export interface ChecksInput {
  /** The commit the verdict is for. */
  readonly head: string;
  /**
   * `green`: every required check succeeded. `pending`: some are still
   * running. `red`: one failed. `missing`: a required check never reported,
   * which is not success. `unreadable`: could not be determined.
   */
  readonly verdict: "green" | "pending" | "red" | "missing" | "unreadable";
  /**
   * The checks module's stable reason code. The gate reads these values:
   * `required-unbound` on a `missing` verdict means a required check names
   * no producer, and `required-unread` that some rules of the code host could
   * not be read while the bot account may be able to bypass them; no amount
   * of waiting can fix either. `required-workflow` and `unknown-rule` mean
   * the code host has a rule that Hail cannot evaluate, and
   * `checks-other-workflow` that a result does not count (`otherWorkflow`).
   * `checks-not-reported` on a `pending` one only changes the text.
   */
  readonly reason?: string;
  /**
   * What the required checks said, whatever the settings let pass. `success`:
   * there is one, and each succeeded. `success-or-queue`: so did each, except
   * those that were skipped and run only in a merge queue by configuration.
   * `none`: no check is required. `other`: anything else. Absent: not known.
   */
  readonly results?: "success" | "success-or-queue" | "none" | "other";
  /** On a `pending` verdict: a required check does not start before somebody allows it. */
  readonly awaitsPerson?: true;
  /**
   * With `required-unbound`: each required check that names no producer, and
   * the ids that reported a result under its name at this commit. Names and
   * ids come from the code host. The ids are for a person to look at: that
   * somebody reported a check is no reason to trust them with it.
   */
  readonly unbound?: readonly UnboundCheck[];
  /** On an `unreadable` verdict: the cause passes by itself (a timeout, a server error), so retry quietly. */
  readonly transient?: boolean;
  /** With `required-unread`: which rules, and the read permission each needs. Host-written, for the notice. */
  readonly unread?: readonly UnreadRules[];
  /**
   * With `checks-other-workflow`: the workflow files the branch holds in
   * another version than the compared branch has now, and why. `outdated`: only that
   * branch changed them, and the pull request goes into it. `changed`: the
   * pull request changes one of them. `differs`: neither is known.
   */
  readonly otherWorkflow?: {
    /** Untrusted text. */
    readonly paths: readonly string[];
    /** The branch they were compared with. */
    readonly branch?: string;
    /** Whether that is the branch the pull request goes into. If not, it is the default branch. */
    readonly ownBase: boolean;
    readonly why: "outdated" | "changed" | "differs";
  };
  /** With `required-workflow` and `unknown-rule`: the rules. The names are untrusted text. */
  readonly unevaluated?: readonly {
    readonly kind: "workflow" | "unknown";
    readonly name: string;
  }[];
  /** What the code host's rules ask of a merge beyond the checks, for the condition `host-rules`. */
  readonly hostRules: HostRules;
}

/** The outcome of one security scan (secrets, vulnerabilities) for one head. */
export interface ScanInput {
  readonly head: string;
  /**
   * `clean`: within policy. `blocked`: policy forbids merging. `unreadable`:
   * the scan failed or timed out. `not-scanned`: the operator's configuration
   * asks for no scan, or accepts that it failed; nothing was proven, so it is
   * never reported as clean. `pending`: there is no result yet; a scan job
   * makes one.
   */
  readonly outcome: "clean" | "blocked" | "unreadable" | "not-scanned" | "pending";
  /** A scan ran and did not complete: `pending`, it is tried again; `unreadable`, it was given up. */
  readonly tried?: boolean;
  /** `blocked`: file, line and rule of each finding, as lines for the notice. Written by the host, never a value. */
  readonly found?: readonly string[];
  /** Only of the scan `base-changes`: what it found, also when nothing of it blocks. */
  readonly baseChanges?: readonly BaseChange[];
}

/**
 * What a merge of the base branch, already in the pull request, did to a
 * change of the base. Paths and `missing` are untrusted.
 *
 * - `lost`: the change is plainly gone from the file, in that merge and in the
 *   head, and the base still has it. `found` and `distinctive` count its
 *   distinctive added lines. `missing` is those that were not found, at most
 *   ten lines of 200 characters. `compared` and `lines` are set only when the
 *   lookup stopped at its limit: `compared` of the `lines` were compared.
 * - `unsure`: it was not found there, but it can have been moved, rewritten or
 *   settled by hand. It stops nothing. The same counts; the lines are not kept.
 * - `gone`: the branch had deleted the file, or moved and rewritten it, so
 *   nobody looked for the change in the new place. It stops nothing.
 * - `not-judged`: the merge could not be compared, and trying again gives the
 *   same answer (`no-common-commit`, `too-many-merges`). A run that ran out of
 *   time is not this and is not stored: with nothing lost it is asked again,
 *   and with a lost change it blocks without being the answer for the head.
 *   A plain loss is never this. `path-not-readable` and `too-many-files` are
 *   an older stored form of {@link BaseChange} `unnamed`, and still block.
 * - `unnamed`: plain losses of that merge that could not all be stored by
 *   path. `left` is how many. Nothing accepts them.
 * - `more`: there is more than can be named.
 */
export type BaseChange =
  | {
      readonly what: "lost" | "unsure";
      readonly merge: string;
      readonly path: string;
      readonly found: number;
      readonly distinctive: number;
      /** Untrusted text. At most ten lines, each at most 200 characters. */
      readonly missing: readonly string[];
      /** Set only when the lookup stopped early: this many of `lines` were compared. */
      readonly compared?: number;
      /** How many distinctive added lines the change has before the lookup limit. */
      readonly lines?: number;
    }
  | { readonly what: "gone"; readonly merge: string; readonly path: string }
  | { readonly what: "not-judged"; readonly merge: string; readonly because: string }
  | { readonly what: "unnamed"; readonly merge: string; readonly left: number }
  | { readonly what: "more" };

/** The budget module's decision for this thread. */
export interface BudgetInput {
  /** True when a budget that covers this thread is exhausted and its policy says stop. */
  readonly stopped: boolean;
}

/** A fix the host verified, and what that says about the current head. */
export interface VerifiedFixInput {
  /** The id of the review thread the fix answers. */
  readonly thread: string;
  readonly sha: string;
  /**
   * `measured`: the test ran on this very head. `contained`: it ran on
   * another one, and this head has the commit in its history. A later commit
   * may have undone the fix, so the gate counts that only with a required review.
   */
  readonly at: "measured" | "contained";
}

/** A reply in which the bot declined or deferred the finding of a review thread. */
export interface SettledReplyInput {
  readonly thread: string;
  readonly reply: string;
  /** As in {@link VerifiedFixInput}: written at this very head, or at one that this head contains. */
  readonly at: VerifiedFixInput["at"];
}

/** The base branch of the pull request, read just now. */
export interface BaseInput {
  /** Its name. Untrusted text. */
  readonly branch: string;
  /** True for the default branch and for one the operator listed. */
  readonly mergesInto: boolean;
  /** The open pull request whose head is the base branch. Null: none is open, or `mergesInto`. */
  readonly stackedOn: number | null;
}

/** Everything the gate reads besides the snapshot. */
export interface GateInputs {
  readonly checks: ChecksInput;
  readonly secrets: ScanInput;
  readonly vulnerabilities: ScanInput;
  /**
   * The comparison of merges of the base branch, for this head. Absent when
   * nobody asked: the condition passes and costs no checkout.
   */
  readonly baseChanges?: ScanInput;
  /**
   * Acceptances of a plain loss, or of a merge that could not be compared,
   * while that merge is still in the pull request. Absent: none were read.
   */
  readonly acceptedBaseLoss?: readonly {
    readonly merge: string;
    readonly paths: readonly string[];
    /** The bare word `all`. It clears a lasting failure to compare, not a file. */
    readonly whole?: boolean;
    /**
     * A whole acceptance that also named files. Without it, paths `["all"]`
     * are the word, not a file of that name.
     */
    readonly named?: boolean;
  }[];
  readonly budget: BudgetInput;
  /**
   * What the build behind a pull request of Hail's own left open, by kind.
   * Absent: Hail did not build it.
   */
  readonly buildOpen?: Readable<readonly string[]>;
  /** Whether Hail merges into the branch the pull request points at. */
  readonly base: Readable<BaseInput>;
  /**
   * True when a trusted instruction is newer than the review verdict: fix
   * work is still queued for this thread.
   * Merging then would skip work a human asked for.
   */
  readonly pendingInstruction: Readable<boolean>;
  /**
   * True while a comment, or an event about the pull request, that nobody
   * handled yet could change the decision. Merging then would overtake it.
   * `role-unread` when only an `off` is left of which nobody can tell whether
   * it counts, because a role could not be read.
   */
  readonly newComments: Readable<boolean | "role-unread">;
  /** The external reviewers are past their time or said that they cannot answer now (`isLate`). */
  readonly externalLate?: boolean;
  /**
   * The wait already on record for this thread and head, from the wait
   * store: which blocker reason it is waiting on and since when. Null or
   * nothing is waiting yet, and a wait that starts now is measured from the
   * head's age or the snapshot. Required: a caller that forgot to read the
   * wait store would otherwise restart every wait on every evaluation.
   */
  readonly waitingSince: { readonly reason: string; readonly since: Date } | null;
  /**
   * Whose reply answers a review thread: the bot's own account and the
   * trusted accounts, by the code host's stable account id. Logins are not
   * accepted. With no ids here, no thread counts as answered.
   */
  readonly replyAuthors: {
    readonly botId: string | null;
    readonly trustedIds: readonly string[];
    /**
     * The fixes the host verified, each for one review thread. The bot's own
     * "Fixed in <sha>" reply answers its thread only when it names one of
     * these. Absent: none is verified, so no such reply counts.
     */
    readonly verifiedFixes?: readonly VerifiedFixInput[];
    /**
     * The replies of the bot's that the host recorded as a decline or a
     * deferral in the canonical form. Only these very replies answer their
     * threads, whatever their text says now: an account with write access can
     * change it. Absent: none.
     */
    readonly settledReplies?: readonly SettledReplyInput[];
    /**
     * The threads the merge passes over: a person opened each who cannot write
     * to the repository and has no role in Hail, and nobody who counts replied
     * (`strangersThreads`). Absent: no thread may be passed over here.
     */
    readonly passedThreads?: readonly ReviewThread[];
    /**
     * The ids of the replies in review threads by a configured external
     * reviewer that no passing verdict of the same reviewer on this head
     * followed. Such a reply ends an earlier answer of the bot's. Absent: none.
     */
    readonly openRemarks?: readonly string[];
    /**
     * The names (`replyName`) of the replies in review threads by a person who is not in
     * `trustedIds` but can write to the repository or holds a role, or whose
     * access could not be read, or whose author the code host no longer names. After an answer of the bot's such a reply
     * objects like a trusted person's. It never answers a thread. Absent: none.
     */
    readonly objections?: readonly string[];
    /** Every account id that is Hail itself; its approvals never count. Absent: `botId` alone. */
    readonly selfIds?: readonly string[];
    /** Hail and every other listed bot; none of them is a person whose approval counts. Absent: `selfIds` alone. */
    readonly bots?: BotAccounts;
  };
  /**
   * When the current head was first seen. A park waits for an event about
   * this head (its checks, its reviewers, its mergeability), so its limit is
   * measured from here when no wait is on record: evaluating the same head
   * again never moves the expiry. Null or absent: measured from the snapshot.
   */
  readonly headSince?: Date | null;
  /** The end of a pause that ends by itself and holds, or held, the external review up. Null or absent: none does. */
  readonly externalPausedUntil?: Date | null;
}

/**
 * Whether a review stage's verdict is needed to merge.
 * - `required`: a passing verdict for the head is needed; none routes to the stage.
 * - `advisory`: the stage runs and its verdict is posted, but it never blocks.
 * - `off`: the stage never runs and its verdict is not looked at.
 */
export type ReviewRequirement = "required" | "advisory" | "off";

/** Gate settings. */
export interface GateConfig {
  /**
   * Whether the internal review is needed. Read from configuration and from
   * nowhere else: a missing verdict never means "not required".
   */
  readonly internalReview: ReviewRequirement;
  /** The same for the external reviewer chain. */
  readonly externalReview: ReviewRequirement;
  /**
   * True: this repository may merge while no review stage is `required`. Without
   * it, a merge that Hail itself would write with no review at all is
   * refused. Default false.
   */
  readonly allowUnreviewed?: boolean;
  /**
   * False when the merge mode writes nothing by itself (`manual`, `dry-run`),
   * so a person still decides. Default true: assume Hail merges.
   */
  readonly mergeWrites?: boolean;
  /** How Hail plans to merge, for rules of the code host about the method and the queue. Absent: no such rule is met. */
  readonly plannedMerge?: { readonly mode: string; readonly strategy: string };
  /** True: a head that lacks base commits is updated before merging. Default false. */
  readonly requireUpToDate: boolean;
  /**
   * Who brings a head that is behind its base up to date, when that is
   * required. `merge-base`: the host merges the base in. `require-human`
   * and `never`: a person must. There is no implied value: the host pushes
   * to a branch only when configuration says so in as many words.
   */
  readonly sync: "merge-base" | "require-human" | "never";
  /** True: a red required check goes back to the fixer instead of stopping with a notice. */
  readonly fixOnRedChecks: boolean;
  /**
   * `block`: a plain loss, or a comparison that will not succeed later, refuses
   * the merge. `report`: the same finding is said once and stops nothing.
   * Absent is `block` when a comparison was asked for, and a pass when it was not.
   */
  readonly lostBaseChanges?: "block" | "report";
  /**
   * Predicates whose unreadable inputs are treated more strictly than their
   * default, by predicate id. A value looser than the default is ignored.
   */
  readonly unreadable?: Readonly<Record<string, "refuse" | "wait">>;
  /** How long a `park` may last before it becomes a refusal with a notice. Default {@link DEFAULT_PARK_EXPIRY_MS}. */
  readonly parkExpiryMs?: number;
  /** How long a `wait` may be repeated before it becomes a refusal with a notice. Default {@link DEFAULT_WAIT_EXPIRY_MS}. */
  readonly waitExpiryMs?: number;
  /**
   * Limits for particular blocker reasons (for example `checks-pending`), in
   * milliseconds, used instead of the two general limits above.
   */
  readonly expiryMs?: Readonly<Record<string, number>>;
}

/** Default limit of a `park`: one day. */
export const DEFAULT_PARK_EXPIRY_MS = 24 * 60 * 60_000;
/** Default limit of a repeated `wait`: one hour. */
export const DEFAULT_WAIT_EXPIRY_MS = 60 * 60_000;

/**
 * Default gate settings: the internal review is required, no external chain
 * exists, and the host updates no branch (`sync: "require-human"`).
 */
export const DEFAULT_GATE_CONFIG: GateConfig = {
  internalReview: "required",
  externalReview: "off",
  requireUpToDate: false,
  sync: "require-human",
  fixOnRedChecks: true,
};

/** What a gate predicate is evaluated with: settings and the other modules' results. */
export interface GateContext {
  readonly config: GateConfig;
  readonly inputs: GateInputs;
}
