import type { ChecksVerdict } from "../../../src/pipeline/checks/index.js";
import type {
  MergeCapabilities,
  MergeConfig,
  MergeFacts,
  MergePrFacts,
} from "../../../src/pipeline/merge/index.js";
import type { Readable } from "../../../src/pipeline/types.js";

/** Invented values. */
export const HEAD = "a".repeat(40);
export const OTHER_HEAD = "b".repeat(40);
export const THREAD = "octo-org/widgets#7";
export const NOW = new Date("2026-03-04T12:00:00Z"); // a Wednesday

export function ok<T>(value: T): Readable<T> {
  return { ok: true, value };
}
export const UNREADABLE: Readable<never> = { ok: false, why: "unreadable" };
export const RATE_LIMITED: Readable<never> = { ok: false, why: "rate-limited" };

export const PR: MergePrFacts = {
  number: 7,
  state: "open",
  draft: false,
  headSha: HEAD,
  headBranch: "feature/faster-widgets",
  baseBranch: "main",
  headIsFork: false,
};

export function checks(verdict: ChecksVerdict["verdict"], head: string = HEAD): ChecksVerdict {
  const one = [{ name: "build", state: "failure" as const }];
  return {
    verdict,
    head,
    reason: `checks-${verdict}`,
    checks: [],
    failing: verdict === "red" ? one : [],
    waiting: [],
    absent: [],
  };
}

/** Facts under which every precondition holds. */
export const GOOD: MergeFacts = {
  threadKey: THREAD,
  expectedHead: HEAD,
  consent: ok({ granted: true, authorTrusted: true }),
  killSwitch: ok(false),
  pr: ok(PR),
  holds: ok([]),
  review: ok({ verdict: "pass", headSha: HEAD }),
  external: ok(null),
  unresolvedThreads: ok(0),
  checks: checks("green"),
  security: ok({ headSha: HEAD, secretsClean: true, vulnsWithinPolicy: true }),
  mergeability: ok({ conflicts: "none", behindBase: false }),
  headSince: new Date(NOW.getTime() - 60_000),
  budget: ok({ stopped: false }),
  queueFailure: ok(null),
  openPrsTargetingHead: ok(0),
  title: ok({ text: "Make widgets faster", trusted: true }),
};

export const CONFIG: MergeConfig = {
  mode: "direct",
  strategy: "squash",
  deleteBranch: true,
  protectedBranches: ["main", "release/*"],
  titleTemplate: "{title} (#{number})",
  bodyTemplate: "Reviewed at {short_head}.",
  trailers: [],
  sync: { policy: "merge-base", requireUpToDate: false },
  windows: [],
  freezes: [],
  mergeabilityWaitMs: 10 * 60_000,
  queueStuckAfterMs: 60 * 60_000,
  checksWaitMs: 30 * 60_000,
  externalWaitMs: 2 * 60 * 60_000,
  externalReviewRequired: false,
};

/** {@link CONFIG} for a repository with an external reviewer chain. */
export const WITH_EXTERNAL: Partial<MergeConfig> = { externalReviewRequired: true };
export const TRANSIENT = { ok: false, why: "transient" } as const;

export const CAPS: MergeCapabilities = {
  strategies: ["squash", "merge", "rebase"],
  autoMerge: true,
  mergeQueue: true,
  headGuard: "native",
};
