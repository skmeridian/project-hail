import { authorize } from "./matrix.js";
import type { OutsidePrPolicy, PermissionMatrix, Readable, RoleResolution } from "./types.js";

/** The facts the outside-contributor rule reads, all fresh. */
export interface OutsidePrFacts {
  /** Whether the head lives in another repository. Unreadable counts as a fork. */
  readonly headIsFork: Readable<boolean>;
  /** The pull request author's role, resolved now. */
  readonly author: RoleResolution;
  /** The role of whoever opted the pull request in, resolved now; null when nobody has. */
  readonly optedInBy: Readable<RoleResolution | null>;
}

/** What Hail may do with a pull request. */
export interface PrTreatment {
  /** `full`: the normal loop. `review-only`: read-only review, nothing else. `ignore`: no work at all. */
  readonly mode: "full" | "review-only" | "ignore";
  /** True when the pull request comes from a fork or from an author without a role. */
  readonly outside: boolean;
  /** An agent may run with the workspace-write profile. */
  readonly allowWriteProfile: boolean;
  /** The host may run the repository's check commands against this head (they execute the head's code). */
  readonly allowCheckCommands: boolean;
  /** Secrets may be made available to work on this pull request. */
  readonly allowSecrets: boolean;
  /** Configuration, prompts, policy plugins and allow-lists come from the base branch. Always. */
  readonly configFrom: "base";
  /** Stable code for logs and audit rows. */
  readonly reason:
    "trusted" | "outside-ignored" | "outside-awaiting-maintainer" | "outside-review-only";
}

const RESTRICTED = {
  outside: true,
  allowWriteProfile: false,
  allowCheckCommands: false,
  allowSecrets: false,
  configFrom: "base",
} as const;

/**
 * Decides how a pull request is treated. Pure.
 *
 * Invariants: a pull request from a fork, from an author with role `none`,
 * or whose origin cannot be read is "outside" and never gets a write-profile
 * agent, host check commands or secrets, under any policy; it is reviewed
 * only when the policy allows it AND an account that may opt pull requests
 * in has done so; there is no automatic path. Whatever the answer, settings
 * are read from the base branch, never from the pull request head.
 */
export function decidePrTreatment(
  facts: OutsidePrFacts,
  policy: OutsidePrPolicy,
  matrix: PermissionMatrix,
): PrTreatment {
  const fork = !facts.headIsFork.ok || facts.headIsFork.value;
  const outside = fork || facts.author.role === "none";
  if (!outside) {
    return {
      mode: "full",
      outside: false,
      allowWriteProfile: true,
      allowCheckCommands: true,
      allowSecrets: true,
      configFrom: "base",
      reason: "trusted",
    };
  }
  if (policy !== "review-only-after-maintainer-opt-in") {
    return { mode: "ignore", ...RESTRICTED, reason: "outside-ignored" };
  }
  const sponsor = facts.optedInBy.ok ? facts.optedInBy.value : null;
  if (sponsor === null || !authorize("opt-in", sponsor.role, matrix).allowed) {
    return { mode: "ignore", ...RESTRICTED, reason: "outside-awaiting-maintainer" };
  }
  return { mode: "review-only", ...RESTRICTED, reason: "outside-review-only" };
}
