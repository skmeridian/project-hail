import { HostError } from "../../src/forge/types.js";
import type { RepoRef } from "../../src/forge/types.js";
import type { Account, ForgePermission, PermissionLookup } from "../../src/authz/types.js";

/**
 * An in-memory `PermissionLookup`, keyed by account id. Permissions and team memberships are
 * whatever the test last set, so a test can revoke access between two reads.
 * `failWith` makes every read throw, to exercise the fail-closed paths.
 */
export class FakePermissionLookup implements PermissionLookup {
  readonly calls: string[] = [];
  failWith: Error | null = null;
  private readonly permissions = new Map<string, ForgePermission>();
  private readonly members = new Set<string>();

  setPermission(accountId: string, permission: ForgePermission): void {
    this.permissions.set(accountId, permission);
  }

  setTeamMember(team: string, accountId: string, member: boolean): void {
    if (member) this.members.add(`${team}/${accountId}`);
    else this.members.delete(`${team}/${accountId}`);
  }

  /** Makes every read fail the way an unreachable forge does. */
  failTransiently(): void {
    this.failWith = new HostError("transient", "forge unreachable");
  }

  permissionOf(repo: RepoRef, account: Account): Promise<ForgePermission> {
    this.calls.push(`permissionOf ${repo.slug} ${account.id}`);
    if (this.failWith !== null) return Promise.reject(this.failWith);
    return Promise.resolve(this.permissions.get(account.id) ?? "none");
  }

  isTeamMember(repo: RepoRef, team: string, account: Account): Promise<boolean> {
    this.calls.push(`isTeamMember ${repo.slug} ${team} ${account.id}`);
    if (this.failWith !== null) return Promise.reject(this.failWith);
    return Promise.resolve(this.members.has(`${team}/${account.id}`));
  }
}
