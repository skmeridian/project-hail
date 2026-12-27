import { ACTIONS, ROLES } from "./types.js";
import type { Action, Decision, PermissionMatrix, Role } from "./types.js";

/**
 * The safe defaults: only maintainers opt a pull request in or command the
 * bot, and only operators change budgets or resume breakers. An account
 * without a role can do nothing.
 */
export const DEFAULT_PERMISSION_MATRIX: PermissionMatrix = {
  "opt-in": "maintainer",
  "command.review": "maintainer",
  "command.fix": "maintainer",
  "consent.on": "maintainer",
  "consent.off": "maintainer",
  hold: "maintainer",
  unhold: "maintainer",
  retry: "maintainer",
  extend: "maintainer",
  "approve-merge": "maintainer",
  // The live check is write access on the repository. The matrix is the floor.
  "accept-base-loss": "contributor",
  "override-finding": "maintainer",
  waive: "maintainer",
  "change-budget": "operator",
  "resume-breaker": "operator",
};

/** Actions that stay at maintainer or above however the matrix is configured: they release or widen what Hail does. */
const MAINTAINER_FLOOR: readonly Action[] = [
  "opt-in",
  "consent.on",
  "unhold",
  "extend",
  "approve-merge",
  "override-finding",
  "waive",
  "change-budget",
  "resume-breaker",
];

/** Position of a role in the privilege order; an unknown value ranks below everything. */
function rank(role: Role): number {
  return ROLES.indexOf(role);
}

/** True when `role` is `minimum` or higher. A value that is not a role is never enough. */
export function roleAtLeast(role: Role, minimum: Role): boolean {
  const have = rank(role);
  const need = rank(minimum);
  return have >= 0 && need >= 0 && have >= need;
}

/** The higher of two roles. */
export function higherRole(a: Role, b: Role): Role {
  return rank(b) > rank(a) ? b : a;
}

/**
 * Builds a matrix from configured overrides on top of the defaults and
 * returns the problems found. Invariant: the result never opens an action to
 * role `none`, never names an unknown action or role, and never lets a role
 * below maintainer opt a pull request in, lift a hold, approve a merge,
 * override a finding, or touch budgets and breakers. With any problem the
 * caller must refuse to start; the returned matrix is then the defaults.
 */
export function buildPermissionMatrix(overrides: Readonly<Record<string, string>>): {
  matrix: PermissionMatrix;
  problems: string[];
} {
  const problems: string[] = [];
  const merged: Record<Action, Exclude<Role, "none">> = { ...DEFAULT_PERMISSION_MATRIX };
  for (const [action, role] of Object.entries(overrides)) {
    if (!isAction(action)) {
      problems.push(`unknown action "${action}"`);
      continue;
    }
    if (role === "none" || !isRole(role)) {
      problems.push(`action "${action}": minimum role must be contributor, maintainer or operator`);
      continue;
    }
    if (MAINTAINER_FLOOR.includes(action) && !roleAtLeast(role, "maintainer")) {
      problems.push(`action "${action}": minimum role cannot be below maintainer`);
      continue;
    }
    merged[action] = role;
  }
  return problems.length > 0
    ? { matrix: DEFAULT_PERMISSION_MATRIX, problems }
    : { matrix: merged, problems };
}

function isAction(value: string): value is Action {
  return (ACTIONS as readonly string[]).includes(value);
}

function isRole(value: string): value is Exclude<Role, "none"> {
  return value !== "none" && (ROLES as readonly string[]).includes(value);
}

/**
 * The matrix check: allowed only when the role meets the action's minimum.
 * Invariant: role `none` is refused for every action, and an action missing
 * from the matrix is refused.
 */
export function authorize(action: Action, role: Role, matrix: PermissionMatrix): Decision {
  const minimum: Role | undefined = (matrix as Partial<Record<Action, Role>>)[action];
  if (minimum === undefined || minimum === "none" || role === "none") {
    return { allowed: false, action, role, reason: "role-too-low" };
  }
  return roleAtLeast(role, minimum)
    ? { allowed: true, action, role }
    : { allowed: false, action, role, reason: "role-too-low" };
}
