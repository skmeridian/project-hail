import { HostError, isHostError } from "../types.js";
import type { RepoRef } from "../types.js";
import { API_PREFIX, assertOwnRepo, repoPath, splitSlug } from "./context.js";
import type { GiteaContext } from "./context.js";
import { listAll } from "./paginate.js";
import { asWire, int, optInt, optStr, str, unexpected } from "./wire.js";
import { ownValue } from "../../util/ownValue.js";

/** The forge-neutral permission levels, as the authorization module spells them. */
export type GiteaPermission = "admin" | "maintain" | "write" | "triage" | "read" | "none";

/** The account a lookup is about: the numeric user id, and the login the routes are addressed by. */
export interface GiteaAccount {
  readonly id: string;
  readonly login: string;
}

/**
 * Live permission reads, in the shape of the authorization module's
 * `PermissionLookup` (declared structurally: `src/forge` does not import it).
 */
export interface GiteaPermissionLookup {
  permissionOf(repo: RepoRef, account: GiteaAccount): Promise<GiteaPermission>;
  isTeamMember(repo: RepoRef, team: string, account: GiteaAccount): Promise<boolean>;
}

const PERMISSIONS: Readonly<Record<string, GiteaPermission>> = {
  owner: "admin",
  admin: "admin",
  write: "write",
  read: "read",
  none: "none",
};

/** A login as it may appear in a path: one segment, nothing that needs interpreting. */
const LOGIN_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;

function loginSegment(account: GiteaAccount): string {
  if (!/^[1-9]\d*$/u.test(account.id)) throw new HostError("validation", "not a user id");
  if (!LOGIN_RE.test(account.login)) throw new HostError("validation", "not a login");
  return encodeURIComponent(account.login);
}

/** Refuses an answer that is about another account than the one asked for. */
function assertSameAccount(user: unknown, account: GiteaAccount): void {
  const id = optInt(asWire(user, "user"), "id");
  if (id === undefined || String(id) !== account.id) {
    throw new HostError("validation", "the login no longer belongs to this account id");
  }
}

/**
 * Builds the permission lookup for one instance.
 *
 * Invariants: these routes are addressed by login, so every answer must
 * carry the user object and its id must equal the account id asked about; a
 * login that now belongs to another account (renamed, or registered again)
 * is refused, never answered for. A permission value the reference does not
 * list is refused. For team membership only a 404 on the member route means
 * "not a member"; every other failure propagates and reads as unreadable,
 * and a team the organisation does not have is an error, not "no".
 */
export function createPermissionLookup(context: GiteaContext): GiteaPermissionLookup {
  return {
    async permissionOf(repo, account) {
      assertOwnRepo(context, repo);
      const response = await context.transport.request({
        method: "GET",
        path: repoPath(repo, `/collaborators/${loginSegment(account)}/permission`),
        repo,
      });
      const answer = asWire(response.json, "permission");
      assertSameAccount(answer["user"], account);
      const permission = ownValue(PERMISSIONS, str(answer, "permission", "permission"));
      if (permission === undefined) throw unexpected("unknown permission level");
      return permission;
    },

    async isTeamMember(repo, team, account) {
      assertOwnRepo(context, repo);
      const login = loginSegment(account);
      const org = encodeURIComponent(splitSlug(repo.slug).owner);
      const teams = await listAll(context, `${API_PREFIX}/orgs/${org}/teams`, { repo });
      const found = teams
        .map((entry) => asWire(entry, "team"))
        .filter((entry) => optStr(entry, "name") === team);
      const only = found.length === 1 ? found[0] : undefined;
      if (only === undefined) throw new HostError("validation", "no single team of that name");
      const teamId = int(only, "id", "team");
      try {
        const response = await context.transport.request({
          method: "GET",
          path: `${API_PREFIX}/teams/${String(teamId)}/members/${login}`,
          repo,
        });
        assertSameAccount(response.json, account);
        return true;
      } catch (err) {
        if (isHostError(err, "not_found")) return false;
        throw err;
      }
    },
  };
}
