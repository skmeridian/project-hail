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
}

/** A breaker as assignment sees it: an open pause on a runner or a wider scope. */
export type Breaker = BreakerRecord;

/** Inputs to one assignment decision. */
export interface AssignmentInput {
  readonly assignment: RoleAssignment;
  /** The thread's round counter; drives rotation. */
  readonly round: number;
  /** Open breakers, read fresh from the store. */
  readonly breakers: readonly Breaker[];
  /** Enforcement each configured runner offers for the role's profile; a missing entry means "not offered". */
  readonly enforcement: Readonly<Record<string, Enforcement | undefined>>;
  /** Runners that must not be chosen, failover included: those that wrote the change under review. */
  readonly exclude?: readonly string[];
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
      readonly model?: string;
      readonly effort?: string;
      readonly failoverFrom?: string;
    }
  | {
      readonly kind: "paused";
      readonly retryAt?: Date;
      readonly reason: string;
      /** The breakers that pause the role; absent when they could not be read. */
      readonly held?: readonly Breaker[];
    }
  | { readonly kind: "halt"; readonly reason: string };
