import type { RepoConfig, RoleConfig } from "../../config/types.js";

/** The settings {@link conflictRole} reads. */
type ConflictSettings = Pick<RepoConfig, "sync" | "fix" | "roles">;

/**
 * Who settles a conflict with the base branch in a repository: the `resolve`
 * role, or the agents of `fix` where it is not staffed. Null when a person does.
 *
 * Invariant: whoever switched fixes off gets no agent of `fix` on a conflict
 * either. Everything that asks who settles conflicts asks here.
 */
export function conflictRole({ sync, fix, roles }: ConflictSettings): RoleConfig | null {
  if (!sync.resolve_conflicts || sync.policy !== "merge-base") return null;
  return roles.resolve ?? (fix.enabled ? roles.fix : undefined) ?? null;
}
