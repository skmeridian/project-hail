import type { Actor, RepoRef } from "../../src/forge/types.js";
import { DEFAULT_FORGE_PERMISSION_ROLES, NO_ROLE_SOURCES } from "../../src/authz/roles.js";
import type { Readable, RoleFacts, RoleSources } from "../../src/authz/types.js";

export const REPO: RepoRef = { forgeId: "main", slug: "octo-org/widgets" };

export const alice: Actor = { login: "alice" }; // maintainer
export const bob: Actor = { login: "bob" }; // contributor
export const carol: Actor = { login: "carol" }; // operator
export const mallory: Actor = { login: "mallory" }; // no role
export const hailBot: Actor = { login: "hail-bot[bot]", isBot: true };

/** Explicit lists only: alice maintains, bob contributes, carol operates. */
export const SOURCES: RoleSources = {
  ...NO_ROLE_SOURCES,
  users: { maintainer: ["alice"], contributor: ["bob"], operator: ["carol"] },
  botLogins: ["hail-operator"],
};

/** Explicit lists plus the forge permission and one team. */
export const LIVE_SOURCES: RoleSources = {
  ...SOURCES,
  forgePermission: DEFAULT_FORGE_PERMISSION_ROLES,
  teams: [{ team: "widget-maintainers", role: "maintainer" }],
};

export const NO_FACTS: RoleFacts = { forgePermission: null, teams: [] };

export function ok<T>(value: T): Readable<T> {
  return { ok: true, value };
}

export const UNREADABLE: Readable<never> = { ok: false, why: "unreadable" };
