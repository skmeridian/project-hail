import { isHostError } from "../types.js";
import type { RepoRef, RequiredCheck, RequiredChecks } from "../types.js";
import type { MergeMethod, MergeTerms, RulesLeftToHost } from "../types.js";
import type { UnevaluatedRule, UnreadRules } from "../types.js";
import { ownerAndName, repoPath } from "./api.js";
import type { GitHubApi } from "./api.js";
import {
  at,
  isRecord,
  optBool,
  optInt,
  optString,
  reqArray,
  reqBool,
  reqInt,
  reqString,
} from "./json.js";
import { seesMergeSettings } from "./readTokenReach.js";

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
  ...["required_deployments", "code_scanning", "code_quality", "code_coverage"],
  ...["license_compliance_scanning", "update"],
  ...["commit_message_pattern", "commit_author_email_pattern", "committer_email_pattern"],
  ...["file_path_restriction", "max_file_path_length"],
  ...["file_extension_restriction", "max_file_size"],
]);

/** The parameters of a `pull_request` rule Hail knows. Another one is a rule it cannot check. */
const REVIEW_PARAMETERS: ReadonlySet<string> = new Set([
  ...["required_approving_review_count", "require_code_owner_review", "allowed_merge_methods"],
  ...["required_reviewers", "require_extra_approval_for_unattributed_changes"],
  // Covered by counting only approvals of the current head that whoever pushed last did not give.
  ...["dismiss_stale_reviews_on_push", "require_last_push_approval"],
  // Covered by the gate's own condition that every thread is resolved.
  "required_review_thread_resolution",
  // About who may dismiss a review, not about a merge.
  "dismissal_restriction",
]);

const METHODS: readonly MergeMethod[] = ["squash", "merge", "rebase"];
/** What linear history allows. */
const LINEAR: readonly MergeMethod[] = ["squash", "rebase"];

const NO_TERMS: MergeTerms = {
  approvals: 0,
  extraForBotAuthor: false,
  codeOwners: false,
  methods: null,
  queue: false,
  signed: false,
};

/** Both terms at once: the strictest value of each. Pure. */
function strictest(a: MergeTerms, b: Partial<MergeTerms>): MergeTerms {
  const other = { ...NO_TERMS, ...b };
  const { methods } = a;
  return {
    approvals: Math.max(a.approvals, other.approvals),
    extraForBotAuthor: a.extraForBotAuthor || other.extraForBotAuthor,
    codeOwners: a.codeOwners || other.codeOwners,
    methods:
      methods === null
        ? other.methods
        : methods.filter((method) => other.methods?.includes(method) !== false),
    queue: a.queue || other.queue,
    ...(a.queueOnLast === true || other.queueOnLast === true ? { queueOnLast: true } : {}),
    signed: a.signed || other.signed,
  };
}

/** Whether the terms ask for anything. Pure. */
function asks(terms: MergeTerms | undefined): boolean {
  if (terms === undefined) return false;
  const { approvals, codeOwners, methods, queue, signed } = terms;
  return approvals > 0 || codeOwners || methods !== null || queue || signed;
}

/** Reads one `pull_request` rule: what Hail can check, and the names of what it cannot. Pure. */
function reviewTerms(rule: unknown): { terms: Partial<MergeTerms>; left: string[] } {
  const parameters = at(rule, "parameters");
  if (!isRecord(parameters)) return { terms: {}, left: ["pull_request"] };
  const left = Object.keys(parameters)
    .filter((name) => !REVIEW_PARAMETERS.has(name))
    .map((name) => `pull_request parameter ${name}`);
  const { required_reviewers: reviewers, allowed_merge_methods: allowed } = parameters;
  if (reviewers !== undefined && reviewers !== null) {
    const teams = reqArray(parameters, "required_reviewers", WHAT);
    if (teams.some((team) => reqInt(team, "minimum_approvals", WHAT) > 0)) {
      left.push("pull_request parameter required_reviewers");
    }
  }
  const methods =
    allowed === undefined || allowed === null
      ? null
      : reqArray(parameters, "allowed_merge_methods", WHAT);
  return {
    terms: {
      approvals: reqInt(parameters, "required_approving_review_count", WHAT),
      extraForBotAuthor:
        optBool(parameters, "require_extra_approval_for_unattributed_changes", WHAT) === true,
      codeOwners: reqBool(parameters, "require_code_owner_review", WHAT),
      methods: methods === null ? null : METHODS.filter((method) => methods.includes(method)),
    },
    left,
  };
}

/** Rule types that a merge of a pull request cannot break, whoever merges. */
const NOT_ABOUT_A_MERGE: ReadonlySet<string> = new Set([
  // Creating, deleting, renaming or force-pushing a ref; Hail does none of these to a base branch.
  ...["creation", "deletion", "non_fast_forward", "branch_name_pattern", "tag_name_pattern"],
  // Asks for a review and names no condition.
  "copilot_code_review",
  // Repository policies. Not in the reference of this call, but seen in its answers.
  ...["repository_create", "repository_delete", "repository_transfer", "repository_visibility"],
]);

