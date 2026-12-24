import type { Actor } from "../forge/types.js";

import { higherRole } from "./matrix.js";
import type { ForgePermission, Role, RoleFacts, RoleResolution, RoleSources } from "./types.js";

/**
 * Role sources that grant nothing to anyone. Configuration starts from this,
 * so an installation with no authorization settings lets nobody cause work.
 */
export const NO_ROLE_SOURCES: RoleSources = {
  users: { contributor: [], maintainer: [], operator: [] },
  blocked: [],
  botLogins: [],
  forgePermission: null,
  teams: [],
  caseSensitiveLogins: false,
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

/** True when `login` is in `list` under the configured comparison. An empty login matches nothing. */
export function loginListed(
  login: string,
  list: readonly string[],
  caseSensitive: boolean,
): boolean {
  if (login === "") return false;
  if (caseSensitive) return list.includes(login);
  const wanted = login.toLowerCase();
  return list.some((entry) => entry.toLowerCase() === wanted);
}

/**
 * True when the account's text must never be read as a command: the forge
 * marks it as a bot, app or service account, or it is a listed identity
 * (Hail's own account, the account it posts as, another bot).
 */
export function isBotIdentity(actor: Actor, sources: RoleSources): boolean {
  return (
    actor.isBot === true || loginListed(actor.login, sources.botLogins, sources.caseSensitiveLogins)
  );
}

/**
 * Resolves an account's role from the configured sources and the facts read
 * just now. Pure.
 *
 * Invariants: the role is the highest one granted by a source that was
 * positively read; an unreadable forge permission or team membership grants
 * `none` from that source; a blocked login and a bot identity are always
 * `none`; only the login decides, never a display name, an e-mail address or
 * an association string. With no sources configured everyone is `none`.
 */
export function resolveRole(actor: Actor, sources: RoleSources, facts: RoleFacts): RoleResolution {
  const cs = sources.caseSensitiveLogins;
  if (actor.login === "") return { role: "none", source: "none", unreadable: [] };
  if (loginListed(actor.login, sources.blocked, cs)) {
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
    if (loginListed(actor.login, sources.users[candidate], cs)) grant(candidate, "explicit");
  }

  if (sources.forgePermission !== null && facts.forgePermission !== null) {
    if (facts.forgePermission.ok) {
      const mapped: Role | undefined = (
        sources.forgePermission as Partial<Record<ForgePermission, Role>>
      )[facts.forgePermission.value];
      grant(mapped ?? "none", "forge-permission");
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
