import type { JobKind } from "../../core/types.js";
import type { PrSnapshot, SnapshotField } from "./snapshot.js";

/**
 * What the loop does when it cannot proceed. Part of the engine contract, not
 * of each stage, so every stop is one of these and nothing else.
 *
 * - `skip`: nothing to do; end quietly.
 * - `wait`: try again after a delay.
 * - `retry`: a transient condition; retry with backoff.
 * - `park`: wait for an event; a row in the wait store, not a sleeping process.
 * - `refuse`: stop and post exactly one notice telling a human what to do.
 * - `route`: hand over to another job kind.
 */
export type StopKind = "skip" | "wait" | "retry" | "park" | "refuse" | "route";

/** Why a predicate did not pass. */
export interface Blocker {
  /** The id of the predicate that produced it. */
  readonly predicate: string;
  /** Stable lowercase code, such as `no-consent`, `hold`, `checks-red` or `unreadable`. Notices are once per (reason, head). */
  readonly reason: string;
  /** One plain sentence for the notice. Contains no untrusted text. */
  readonly message: string;
  readonly stop: StopKind;
  /** Set exactly when `stop` is `route`. */
  readonly routeTo?: JobKind;
  /**
   * For `park` and `wait`: when this stop stops being quiet. The handler
   * registers its wait with this expiry; a blocker evaluated after it comes
   * back as a `refuse`, so no wait is unbounded and each ends in one notice.
   */
  readonly expiresAt?: Date;
  /**
   * For a `wait` on a rate limit: when the code host said to come back. Such
   * a wait has no expiry and never becomes a refusal: a rate limit says
   * nothing about the pull request, so there is nothing to tell a person.
   */
  readonly retryAt?: Date;
  /**
   * For a stop that a machine ends as a rule: this time none is expected to,
   * because a check waits for a person or a reviewer is late. The pull request
   * then keeps no place in the merge line (`lineMove`). Nothing else changes.
   */
  readonly holdsNobody?: true;
  /** The base branch this is about, its name cleaned, and the open pull request it waits for. */
  readonly base?: { readonly branch: string; readonly stackedOn: number | null };
  /**
   * What people are asked to approve, where only Hail asks for it and the
   * code host shows nothing about it. The gate then says so once.
   */
  readonly asks?: readonly ApprovalAsk[];
}

/** One reason why Hail, and not the code host, needs the approval of a person. */
export interface ApprovalAsk {
  /** Names the reason within a pull request, whatever the commit: the rule. */
  readonly id: string;
  /** The operator's own name of the rule, where the paths need one to be told apart. */
  readonly rule?: string;
  /** Changed paths behind it. Untrusted: quote and bound them before posting. */
  readonly paths?: readonly string[];
}

/**
 * {@link Blocker} with the contradictory states removed: `routeTo` exists
 * exactly when `stop` is `route`. New code produces and accepts this type;
 * every value of it is also a valid `Blocker`.
 */
export type StrictBlocker =
  | (Omit<Blocker, "stop" | "routeTo"> & { readonly stop: Exclude<StopKind, "route"> })
  | (Omit<Blocker, "stop" | "routeTo"> & { readonly stop: "route"; readonly routeTo: JobKind });

/** What a failed predicate leads to. */
export type OnFail = Exclude<StopKind, "route"> | { readonly route: JobKind };

/**
 * One condition of the merge gate. Predicates are pure functions over a
 * snapshot and are evaluated in order; the first blocker decides.
 *
 * A predicate must state what an unreadable input means. Consent, holds and
 * review threads fail closed (`refuse` or `wait`); `pass` is allowed only
 * where proceeding on an unreadable input is the safe direction, and
 * configuration may only make a predicate stricter, never looser.
 */
export interface GatePredicate<Config = unknown> {
  /** Stable id, such as `consent`, `hold`, `approval-at-head` or `threads-resolved`. */
  readonly id: string;
  /** Snapshot fields that must be readable for `check` to run. */
  readonly inputs: readonly SnapshotField[];
  /** Pure. Called only when every input is readable. */
  check(snapshot: PrSnapshot, config: Config): "pass" | Blocker;
  readonly onUnreadable: "refuse" | "wait" | "pass";
  readonly onFail: OnFail;
  /**
   * Kept for compatibility. Every predicate of the evaluated list is checked
   * again, on a new snapshot, immediately before the merge is written; this
   * flag no longer narrows that re-check.
   */
  readonly recheckAtMerge?: boolean;
}

/**
 * A predicate that guards an invariant (consent, holds, review threads,
 * approval at head). It cannot be written to pass on an unreadable input.
 */
export type InvariantPredicate<Config = unknown> = GatePredicate<Config> & {
  readonly onUnreadable: "refuse" | "wait";
};

/**
 * A predicate that guards no invariant and may therefore proceed when its
 * input is unreadable. `onUnreadable: "pass"` is legitimate only on this
 * type; the explicit `advisory` flag makes that choice visible in review.
 */
export type AdvisoryPredicate<Config = unknown> = GatePredicate<Config> & {
  readonly advisory: true;
};

/** The gate's decision. `pass` names the head it is valid for; a merge uses that as the expected head. */
export type GateResult =
  | { readonly kind: "pass"; readonly head: string }
  | { readonly kind: "blocked"; readonly blockers: readonly Blocker[] };

/**
 * Why the host refused to push what an agent produced. Checked before every
 * push; each is a stop routed to a human, never something an agent may override.
 */
export type PushRefusal =
  | "not-descendant"
  | "history-rewritten"
  | "test-expectation-changed"
  | "test-deleted"
  | "guarded-path"
  | "lockfile-without-manifest"
  | "secret-shaped"
  | "too-large";

/**
 * Where an opted-in open pull request stands. It is always in exactly one of
 * these; reconcile asserts it and repairs a thread that is in none.
 */
export type ThreadStanding =
  | { readonly kind: "job"; readonly jobId: string }
  | { readonly kind: "wait"; readonly reason: string; readonly expiresAt: Date }
  | { readonly kind: "notice"; readonly reason: string; readonly head: string };

/** Whether to call a model. `run: false` always carries the rule that decided, logged as `ai.skipped`. */
export type AiDecision = { readonly run: true } | { readonly run: false; readonly reason: string };