const DETAILS_QUERY = `query($owner: String!, $name: String!, $ref: String!) {
  repository(owner: $owner, name: $name) {
    ref(qualifiedName: $ref) {
      refUpdateRule {
        requiredApprovingReviewCount requiresCodeOwnerReviews
        requiresLinearHistory requiresSignatures requiresConversationResolution viewerCanPush
      }
    }
  }
}`;

/** Stands for the rules when GitHub says that a branch is protected and does not show how. */
const CLASSIC_HIDDEN = "classic branch protection, details not shown";

/** The documented values of `current_user_can_bypass` that let the account past a ruleset. */
const PASSES: ReadonlySet<string> = new Set(["always", "pull_requests_only", "exempt"]);

/** What the active rules ask for, as far as Hail can tell. Pure. */
function readRules(rules: readonly unknown[]): {
  checks: RequiredCheck[];
  unevaluated: UnevaluatedRule[];
  /** What is active and Hail cannot check, once each. */
  left: string[];
  /** What Hail can check, over all rulesets. */
  terms: MergeTerms;
  /** Whether a ruleset asks for resolved conversations. */
  conversations: boolean;
  /** Every ruleset that contributed a rule; null stands for one without a usable id. */
  rulesets: (number | null)[];
} {
  const checks: RequiredCheck[] = [];
  const unevaluated: UnevaluatedRule[] = [];
  const left = new Set<string>();
  const rulesets = new Set<number | null>();
  let terms = NO_TERMS;
  let conversations = false;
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
    } else if (type === "pull_request") {
      const review = reviewTerms(rule);
      // Only a rule that says no asks for nothing.
      conversations ||= at(rule, "parameters.required_review_thread_resolution") !== false;
      terms = strictest(terms, review.terms);
      review.left.forEach((name) => left.add(name));
    } else if (type === "merge_queue") {
      // "Only merge non-failing pull requests" is switched off. For a warning only.
      const onLast = at(rule, "parameters.grouping_strategy") === "HEADGREEN";
      terms = strictest(terms, { queue: true, ...(onLast ? { queueOnLast: true } : {}) });
    } else if (type === "required_signatures") {
      terms = strictest(terms, { signed: true });
    } else if (type === "required_linear_history") {
      terms = strictest(terms, { methods: LINEAR });
    } else if (LEFT_TO_GITHUB.has(type)) {
      left.add(type);
    } else if (!NOT_ABOUT_A_MERGE.has(type)) {
      unevaluated.push({ kind: "unknown", name: type });
    }
  }
  return { checks, unevaluated, left: [...left], terms, conversations, rulesets: [...rulesets] };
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
 * Whether the credential Hail merges with is shown to have the permission to
 * write contents in `repo`. True only when GitHub shows it; false when it may
 * only read and when nothing tells.
 */
export type MayWriteContents = (repo: RepoRef) => Promise<boolean>;

/**
 * Builds the read of the checks GitHub requires for a base branch: classic
 * branch protection and rulesets, which GitHub enforces together.
 *
 * - Rulesets: "Get rules for a branch" (Metadata, read). It lists the active
 *   rules of every level and leaves out disabled and evaluating rulesets.
 * - Classic: "Get a branch" (Contents, read). Its `protection` member carries
 *   the required checks, and GraphQL `refUpdateRule` the rules beyond them.
 *   The dedicated protection endpoints need the
 *   Administration permission, which Hail does not ask for.
 *
 * Invariant: "nothing is required" is returned only when GitHub said so. A
 * part that was refused, is missing or has a surprising shape is named in
 * `unread`, a rule Hail read and cannot evaluate in `unevaluated`, and one it
 * leaves to GitHub in `leftToHost`; a rate limit or a transient error is thrown.
 *
 * @param mayWriteContents How an App finds it out. Default: from whether the
 *   writing credential is shown the merge settings, as fits a personal token.
 */
