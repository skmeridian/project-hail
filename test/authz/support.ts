import type { RepoRef } from "../../src/forge/types.js";
import { DEFAULT_FORGE_PERMISSION_ROLES, NO_ROLE_SOURCES } from "../../src/authz/roles.js";
import type { Account, Readable, RoleFacts, RoleSources } from "../../src/authz/types.js";

export const REPO: RepoRef = { forgeId: "main", slug: "octo-org/widgets" };

// Account ids are invented and deliberately unlike the logins: only the id is ever compared.
export const alice: Account = { id: "u-101", login: "alice" }; // maintainer
export const bob: Account = { id: "u-102", login: "bob" }; // contributor
export const carol: Account = { id: "u-103", login: "carol" }; // operator
export const mallory: Account = { id: "u-666", login: "mallory" }; // no role
export const hailBot: Account = { id: "u-900", login: "hail-bot[bot]", isBot: true };
export const hailOperator: Account = { id: "u-901", login: "hail-operator" };

/** Explicit lists only: alice maintains, bob contributes, carol operates. */
export const SOURCES: RoleSources = {
  ...NO_ROLE_SOURCES,
  users: { maintainer: [alice.id], contributor: [bob.id], operator: [carol.id] },
  botIds: [hailOperator.id],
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
