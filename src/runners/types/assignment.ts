import type { BreakerRecord } from "../../core/types.js";
import type { CapabilityProfile, Enforcement } from "./run.js";

/** How one role is staffed. Pure data, mapped from configuration. */
export interface RoleAssignment {
  /** Role id, such as `review`, `fix` or `resolve`. */
  readonly role: string;
  readonly profile: CapabilityProfile;
  /** Runner ids in order of preference; rotation walks this list. */
  readonly runners: readonly string[];
  /** Move to the next runner every N rounds. Omitted or 0: no rotation. */
  readonly rotateEveryRounds?: number;
  /** Always use this runner (rotation off). It must still satisfy `minEnforcement` and be unpaused. */
  readonly pinned?: string;
  /** Runners to try, in order, when the chosen one is paused or out of budget. */
  readonly failover: readonly string[];
  /** The weakest enforcement the role accepts. A runner below it is never used for the role. */
  readonly minEnforcement?: Enforcement;
  /** Per-role overrides of the runner's defaults. */
  readonly model?: string;
  readonly effort?: string;
  /**
   * Model and effort for a failover object, keyed by agent id. The first object
   * that sets either one wins. A plain id has no entry: the role's model is
   * dropped and its effort is kept.
   */
  readonly failoverSpecs?: Readonly<Record<string, FailoverOverlay>>;
  /**
   * First matching label wins. A rule that names agents drops the role's model
   * and its pin, and keeps the role's effort and, when it names none, its
   * failover. A rule that names no agents keeps the model and the pin unless
   * it sets its own.
   */
  readonly when?: readonly LabelRule[];
}

/** Model and effort written on one `{ agent, model, effort }` failover entry. */
export interface FailoverOverlay {
  readonly model?: string;
  readonly effort?: string;
}

/** One `when` rule, already limited to agents, models and efforts from the operator's file. */
export interface LabelRule {
  readonly labels: readonly string[];
  readonly agents?: readonly string[];
  readonly model?: string;
  readonly effort?: string;
  readonly failover?: readonly string[];
  readonly failoverSpecs?: Readonly<Record<string, FailoverOverlay>>;
}

/** A breaker as assignment sees it: an open pause on a runner or a wider scope. */
export type Breaker = BreakerRecord;

/**
 * How strictly a role keeps away from an agent that did the earlier work.
 * `require`: never the same agent. `prefer`: another agent when one can run
 * now, else the same one. `off`: no rule.
 */
export type Independence = "require" | "prefer" | "off";

/** Agents one setting keeps from a turn. Built only by `barsFor`. */
export interface Bar {
  readonly agents: readonly string[];
  readonly strength: Exclude<Independence, "off">;
  /** The setting that keeps them away, named in notices and logs. */
  readonly setting: string;
  /** What they did, such as "wrote the change under review". */
  readonly did: string;
}

/** Inputs to one assignment decision. */
export interface AssignmentInput {
  readonly assignment: RoleAssignment;
  /**
   * Whose turns this role's earlier rounds on the thread used, oldest first
   * (`turnOf` of the earlier decisions). Drives rotation. Ids that are not in
   * the role's list are ignored.
   */
  readonly turns: readonly string[];
  /** Open breakers, read fresh from the store. */
  readonly breakers: readonly Breaker[];
  /** Enforcement each configured runner offers for the role's profile; a missing entry means "not offered". */
  readonly enforcement: Readonly<Record<string, Enforcement | undefined>>;
  /** Runners kept from the turn, failover included; the most important bar first. */
  readonly bars?: readonly Bar[];
  /** Runners whose sign-in has no free place now. They are passed over like paused ones. */
  readonly busy?: readonly string[];
  /**
   * Runners that, with the auth mode they are configured with, read
   * configuration from the repository checkout (see
   * `RunnerInfo.requiresTrustedRepoConfig`). Such a runner is chosen only
   * when `repoConfigTrusted` is true.
   */
  readonly requiresTrustedRepoConfig?: Readonly<Record<string, boolean | undefined>>;
  /**
   * True only when the pull request's content is trusted: it does not come
   * from a fork and its author is on the allowlist. Anything else, including
   * leaving it out, counts as untrusted.
   */
  readonly repoConfigTrusted?: boolean;
}

/**
 * The outcome of assignment, decided by a pure function.
 *
 * - `run`: use this runner. `failoverFrom` is set when it is not the first choice.
 * - `paused`: every candidate is paused; re-queue without spending an attempt.
 * - `halt`: no configured runner can ever satisfy the role (enforcement too weak). Stop loudly with one notice.
 */
export type AssignmentDecision =
  | {
      readonly kind: "run";
      readonly runnerId: string;
      /** Present only when the runner came from the failover list; absence means `agents`. */
      readonly source?: "failover";
      readonly model?: string;
      readonly effort?: string;
      readonly failoverFrom?: string;
      /**
       * Whose turn this run uses, to be stored for the next round's `turns`.
       * The runner itself, except when it stands in for a paused one: that
       * one's turn is used up. A barred runner keeps its turn.
       */
      readonly turnOf: string;
      /** Set when no other runner could run now: the `prefer` setting this run goes against. */
      readonly waived?: string;
    }
  | {
      readonly kind: "paused";
      readonly retryAt?: Date;
      readonly reason: string;
      /** The breakers that pause the role; absent when they could not be read. */
      readonly held?: readonly Breaker[];
    }
  | {
      readonly kind: "halt";
      readonly reason: string;
      /** Set when independence is the cause: agents could take the role, and a bar keeps each of them away. */
      readonly barred?: true;
    };