export function createRequiredChecks(
  api: GitHubApi,
  mayWriteContents: MayWriteContents = async (repo) =>
    seesMergeSettings(
      await api.json({ method: "GET", path: repoPath(repo), repo, asWriter: true }),
    ),
): (repo: RepoRef, branch: string) => Promise<RequiredChecks> {
  async function fromRulesets(
    repo: RepoRef,
    branch: string,
  ): Promise<ReturnType<typeof readRules>> {
    const path = `${repoPath(repo)}/rules/branches/${encodeURIComponent(branch)}`;
    return readRules(await api.paginate({ method: "GET", path, repo }));
  }

  async function fromClassic(
    repo: RepoRef,
    branch: string,
  ): Promise<{ checks: RequiredCheck[]; enabled: boolean }> {
    const path = `${repoPath(repo)}/branches/${encodeURIComponent(branch)}`;
    const answer = await api.json({ method: "GET", path, repo });
    if (!reqBool(answer, "protected", WHAT)) return { checks: [], enabled: false };
    // `protected` is also true for a branch only a ruleset covers; `enabled` is about classic protection.
    if (!reqBool(answer, "protection.enabled", WHAT)) return { checks: [], enabled: false };
    const required = "protection.required_status_checks";
    // Optional in the documented shape: a protection that requires no checks.
    if (at(answer, required) === undefined || at(answer, required) === null) {
      return { checks: [], enabled: true };
    }
    if (optString(answer, `${required}.enforcement_level`, WHAT) === "off") {
      return { checks: [], enabled: true };
    }
    const checks = reqArray(answer, `${required}.checks`, WHAT).map((check) =>
      entry(reqString(check, "context", WHAT), optInt(check, "app_id", WHAT)),
    );
    // `contexts` repeats the names. One that `checks` lacks is still required.
    const names = new Set(checks.map((check) => check.name));
    for (const context of reqArray(answer, `${required}.contexts`, WHAT)) {
      const name = reqString({ context }, "context", WHAT);
      if (!names.has(name)) checks.push({ name });
    }
    return { checks, enabled: true };
  }

  /**
   * What a "no" of `viewerCanPush` to the reading credential means. GitHub
   * says "Can the viewer push to the branch", and a credential that may only
   * read cannot, whatever the rules are. So the "no" counts only from a
   * credential that may write: the one that merges is asked for itself. It is
   * a query, which changes nothing, and no such credential is asked for where
   * GitHub does not show that it may write.
   *
   * Invariant: whatever stays open is `unknown`, never `open`.
   */
  async function pushRefused(
    repo: RepoRef,
    variables: Readonly<Record<string, unknown>>,
  ): Promise<"restricted" | "open" | "unknown"> {
    if ((await readOrNull(() => mayWriteContents(repo))) !== true) return "unknown";
    if (!api.readsApart) return "restricted";
    const mayPush = await readOrNull(async () => {
      const data = await api.graphql(DETAILS_QUERY, variables, { repo, asWriter: true });
      return reqBool(at(data, "repository.ref.refUpdateRule"), "viewerCanPush", WHAT);
    });
    if (mayPush === null) return "unknown";
    return mayPush ? "open" : "restricted";
  }

  /**
   * The rules of classic protection beyond its checks. `refUpdateRule` is
   * documented as viewable by non-admins. It does not show required
   * deployments, a locked branch, or how approvals are counted, and nothing
   * Hail may read says who can bypass the protection. No usable answer about
   * a protected branch is a rule of its own, never "no rules".
   */
  async function classicRules(
    repo: RepoRef,
    branch: string,
  ): Promise<{ rules: string[]; terms?: MergeTerms; conversations?: boolean; pushUnknown?: true }> {
    const variables = { ...ownerAndName(repo), ref: `refs/heads/${branch}` };
    const read = await readOrNull(async () => {
      const data = await api.graphql(DETAILS_QUERY, variables, { repo });
      const rule = at(data, "repository.ref.refUpdateRule");
      if (!isRecord(rule)) return null;
      const mayPush = reqBool(rule, "viewerCanPush", WHAT);
      const terms: MergeTerms = {
        ...NO_TERMS,
        approvals: optInt(rule, "requiredApprovingReviewCount", WHAT) ?? 0,
        codeOwners: reqBool(rule, "requiresCodeOwnerReviews", WHAT),
        methods: reqBool(rule, "requiresLinearHistory", WHAT) ? LINEAR : null,
        signed: reqBool(rule, "requiresSignatures", WHAT),
      };
      const conversations = reqBool(rule, "requiresConversationResolution", WHAT);
      return { mayPush, terms, conversations };
    });
    if (read === null) return { rules: [CLASSIC_HIDDEN] };
    const push = read.mayPush ? "open" : await pushRefused(repo, variables);
    return {
      rules: push === "restricted" ? ["restricted pushes"] : [],
      terms: read.terms,
      conversations: read.conversations,
      ...(push === "unknown" ? { pushUnknown: true } : {}),
    };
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
    const leftToHost: RulesLeftToHost[] = [];
    let pushUnknown = false;
    if (rulesets !== null && (rulesets.left.length > 0 || asks(rulesets.terms))) {
      const bypass = await mayBypassRulesets(repo, rulesets.rulesets);
      const { left: rules, terms } = rulesets;
      leftToHost.push({ rules, terms, mayBypass: bypass, confirmable: true });
    }
    // What each source says about conversations; undefined where it could not be read.
    const conversations = [rulesets?.conversations, classic === null ? undefined : false];
    if (classic?.enabled === true) {
      const read = await classicRules(repo, branch);
      const { conversations: asked, pushUnknown: unknown, ...beyond } = read;
      conversations[1] = asked;
      pushUnknown = unknown === true;
      if (beyond.rules.length > 0 || asks(beyond.terms)) {
        leftToHost.push({ ...beyond, mayBypass: await mayBypass(repo), confirmable: false });
      }
    }
    return {
      checks: [...(classic?.checks ?? []), ...(rulesets?.checks ?? [])],
      unread: parts.length === 0 ? null : { parts, mayBypass: await mayBypass(repo) },
      unevaluated: rulesets?.unevaluated ?? [],
      leftToHost,
      ...(conversations.includes(true)
        ? { conversations: true }
        : conversations.includes(undefined)
          ? {}
          : { conversations: false }),
      ...(pushUnknown ? { pushUnknown } : {}),
    };
  };
}
