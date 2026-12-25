import { isHostError } from "../types.js";
import type { RepoRef, RequiredCheck, RequiredChecks, UnreadRules } from "../types.js";
import { repoPath } from "./api.js";
import type { GitHubApi } from "./api.js";
import { at, optBool, optInt, optString, reqArray, reqBool, reqString } from "./json.js";

const WHAT = "GitHub response";

/** The two places GitHub keeps required checks, and the permission that reads each. */
const CLASSIC: UnreadRules = { rules: "classic branch protection", permission: "Contents: read" };
const RULESETS: UnreadRules = { rules: "rulesets", permission: "Metadata: read" };

/**
 * One entry of GitHub's required checks. `app` is the App that must report
 * the check; absent, null or not positive means "any source".
 */
function entry(name: string, app: number | undefined): RequiredCheck {
  return app === undefined || app <= 0 ? { name } : { name, sourceId: `app:${String(app)}` };
}

/** The value, or null for an answer that will be the same next time. A rate limit or a transient error is thrown. */
async function readOrNull<T>(read: () => Promise<T>): Promise<T | null> {
  try {
    return await read();
  } catch (err) {
    const lasting = ["forbidden", "not_found", "validation", "truncated"] as const;
    if (lasting.some((kind) => isHostError(err, kind))) return null;
    throw err;
  }
}

/**
 * Builds the read of the checks GitHub requires for a base branch: classic
 * branch protection and rulesets, which GitHub enforces together.
 *
 * - Rulesets: "Get rules for a branch" (Metadata, read). It lists the active
 *   rules of every level and leaves out disabled and evaluating rulesets.
 * - Classic: "Get a branch" (Contents, read). Its `protection` member carries
 *   the required checks. The dedicated protection endpoints need the
 *   Administration permission, which Hail does not ask for.
 *
 * Invariant: "nothing is required" is returned only when GitHub said so. A
 * part that was refused, is missing or has a surprising shape is named in
 * `unread`; a rate limit or a transient error is thrown.
 */
export function createRequiredChecks(
  api: GitHubApi,
): (repo: RepoRef, branch: string) => Promise<RequiredChecks> {
  async function fromRulesets(repo: RepoRef, branch: string): Promise<RequiredCheck[]> {
    const path = `${repoPath(repo)}/rules/branches/${encodeURIComponent(branch)}`;
    const rules = await api.paginate({ method: "GET", path, repo });
    return rules
      .filter((rule) => reqString(rule, "type", WHAT) === "required_status_checks")
      .flatMap((rule) => reqArray(rule, "parameters.required_status_checks", WHAT))
      .map((check) =>
        entry(reqString(check, "context", WHAT), optInt(check, "integration_id", WHAT)),
      );
  }

  async function fromClassic(repo: RepoRef, branch: string): Promise<RequiredCheck[]> {
    const path = `${repoPath(repo)}/branches/${encodeURIComponent(branch)}`;
    const answer = await api.json({ method: "GET", path, repo });
    if (!reqBool(answer, "protected", WHAT)) return [];
    // `protected` is also true for a branch only a ruleset covers; `enabled` is about classic protection.
    if (!reqBool(answer, "protection.enabled", WHAT)) return [];
    const required = "protection.required_status_checks";
    // Optional in the documented shape: a protection that requires no checks.
    if (at(answer, required) === undefined || at(answer, required) === null) return [];
    if (optString(answer, `${required}.enforcement_level`, WHAT) === "off") return [];
    const checks = reqArray(answer, `${required}.checks`, WHAT).map((check) =>
      entry(reqString(check, "context", WHAT), optInt(check, "app_id", WHAT)),
    );
    // `contexts` repeats the names. One that `checks` lacks is still required.
    const names = new Set(checks.map((check) => check.name));
    for (const context of reqArray(answer, `${required}.contexts`, WHAT)) {
      const name = reqString({ context }, "context", WHAT);
      if (!names.has(name)) checks.push({ name });
    }
    return checks;
  }

  /**
   * True when the account administers the repository: GitHub does not apply
   * branch protection to administrators by default. Null otherwise, never
   * false: a custom role or a ruleset's bypass list can allow it too. A
   * ruleset read by id states it (`current_user_can_bypass`), but the ids
   * come with the rules, which are what could not be read, and classic
   * protection has no such statement.
   */
  async function mayBypass(repo: RepoRef): Promise<true | null> {
    const answer = await readOrNull(async () =>
      optBool(
        await api.json({ method: "GET", path: repoPath(repo), repo }),
        "permissions.admin",
        WHAT,
      ),
    );
    return answer === true ? true : null;
  }

  return async (repo, branch) => {
    const [classic, rulesets] = await Promise.all([
      readOrNull(() => fromClassic(repo, branch)),
      readOrNull(() => fromRulesets(repo, branch)),
    ]);
    const parts = [
      ...(classic === null ? [CLASSIC] : []),
      ...(rulesets === null ? [RULESETS] : []),
    ];
    return {
      checks: [...(classic ?? []), ...(rulesets ?? [])],
      unread: parts.length === 0 ? null : { parts, mayBypass: await mayBypass(repo) },
    };
  };
}
