import { isHostError } from "../types.js";
import type { RepoRef, RequiredCheck, RequiredChecks } from "../types.js";
import type { UnevaluatedRule, UnreadRules } from "../types.js";
import { repoPath } from "./api.js";
import type { GitHubApi } from "./api.js";
import { at, optBool, optInt, optString, reqArray, reqBool, reqInt, reqString } from "./json.js";

const WHAT = "GitHub response";

/** The two places GitHub keeps required checks, and the permission that reads each. */
const CLASSIC: UnreadRules = { rules: "classic branch protection", permission: "Contents: read" };
const RULESETS: UnreadRules = { rules: "rulesets", permission: "Metadata: read" };

/**
 * Rule types that hold back a merge and that Hail does not check. GitHub
 * enforces them only for an account that cannot bypass the ruleset, so they
 * are reported in `leftToHost`. A type that is in neither list is unknown.
 */
const LEFT_TO_GITHUB: ReadonlySet<string> = new Set([
  ...["pull_request", "merge_queue", "required_linear_history", "required_signatures"],
  ...["required_deployments", "code_scanning", "code_quality", "code_coverage"],
  ...["license_compliance_scanning", "update"],
  ...["commit_message_pattern", "commit_author_email_pattern", "committer_email_pattern"],
  ...["file_path_restriction", "max_file_path_length"],
  ...["file_extension_restriction", "max_file_size"],
]);

/** Rule types that a merge of a pull request cannot break, whoever merges. */
const NOT_ABOUT_A_MERGE: ReadonlySet<string> = new Set([
  // Creating, deleting, renaming or force-pushing a ref; Hail does none of these to a base branch.
  ...["creation", "deletion", "non_fast_forward", "branch_name_pattern", "tag_name_pattern"],
  // Asks for a review and names no condition.
  "copilot_code_review",
  // Repository policies. Not in the reference of this call, but seen in its answers.
  ...["repository_create", "repository_delete", "repository_transfer", "repository_visibility"],
]);

/** The documented values of `current_user_can_bypass` that let the account past a ruleset. */
const PASSES: ReadonlySet<string> = new Set(["always", "pull_requests_only", "exempt"]);

/** What the active rules ask for, as far as Hail can tell. Pure. */
function readRules(rules: readonly unknown[]): {
  checks: RequiredCheck[];
  unevaluated: UnevaluatedRule[];
  /** The types in `LEFT_TO_GITHUB` that are active, once each. */
  left: string[];
  /** Every ruleset that contributed a rule; null stands for one without a usable id. */
  rulesets: (number | null)[];
} {
  const checks: RequiredCheck[] = [];
  const unevaluated: UnevaluatedRule[] = [];
  const left = new Set<string>();
  const rulesets = new Set<number | null>();
  for (const rule of rules) {
    const type = reqString(rule, "type", WHAT);
    const id = at(rule, "ruleset_id");
    rulesets.add(typeof id === "number" && Number.isSafeInteger(id) ? id : null);
    if (type === "required_status_checks") {
      for (const check of reqArray(rule, "parameters.required_status_checks", WHAT)) {
        const app = optInt(check, "integration_id", WHAT);
        checks.push(entry(reqString(check, "context", WHAT), app));
      }
    } else if (type === "workflows") {
      for (const workflow of reqArray(rule, "parameters.workflows", WHAT)) {
        const repository = String(reqInt(workflow, "repository_id", WHAT));
        const name = `${reqString(workflow, "path", WHAT)} in repository ${repository}`;
        unevaluated.push({ kind: "workflow", name });
      }
    } else if (LEFT_TO_GITHUB.has(type)) {
      left.add(type);
    } else if (!NOT_ABOUT_A_MERGE.has(type)) {
      unevaluated.push({ kind: "unknown", name: type });
    }
  }
  return { checks, unevaluated, left: [...left], rulesets: [...rulesets] };
}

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
 * `unread`, a rule Hail read and cannot evaluate in `unevaluated`, and one it
 * leaves to GitHub in `leftToHost`; a rate limit or a transient error is thrown.
 */
export function createRequiredChecks(
  api: GitHubApi,
): (repo: RepoRef, branch: string) => Promise<RequiredChecks> {
  async function fromRulesets(
    repo: RepoRef,
    branch: string,
  ): Promise<ReturnType<typeof readRules>> {
    const path = `${repoPath(repo)}/rules/branches/${encodeURIComponent(branch)}`;
    return readRules(await api.paginate({ method: "GET", path, repo }));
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

  /**
   * False only when GitHub answers `never` for every one of `rulesets`: this
   * account cannot bypass any of them. True for a documented value that lets
   * it past, null for everything else (refused, no such field, a new value).
   *
   * "Get a repository ruleset" needs Metadata (read), as the rules do, and
   * answers rulesets of the organization too. Read anew every time: a bypass
   * list can change between two merges.
   */
  async function mayBypassRulesets(
    repo: RepoRef,
    rulesets: readonly (number | null)[],
  ): Promise<boolean | null> {
    const stated: (string | null | undefined)[] = [];
    for (const id of rulesets) {
      if (id === null) return null;
      const path = `${repoPath(repo)}/rulesets/${String(id)}`;
      const field = "current_user_can_bypass";
      stated.push(
        await readOrNull(async () =>
          optString(await api.json({ method: "GET", path, repo }), field, WHAT),
        ),
      );
    }
    if (stated.some((value) => value !== undefined && value !== null && PASSES.has(value))) {
      return true;
    }
    return stated.length > 0 && stated.every((value) => value === "never") ? false : null;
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
    const left = rulesets?.left ?? [];
    return {
      checks: [...(classic ?? []), ...(rulesets?.checks ?? [])],
      unread: parts.length === 0 ? null : { parts, mayBypass: await mayBypass(repo) },
      unevaluated: rulesets?.unevaluated ?? [],
      leftToHost:
        left.length === 0
          ? null
          : { rules: left, mayBypass: await mayBypassRulesets(repo, rulesets?.rulesets ?? []) },
    };
  };
}
