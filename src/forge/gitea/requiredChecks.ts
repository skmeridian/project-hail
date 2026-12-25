import { isHostError } from "../types.js";
import type { Checks, MergeTerms, RepoRef, RequiredCheck } from "../types.js";
import type { RulesLeftToHost, UnreadRules } from "../types.js";
import { assertOwnRepo, encodeRef, repoPath } from "./context.js";
import type { GiteaContext } from "./context.js";
import { asWire, optBool, optInt, optWire, unexpected } from "./wire.js";
import type { Wire } from "./wire.js";

/** The rules this adapter reads, and the token scope that reads them. */
const PROTECTION: UnreadRules = { rules: "branch protection", permission: "read:repository" };

/** Stands for what else a protection can ask for and the branch response does not show. */
const NOT_SHOWN = "branch protection, details not shown";

const NO_OTHER_TERMS: Omit<MergeTerms, "approvals"> = {
  ...{ extraForBotAuthor: false, codeOwners: false },
  ...{ methods: null, queue: false, signed: false },
};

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

/** What a protected branch asks for: its required checks and the number of approvals. */
interface Protection {
  readonly checks: RequiredCheck[];
  readonly approvals: number;
}

function requiredNames(wire: Wire): RequiredCheck[] {
  const enabled = optBool(wire, "enable_status_check");
  if (enabled === undefined) throw unexpected("branch");
  if (!enabled) return [];
  // Go writes an empty list as null. A missing field is not an empty list.
  if (!("status_check_contexts" in wire)) throw unexpected("branch");
  const contexts = wire["status_check_contexts"] ?? [];
  if (!Array.isArray(contexts)) throw unexpected("branch");
  return contexts.length === 0 ? [{ name: "*", pattern: true }] : contexts.map(requirement);
}

/** The protection stated in a branch response. Null: the branch is not protected. Pure. */
function protectionOf(wire: Wire): Protection | null {
  const isProtected = optBool(wire, "protected");
  if (isProtected === false) return null;
  const approvals = optInt(wire, "required_approvals");
  if (isProtected === undefined || approvals === undefined) throw unexpected("branch");
  return { checks: requiredNames(wire), approvals };
}

/**
 * Builds the read of what a branch requires, from the branch itself: the
 * response states the status checks and the approvals of the protection in
 * effect, to every account that can read the repository.
 *
 * Each entry of `status_check_contexts` is a pattern that at least one status
 * must match. With status checks switched on and no entry, the forge wants
 * every status to pass, which is the pattern `*`.
 *
 * Invariants:
 * - "Nothing is required" is returned only when the forge said so. An answer
 *   that lacks a field or holds a pattern Hail cannot evaluate is unread.
 * - A protected branch always has a rule in `leftToHost`: the protection can
 *   ask for more (signed commits, no rejected review, an up-to-date branch),
 *   and the response does not show it.
 * - The account is never reported as bound, because the forge never says so.
 */
export function createRequiredChecks(context: GiteaContext): NonNullable<Checks["requiredFor"]> {
  const get = async (repo: RepoRef, path: string, what: string) =>
    asWire((await context.transport.request({ method: "GET", path, repo })).json, what);

  /** An administrator may merge past a protection. For anyone else it is not known. */
  async function mayBypass(repo: RepoRef): Promise<true | null> {
    const own = await readOrNull(() => get(repo, repoPath(repo), "repository"));
    const permissions = own === null ? undefined : optWire(own, "permissions");
    return permissions !== undefined && optBool(permissions, "admin") === true ? true : null;
  }

  return async (repo, branch) => {
    assertOwnRepo(context, repo);
    const path = repoPath(repo, `/branches/${encodeRef(branch)}`);
    const read = await readOrNull(async () => ({
      protection: protectionOf(await get(repo, path, "branch")),
    }));
    if (read === null) {
      return { checks: [], unread: { parts: [PROTECTION], mayBypass: await mayBypass(repo) } };
    }
    const { protection } = read;
    if (protection === null) return { checks: [], unread: null };
    const { checks, approvals } = protection;
    const left: RulesLeftToHost = {
      rules: [NOT_SHOWN],
      terms: { ...NO_OTHER_TERMS, approvals },
      mayBypass: await mayBypass(repo),
      confirmable: false,
    };
    return { checks, unread: null, leftToHost: [left] };
  };
}
