import { HostError } from "../types.js";
import type { RepoRef } from "../types.js";
import type { BitbucketClient } from "./client.js";
import { parseBitbucketSlug } from "./config.js";
import { accountIdOf, asString, digString, unexpected } from "./wire.js";
import { ownValue } from "../../util/ownValue.js";

/** The forge-neutral permission levels, as the authorization module spells them. */
export type BitbucketPermission = "admin" | "maintain" | "write" | "triage" | "read" | "none";

/** The account a lookup is about. Only `id` (the account UUID, see `accountIdOf`) is used. */
export interface BitbucketAccount {
  readonly id: string;
  readonly login: string;
}

/**
 * Live permission reads, in the shape of the authorization module's
 * `PermissionLookup` (declared structurally: `src/forge` does not import it).
 * There is no `isTeamMember`: the 2.0 API documents no route that says
 * whether an account is in a user group, so the team source stays unreadable
 * on this forge and grants nothing.
 */
export interface BitbucketPermissionLookup {
  permissionOf(repo: RepoRef, account: BitbucketAccount): Promise<BitbucketPermission>;
}

const PERMISSIONS: Readonly<Record<string, BitbucketPermission>> = {
  admin: "admin",
  write: "write",
  read: "read",
};

/**
 * Builds the permission lookup.
 *
 * It reads the repository's effective permissions (direct and through
 * groups) and finds the account by UUID. Invariants: the whole list is read
 * or the read fails (`truncated`), so "not in the list" is a real answer and
 * means `none`; the account is matched on its UUID only, never on a display
 * name or nickname; an account listed twice with different levels, an entry
 * without a UUID and a level the API does not document are refused, not
 * resolved in anyone's favour. The credential needs administrator permission
 * on the repository; without it the read fails and the role is unreadable.
 */
export function createPermissionLookup(client: BitbucketClient): BitbucketPermissionLookup {
  return {
    async permissionOf(repo, account) {
      const wanted = accountIdOf(account.id);
      if (wanted === undefined || wanted !== account.id) {
        throw new HostError("validation", "bitbucket: not an account id");
      }
      if (repo.forgeId !== client.options.forgeId) {
        throw new HostError("validation", "bitbucket: repository belongs to another forge");
      }
      const { workspace, repo: name } = parseBitbucketSlug(repo.slug);
      const path =
        `/workspaces/${encodeURIComponent(workspace)}/permissions/repositories/` +
        `${encodeURIComponent(name)}?pagelen=100`;
      let found: BitbucketPermission | undefined;
      for (const entry of await client.list(path, repo)) {
        const uuid = accountIdOf(digString(entry, "user", "uuid"));
        if (uuid === undefined) throw unexpected("repository permission names no user uuid");
        if (uuid !== wanted) continue;
        const level = ownValue(PERMISSIONS, asString(entry["permission"]) ?? "");
        if (level === undefined)
          throw unexpected("repository permission is not a documented value");
        if (found !== undefined && found !== level) {
          throw unexpected("the account is listed with two permission levels");
        }
        found = level;
      }
      return found ?? "none";
    },
  };
}
