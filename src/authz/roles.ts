import { isListedBot } from "../forge/types.js";
import { higherRole } from "./matrix.js";
import type {
  Account,
  ForgePermission,
  Role,
  RoleFacts,
  RoleResolution,
  RoleSources,
} from "./types.js";

/**
 * Role sources that grant nothing to anyone. Configuration starts from this,
 * so an installation with no authorization settings lets nobody cause work.
 */
export const NO_ROLE_SOURCES: RoleSources = {
  users: { contributor: [], maintainer: [], operator: [] },
  blocked: [],
  botIds: [],
  forgePermission: null,
  teams: [],
};

/**
 * A conservative mapping for installations that turn the forge-permission
 * source on: administrators and maintainers of the repository are
 * maintainers, write access makes a contributor, and triage or read access
 * grants nothing. No forge permission makes an operator.
 */
export const DEFAULT_FORGE_PERMISSION_ROLES: Readonly<Record<ForgePermission, Role>> = {
  admin: "maintainer",
  maintain: "maintainer",
  write: "contributor",
  triage: "none",
  read: "none",
  none: "none",
};

/**
 * True when the account id is in `list`. Ids are opaque and compared exactly;
 * the empty id (the adapter could not supply one) matches nothing.
 */
export function idListed(id: string, list: readonly string[]): boolean {
  return id !== "" && list.includes(id);
}

/** True when both are the same account: equal, non-empty ids. Logins are not compared. */
export function sameAccount(a: Account, b: Account): boolean {
  return a.id !== "" && a.id === b.id;
}

/**
 * True when the account's text must never be read as a command: the forge
 * marks it as a bot, app or service account, or it is a listed identity
 * (Hail's own account, the account it posts as, another bot), by id or by login.
 */
export function isBotIdentity(actor: Account, sources: RoleSources): boolean {
  const { botIds: ids, botLogins: logins = [] } = sources;
  return actor.isBot === true || isListedBot(actor, { ids, logins });
}

/**
 * Resolves an account's role from the configured sources and the facts read
 * just now. Pure.
 *
 * Invariants: the role is the highest one granted by a source that was
 * positively read; an unreadable forge permission or team membership grants
 * `none` from that source; a blocked account and a bot identity are always
 * `none`; only the stable account id grants, never the login, a display
 * name, an e-mail address or an association string, so a renamed account
 * keeps its role and a re-registered login inherits nothing. With no sources
 * configured, or with no account id, the role is `none`.
 */
export function resolveRole(
  actor: Account,
  sources: RoleSources,
  facts: RoleFacts,
): RoleResolution {
  if (actor.id === "") return { role: "none", source: "none", unreadable: [] };
  if (idListed(actor.id, sources.blocked)) {
    return { role: "none", source: "blocked", unreadable: [] };
  }
  if (isBotIdentity(actor, sources)) return { role: "none", source: "bot", unreadable: [] };

  let role: Role = "none";
  let source: RoleResolution["source"] = "none";
  const unreadable: ("forge-permission" | "team")[] = [];
  const grant = (granted: Role, from: RoleResolution["source"]): void => {
    if (higherRole(role, granted) !== role) {
      role = granted;
      source = from;
    }
  };

  for (const candidate of ["operator", "maintainer", "contributor"] as const) {
    if (idListed(actor.id, sources.users[candidate])) grant(candidate, "explicit");
  }

  if (sources.forgePermission !== null && facts.forgePermission !== null) {
    if (facts.forgePermission.ok) {
      const level = facts.forgePermission.value;
      const mapped: Role | undefined = (
        sources.forgePermission as Partial<Record<ForgePermission, Role>>
      )[level];
      // On a public repository every stranger may read, so reading never grants a role.
      if (level !== "read" && level !== "none") grant(mapped ?? "none", "forge-permission");
    } else {
      unreadable.push("forge-permission");
    }
  }

  for (const configured of sources.teams) {
    const read = facts.teams.find((entry) => entry.team === configured.team);
    if (read === undefined) continue;
    if (!read.member.ok) {
      if (!unreadable.includes("team")) unreadable.push("team");
      continue;
    }
    if (read.member.value) grant(configured.role, "team");
  }

  return { role, source, unreadable };
}
