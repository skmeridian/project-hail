import { isHostError } from "../forge/types.js";

import { isBotIdentity, loginListed, resolveRole } from "./roles.js";
import type {
  PermissionLookup,
  Readable,
  RoleFacts,
  RoleResolution,
  RoleSources,
  Subject,
  TeamMembershipRead,
} from "./types.js";

async function attempt<T>(read: () => Promise<T>): Promise<Readable<T>> {
  try {
    return { ok: true, value: await read() };
  } catch (error) {
    return { ok: false, why: isHostError(error, "rate_limited") ? "rate-limited" : "unreadable" };
  }
}

/**
 * Reads the live facts role resolution needs. A thin IO shell: it decides
 * nothing.
 *
 * Invariants: every failed read becomes an unreadable fact (which grants
 * nothing) instead of an exception or a guess; a source that is configured
 * but has no lookup behind it is reported unreadable, not skipped; nothing is
 * read for a blocked login or a bot identity, whose role is `none` whatever
 * the forge says.
 */
export async function readRoleFacts(
  lookup: PermissionLookup | undefined,
  sources: RoleSources,
  subject: Subject,
): Promise<RoleFacts> {
  const { actor, repo } = subject;
  const settled =
    actor.login === "" ||
    isBotIdentity(actor, sources) ||
    loginListed(actor.login, sources.blocked, sources.caseSensitiveLogins);
  if (settled) return { forgePermission: null, teams: [] };

  const missing: Readable<never> = { ok: false, why: "unreadable", detail: "no permission lookup" };
  const forgePermission =
    sources.forgePermission === null
      ? null
      : lookup === undefined
        ? missing
        : await attempt(() => lookup.permissionOf(repo, actor.login));

  const teams: TeamMembershipRead[] = [];
  for (const team of new Set(sources.teams.map((grant) => grant.team))) {
    const isTeamMember = lookup?.isTeamMember?.bind(lookup);
    teams.push({
      team,
      member:
        isTeamMember === undefined
          ? missing
          : await attempt(() => isTeamMember(repo, team, actor.login)),
    });
  }
  return { forgePermission, teams };
}

/**
 * Reads the facts and resolves the role in one step. Call it immediately
 * before acting: a role is what the sources say now, never what they said
 * when a comment was written.
 */
export async function readRole(
  lookup: PermissionLookup | undefined,
  sources: RoleSources,
  subject: Subject,
): Promise<{ facts: RoleFacts; resolution: RoleResolution }> {
  const facts = await readRoleFacts(lookup, sources, subject);
  return { facts, resolution: resolveRole(subject.actor, sources, facts) };
}
