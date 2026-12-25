import { isHostError } from "../types.js";
import type { Checks, RepoRef, RequiredCheck, UnreadRules } from "../types.js";
import { assertOwnRepo, encodeRef, repoPath } from "./context.js";
import type { GiteaContext } from "./context.js";
import { asWire, optBool, optWire, unexpected } from "./wire.js";

/** The rules this adapter reads, and the token scope that reads them. */
const PROTECTION: UnreadRules = { rules: "branch protection", permission: "read:repository" };

/** Pattern characters of the forge that Hail's patterns (`*` and `?`) do not have. */
const OTHER_PATTERN = /[[\]{}\\]/u;

function requirement(name: unknown): RequiredCheck {
  // A pattern Hail cannot evaluate makes the list unreadable; read literally it would never match.
  if (typeof name !== "string" || name === "" || OTHER_PATTERN.test(name)) {
    throw unexpected("branch");
  }
  return /[*?]/u.test(name) ? { name, pattern: true } : { name };
}

/** The value, or null for an answer that will be the same next time. A rate limit or a transient error is thrown. */
async function readOrNull<T>(read: () => Promise<T>): Promise<T | null> {
  try {
    return await read();
  } catch (err) {
    const lasting = ["forbidden", "not_found", "validation"] as const;
    if (lasting.some((kind) => isHostError(err, kind))) return null;
    throw err;
  }
}

/**
 * Builds the read of the status checks a branch requires, from the branch
 * itself: the response states the branch protection in effect, to every
 * account that can read the repository.
 *
 * Each entry of `status_check_contexts` is a pattern that at least one status
 * must match. With status checks switched on and no entry, the forge wants
 * every status to pass, which is the pattern `*`.
 *
 * Invariant: "nothing is required" is returned only when the forge said so.
 * An answer that lacks a field or holds a pattern Hail cannot evaluate is
 * reported as unread.
 */
export function createRequiredChecks(context: GiteaContext): NonNullable<Checks["requiredFor"]> {
  const get = async (repo: RepoRef, path: string, what: string) =>
    asWire((await context.transport.request({ method: "GET", path, repo })).json, what);

  async function fromBranch(repo: RepoRef, branch: string): Promise<RequiredCheck[]> {
    const wire = await get(repo, repoPath(repo, `/branches/${encodeRef(branch)}`), "branch");
    const isProtected = optBool(wire, "protected");
    if (isProtected === false) return [];
    const enabled = optBool(wire, "enable_status_check");
    if (isProtected === undefined || enabled === undefined) throw unexpected("branch");
    if (!enabled) return [];
    const contexts = wire["status_check_contexts"] ?? null;
    // Go writes an empty list as null. A missing field is not an empty list.
    if (!("status_check_contexts" in wire)) throw unexpected("branch");
    if (contexts !== null && !Array.isArray(contexts)) throw unexpected("branch");
    if (contexts === null || contexts.length === 0) return [{ name: "*", pattern: true }];
    return contexts.map(requirement);
  }

  return async (repo, branch) => {
    assertOwnRepo(context, repo);
    const checks = await readOrNull(() => fromBranch(repo, branch));
    if (checks !== null) return { checks, unread: null };
    // An administrator can merge past the rules unless the protection says otherwise. For anyone else it is not known.
    const own = await readOrNull(() => get(repo, repoPath(repo), "repository"));
    const permissions = own === null ? undefined : optWire(own, "permissions");
    const admin = permissions !== undefined && optBool(permissions, "admin") === true;
    return { checks: [], unread: { parts: [PROTECTION], mayBypass: admin ? true : null } };
  };
}
