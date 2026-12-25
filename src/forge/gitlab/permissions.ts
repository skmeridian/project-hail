import { HostError, isHostError } from "../types.js";
import type { RepoRef } from "../types.js";
import type { GitLabApi } from "./api.js";
import { asObject, int, optStr } from "./wire.js";

/** The forge-neutral permission levels, as the authorization module spells them. */
export type GitLabPermission = "admin" | "maintain" | "write" | "triage" | "read" | "none";

/** The account a lookup is about. Only `id` (the numeric GitLab user id) is used. */
export interface GitLabAccount {
  readonly id: string;
  readonly login: string;
}

/**
 * Live permission reads, in the shape of the authorization module's
 * `PermissionLookup` (declared structurally: `src/forge` does not import it).
 */
export interface GitLabPermissionLookup {
  permissionOf(repo: RepoRef, account: GitLabAccount): Promise<GitLabPermission>;
  isTeamMember(repo: RepoRef, team: string, account: GitLabAccount): Promise<boolean>;
}

/**
 * GitLab's documented access levels as permission levels. Owner is `admin`,
 * Maintainer `maintain`, Developer `write`, Reporter and Security Manager
 * `triage`, Planner and Guest `read`; Minimal Access and "no access" are
 * `none`. A level this adapter does not know is refused (`validation`), never
 * rounded to a neighbour.
 */
export function permissionOfAccessLevel(level: number): GitLabPermission {
  switch (level) {
    case 50:
      return "admin";
    case 40:
      return "maintain";
    case 30:
      return "write";
    case 25:
    case 20:
      return "triage";
    case 15:
    case 10:
      return "read";
    case 5:
    case 0:
      return "none";
    default:
      throw new HostError("validation", "unexpected GitLab response: unknown access level");
  }
}

const GROUP_SEGMENT_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/u;

/**
 * Builds the permission lookup for one instance.
 *
 * Invariants: membership is read by numeric user id (`members/all/:user_id`,
 * which includes inherited and invited membership), never by username, so a
 * renamed or re-registered login cannot inherit a role; an account id that is
 * not a number, a member answer for another id and a group path with unusual
 * characters are refused before or after the request, not interpreted; a
 * member whose state is not `active` holds nothing. Only a 404 means "not a
 * member"; every other failure propagates and reads as unreadable.
 */
export function gitlabPermissionLookup(api: GitLabApi): GitLabPermissionLookup {
  const accessLevel = async (
    base: string,
    account: GitLabAccount,
    repo: RepoRef,
  ): Promise<number> => {
    if (!/^[1-9]\d*$/u.test(account.id)) {
      throw new HostError("validation", "not a GitLab user id");
    }
    let member;
    try {
      member = asObject(
        await api.json({ path: `${base}/members/all/${account.id}`, repo }),
        "member",
      );
    } catch (err) {
      if (isHostError(err, "not_found")) return 0;
      throw err;
    }
    if (String(int(member, "id", "member")) !== account.id) {
      throw new HostError("validation", "GitLab answered for another account");
    }
    return optStr(member, "state") === "active" ? int(member, "access_level", "member") : 0;
  };
  return {
    permissionOf: async (repo, account) =>
      permissionOfAccessLevel(await accessLevel(api.project(repo), account, repo)),
    isTeamMember: async (repo, team, account) => {
      api.project(repo);
      if (team === "" || !team.split("/").every((part) => GROUP_SEGMENT_RE.test(part))) {
        throw new HostError("validation", "not a GitLab group path");
      }
      const level = await accessLevel(`/groups/${encodeURIComponent(team)}`, account, repo);
      return permissionOfAccessLevel(level) !== "none";
    },
  };
}
