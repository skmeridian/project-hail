import type { ApprovalRecord, ChangedFile, PullRequest } from "../../src/forge/types.js";
import { readable } from "../../src/pipeline/types.js";
import type { ApproverRole, GatePredicate, PrSnapshot } from "../../src/pipeline/types.js";
import type { LoadedPolicy, PolicyDefinition } from "../../src/policy/index.js";

/** An invented head commit. */
export const HEAD = "a".repeat(40);

const ref = { repo: { forgeId: "main", slug: "octo-org/widgets" }, number: 7 };

const pr: PullRequest = {
  ref,
  hostId: "pr-7",
  state: "open",
  draft: false,
  title: "Add a widget",
  body: "",
  author: { login: "alice" },
  headBranch: "feature/widget",
  headSha: HEAD,
  headIsFork: false,
  baseBranch: "main",
  labels: ["bot"],
  requestedReviewers: [],
  updatedAt: "2026-01-01T00:00:00Z",
  url: "https://forge.example/octo-org/widgets/pull/7",
};

/** A fully readable snapshot of an opted-in pull request; `overrides` replaces whole fields. */
export function snapshot(overrides: Partial<PrSnapshot> = {}): PrSnapshot {
  return {
    ref,
    threadKey: "octo-org/widgets#7",
    takenAt: new Date(0),
    pr: readable(pr),
    labels: readable(["bot"]),
    consent: readable({ granted: true, authorTrusted: true }),
    bodyTrust: readable({
      trusted: false,
      lastEditor: null,
      specLines: [],
      holds: [],
      requiredEvidence: [],
    }),
    approval: readable({ state: "none", approvers: [] }),
    changeRequests: readable({
      ...{ standing: [], uncounted: [], clearTag: "bot:clear-review", fixTag: "bot:fix" },
      startsFixer: false,
    }),
    approverRoles: readable([]),
    mergeability: readable({ conflicts: "none" }),
    checks: readable([]),
    threads: readable([]),
    activity: readable({
      head: HEAD,
      comments: [],
      reviews: [],
      threads: [],
      checks: [],
      requestedReviewers: [],
    }),
    internalVerdict: readable(null),
    externalVerdict: readable(null),
    budgets: readable([]),
    ...overrides,
  };
}

/** Changed files with the given paths, all `modified`. */
export function files(...paths: string[]): ChangedFile[] {
  return paths.map((path) => ({ path, status: "modified" }));
}

/** An approval record by `login`, whose account id is `u-<login>`, at `commit`. */
export function approvalBy(login: string, commit?: string, isBot?: boolean): ApprovalRecord {
  return {
    approver: { login, id: `u-${login}`, ...(isBot === undefined ? {} : { isBot }) },
    state: "approved",
    at: "2026-01-01T00:00:00Z",
    ...(commit === undefined ? {} : { commit }),
  };
}

/** The role read for each of these accounts of {@link approvalBy}: they may approve a merge, unless said otherwise. */
export function rolesOf(
  logins: readonly string[],
  mayApprove: ApproverRole["mayApprove"] = "yes",
): ApproverRole[] {
  return logins.map((login) => ({ accountId: `u-${login}`, mayApprove }));
}

/** Wraps a definition as if the loader had loaded it. */
export function loaded(definition: PolicyDefinition): LoadedPolicy {
  return { name: definition.name, source: `./${definition.name}.mjs`, definition };
}

/** Stand-ins for the built-in invariant predicates: consent and hold. */
export const builtIns: readonly GatePredicate[] = [
  {
    id: "consent",
    inputs: ["consent"],
    onUnreadable: "refuse",
    onFail: "skip",
    recheckAtMerge: true,
    check: (s) =>
      s.consent.ok && s.consent.value.granted
        ? "pass"
        : { predicate: "consent", reason: "no-consent", message: "Not opted in.", stop: "skip" },
  },
  {
    id: "hold",
    inputs: ["bodyTrust"],
    onUnreadable: "refuse",
    onFail: "refuse",
    recheckAtMerge: true,
    check: (s) =>
      s.bodyTrust.ok && s.bodyTrust.value.holds.length === 0
        ? "pass"
        : { predicate: "hold", reason: "hold", message: "A hold is set.", stop: "refuse" },
  },
];

/** Evaluates predicates the way the contract describes: in order, unreadable inputs never reach `check`, first blocker decides. */
export function firstBlocker(predicates: readonly GatePredicate[], s: PrSnapshot): string | null {
  for (const predicate of predicates) {
    if (predicate.inputs.some((field) => !s[field].ok)) {
      if (predicate.onUnreadable === "pass") continue;
      return `${predicate.id}:unreadable`;
    }
    const result = predicate.check(s, undefined);
    if (result !== "pass") return `${result.predicate}:${result.reason}`;
  }
  return null;
}
