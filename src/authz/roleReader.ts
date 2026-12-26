import { isHostError } from "../forge/types.js";

import { higherRole } from "./matrix.js";
import { idListed, isBotIdentity, resolveRole } from "./roles.js";
import type {
  PermissionLookup,
  Readable,
  Role,
  RoleFacts,
  RoleResolution,
  RoleSources,
  Subject,
  TeamMembershipRead,
} from "./types.js";

/**
 * A lookup that asks the forge about each account at most once and remembers
 * the answer, and a failure as well. For one job: a role is what the forge
 * says now, so this is never kept for the next one.
 */
export function askedOnce(lookup: PermissionLookup | undefined): PermissionLookup | undefined {
  if (lookup === undefined) return undefined;
  const known = new Map<string, Promise<unknown>>();
  const once = <T>(key: readonly string[], read: () => Promise<T>): Promise<T> => {
    const name = JSON.stringify(key);
    const answer = (known.get(name) as Promise<T> | undefined) ?? read();
    known.set(name, answer);
    return answer;
  };
  const isTeamMember = lookup.isTeamMember?.bind(lookup);
  return {
    permissionOf: (repo, account) =>
      once(["permission", repo.forgeId, repo.slug, account.id, account.login], () =>
        lookup.permissionOf(repo, account),
      ),
    ...(isTeamMember === undefined
      ? {}
      : {
          isTeamMember: (repo, team, account) =>
            once(["team", repo.forgeId, repo.slug, team, account.id, account.login], () =>
              isTeamMember(repo, team, account),
            ),
        }),
  };
}

/** The role the account lists alone grant. */
function listedRole(id: string, { users }: RoleSources): Role {
  const roles = ["operator", "maintainer", "contributor"] as const;
  return roles.find((role) => idListed(id, users[role])) ?? "none";
}

async function attempt<T>(
  read: () => Promise<T>,
  onFailure?: (error: unknown) => void,
): Promise<Readable<T>> {
  try {
    return { ok: true, value: await read() };
  } catch (error) {
    onFailure?.(error);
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
 * read for an account without an id, a blocked account or a bot identity,
 * whose role is `none` whatever the forge says; and a source is not asked when
 * the account lists already grant as much as it could, so it is then neither
 * read nor unreadable.
 *
 * @param onFailure Told of each failed read, for a caller that has to know whether it may pass.
 */
export async function readRoleFacts(
  lookup: PermissionLookup | undefined,
  sources: RoleSources,
  subject: Subject,
  onFailure?: (error: unknown) => void,
): Promise<RoleFacts> {
  const { actor, repo } = subject;
  const settled =
    actor.id === "" || isBotIdentity(actor, sources) || idListed(actor.id, sources.blocked);
  if (settled) return { forgePermission: null, teams: [] };

  const missing: Readable<never> = { ok: false, why: "unreadable", detail: "no permission lookup" };
  const listed = listedRole(actor.id, sources);
  const couldRaise = (role: Role): boolean => higherRole(listed, role) !== listed;
  const levels = sources.forgePermission;
  const forgePermission =
    levels === null || !Object.values(levels).some(couldRaise)
      ? null
      : lookup === undefined
        ? missing
        : await attempt(() => lookup.permissionOf(repo, actor), onFailure);

  const teams: TeamMembershipRead[] = [];
  const grants = sources.teams.filter(({ role }) => couldRaise(role));
  for (const team of new Set(grants.map((grant) => grant.team))) {
    const isTeamMember = lookup?.isTeamMember?.bind(lookup);
    teams.push({
      team,
      member:
        isTeamMember === undefined
          ? missing
          : await attempt(() => isTeamMember(repo, team, actor), onFailure),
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
  onFailure?: (error: unknown) => void,
): Promise<{ facts: RoleFacts; resolution: RoleResolution }> {
  const facts = await readRoleFacts(lookup, sources, subject, onFailure);
  return { facts, resolution: resolveRole(subject.actor, sources, facts) };
}
