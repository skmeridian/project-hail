import { HostError } from "../../src/forge/types.js";
import type { RepoRef } from "../../src/forge/types.js";
import type { ForgePermission, PermissionLookup } from "../../src/authz/types.js";

/**
 * An in-memory `PermissionLookup`. Permissions and team memberships are
 * whatever the test last set, so a test can revoke access between two reads.
 * `failWith` makes every read throw, to exercise the fail-closed paths.
 */
export class FakePermissionLookup implements PermissionLookup {
  readonly calls: string[] = [];
  failWith: Error | null = null;
  private readonly permissions = new Map<string, ForgePermission>();
  private readonly members = new Set<string>();

  setPermission(login: string, permission: ForgePermission): void {
    this.permissions.set(login, permission);
  }

  setTeamMember(team: string, login: string, member: boolean): void {
    if (member) this.members.add(`${team}/${login}`);
    else this.members.delete(`${team}/${login}`);
  }

  /** Makes every read fail the way an unreachable forge does. */
  failTransiently(): void {
    this.failWith = new HostError("transient", "forge unreachable");
  }

  permissionOf(repo: RepoRef, login: string): Promise<ForgePermission> {
    this.calls.push(`permissionOf ${repo.slug} ${login}`);
    if (this.failWith !== null) return Promise.reject(this.failWith);
    return Promise.resolve(this.permissions.get(login) ?? "none");
  }

  isTeamMember(repo: RepoRef, team: string, login: string): Promise<boolean> {
    this.calls.push(`isTeamMember ${repo.slug} ${team} ${login}`);
    if (this.failWith !== null) return Promise.reject(this.failWith);
    return Promise.resolve(this.members.has(`${team}/${login}`));
  }
}
