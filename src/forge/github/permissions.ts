import { HostError } from "../types.js";
import type { ForgePermission, PermissionLookup, RepoRef } from "../types.js";
import { repoPath } from "./api.js";
import type { GitHubApi } from "./api.js";
import { isRecord, optInt, reqRecord, reqString } from "./json.js";

/** The roles GitHub defines itself, each with the base permission it comes with. */
const ROLES: Readonly<Record<string, readonly [ForgePermission, base: string]>> = {
  admin: ["admin", "admin"],
  maintain: ["maintain", "write"],
  write: ["write", "write"],
  triage: ["triage", "read"],
  read: ["read", "read"],
  none: ["none", "none"],
};

/** GitHub's `permission`: the base permission, whatever the role is called. */
const BASES: Readonly<Record<string, ForgePermission>> = {
  admin: "admin",
  write: "write",
  read: "read",
  none: "none",
};

/** A login as it may appear in a path: one segment, nothing that needs interpreting. */
const LOGIN_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/u;

const WHAT = "GitHub's collaborator permission";

/**
 * The permission an answer names.
 *
 * `role_name` tells `maintain` from `write` and `triage` from `read`, which
 * `permission` does not. Any other role name is a custom role; it counts as
 * its base permission, and so does a role that carries one of GitHub's names
 * without the base that belongs to it. A name never gives more than the base.
 */
export function permissionOfAnswer(answer: Readonly<Record<string, unknown>>): ForgePermission {
  const named = reqString(answer, "permission", WHAT);
  const base = Object.hasOwn(BASES, named) ? BASES[named] : undefined;
  if (base === undefined) throw new HostError("validation", `${WHAT} is not a documented value`);
  const role = reqString(answer, "role_name", WHAT);
  const known = Object.hasOwn(ROLES, role) ? ROLES[role] : undefined;
  return known !== undefined && known[1] === base ? known[0] : base;
}

/**
 * Builds the permission lookup: "Get repository permissions for a user"
 * (Metadata, read).
 *
 * Invariants:
 * - GitHub is asked by login, so the answer must carry the account, and its id
 *   must be the id asked about. A login that now belongs to somebody else, or
 *   an answer without an account, is refused and never answered for.
 * - An account known by its id alone, as in the history of an issue, is first
 *   asked for its login ("Get a user using their ID").
 * - An account without access gets an answer from GitHub: `none`, or `read` on
 *   a public repository, where everybody may read. A 404 is no such answer: it means a login GitHub does
 *   not know or a repository the credential cannot see, so it propagates like
 *   every other failure and reads as unreadable.
 * - There is no `isTeamMember`: it needs an organisation permission that Hail
 *   does not ask for. A team stays unreadable and grants nothing.
 */
export function createPermissionLookup(api: GitHubApi): PermissionLookup {
  return {
    async permissionOf(repo, account) {
      if (!/^[1-9]\d*$/u.test(account.id)) throw new HostError("validation", "not a user id");
      const login = account.login === "" ? await loginOf(api, repo, account.id) : account.login;
      if (!LOGIN_RE.test(login)) throw new HostError("validation", "not a login");
      const answer = reqRecord(
        await api.json({
          method: "GET",
          path: `${repoPath(repo)}/collaborators/${encodeURIComponent(login)}/permission`,
          repo,
        }),
        "",
        WHAT,
      );
      const user = answer["user"];
      const id = isRecord(user) ? optInt(user, "id", WHAT) : undefined;
      if (id === undefined || String(id) !== account.id) {
        throw new HostError("validation", "the login does not belong to this account id");
      }
      return permissionOfAnswer(answer);
    },
  };
}

async function loginOf(api: GitHubApi, repo: RepoRef, id: string): Promise<string> {
  const answer = await api.json({ method: "GET", path: `/user/${id}`, repo });
  return reqString(reqRecord(answer, "", "GitHub's user"), "login", "GitHub's user");
}
