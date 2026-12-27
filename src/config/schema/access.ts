import { z } from "zod";
import { account, duration, positiveInt, text } from "./primitives.js";

/** Everything a human can make Hail do. Mirrors `Action` in the authorization contract. */
export const AUTHZ_ACTIONS = [
  "opt-in",
  "command.review",
  "command.fix",
  "consent.on",
  "consent.off",
  "hold",
  "unhold",
  "retry",
  "extend",
  "approve-merge",
  "accept-base-loss",
  "override-finding",
  "waive",
  "change-budget",
  "resume-breaker",
] as const;

/** Roles an account can hold, lowest first. `none` is the absence of a role and cannot be granted. */
export const GRANTABLE_ROLES = ["contributor", "maintainer", "operator"] as const;

/** A role an action can require. */
export type GrantableRole = (typeof GRANTABLE_ROLES)[number];

/**
 * The safe defaults of the permission matrix: only maintainers opt a pull
 * request in or command the bot, only operators touch budgets and breakers.
 */
export const DEFAULT_PERMISSIONS: Readonly<Record<(typeof AUTHZ_ACTIONS)[number], GrantableRole>> =
  {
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
    "accept-base-loss": "contributor",
    "override-finding": "maintainer",
    waive: "maintainer",
    "change-budget": "operator",
    "resume-breaker": "operator",
  };

/**
 * Actions that release or widen what Hail does. Configuration can only make
 * safety rules stricter, so their minimum role can never go below maintainer.
 */
export const MAINTAINER_FLOOR: readonly string[] = [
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

/** Who holds one role: explicit accounts (by stable id) and forge teams or groups. Never logins, display names or e-mail addresses. */
const grant = z
  .strictObject({
    users: z.array(account).default([]),
    teams: z.array(text).default([]),
  })
  .prefault({});

/** A role the forge's own permission level may grant. No forge permission makes an operator. */
const permissionRole = z.enum(["none", "contributor", "maintainer"]);

/**
 * The forge's permission level as a source of roles, read live. Off by
 * default. `read` can only be `none`: on a public repository every account
 * has it, so any role here would be a role for everybody.
 *
 * Switched on, it also lets everybody with `maintain` or `admin` opt a pull
 * request in. These people can then start paid work that may end in a merge.
 */
const forgePermission = z
  .strictObject({
    enabled: z.boolean().default(false),
    admin: permissionRole.default("maintainer"),
    maintain: permissionRole.default("maintainer"),
    write: permissionRole.default("contributor"),
    triage: permissionRole.default("none"),
    read: z
      .literal("none", {
        error:
          "must be none: on a public repository every account has read access. List the accounts " +
          "under authz.roles, or give them the triage or write role and set what that level grants",
      })
      .default("none"),
  })
  .prefault({});

const rateLimit = (max: number) =>
  z.strictObject({ max: positiveInt.default(max), window: duration.default("1h") }).prefault({});

/**
 * Authorization: who may make Hail do work. Deny by default: a role comes
 * only from a source that was positively read, and an action no rule allows
 * is refused. `trust.maintainers` and `trust.command_authors` are shorthand
 * for entries here.
 */
export const authz = z
  .strictObject({
    roles: z.strictObject({ contributor: grant, maintainer: grant, operator: grant }).prefault({}),
    /** Accounts that never hold a role, whatever another source says. */
    blocked: z.array(account).default([]),
    forge_permission: forgePermission,
    /** The minimum role per action, over the safe defaults. */
    permissions: z.partialRecord(z.enum(AUTHZ_ACTIONS), z.enum(GRANTABLE_ROLES)).default({}),
    /** A comment edited after it was posted: never a command, or a command when its last editor also holds the role. */
    edited_commands: z.enum(["ignore", "trusted-editor"]).default("ignore"),
    /** Pull requests from forks and from authors without a role. Never automatic. */
    fork_policy: z.enum(["ignore", "review-only-after-maintainer-opt-in"]).default("ignore"),
    /** Limits on commands, so neither commanding nor being refused can be used to spam. */
    rate_limits: z.strictObject({ per_actor: rateLimit(10), per_pr: rateLimit(30) }).prefault({}),
    /** A refused command gets one terse notice per account and pull request, or none. */
    denial_notice: z.enum(["once", "silent"]).default("once"),
  })
  .prefault({});
