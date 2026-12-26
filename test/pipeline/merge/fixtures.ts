import { NO_HOST_RULES } from "../../../src/pipeline/gate/index.js";
import type { ChecksInput, GateInputs } from "../../../src/pipeline/gate/index.js";
import { gateForMerge, readEligibility } from "../../../src/pipeline/merge/index.js";
import type {
  Eligibility,
  MergeCapabilities,
  MergeConfig,
  MergeFacts,
  MergePrFacts,
} from "../../../src/pipeline/merge/index.js";
import type { GateResult, PrSnapshot, Readable } from "../../../src/pipeline/types.js";
import type { ReviewThread } from "../../../src/forge/types/domain.js";
import { ALICE_ID, passingInputs, passingSnapshot } from "../gate/fixtures.js";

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
  headSha: HEAD,
  headBranch: "feature/faster-widgets",
  baseBranch: "main",
  headIsFork: false,
};

export function checks(verdict: ChecksInput["verdict"], head: string = HEAD): ChecksInput {
  return { verdict, head, hostRules: NO_HOST_RULES };
}

/** One real review thread: resolved and answered unless a test says otherwise. */
export function thread(over: Partial<ReviewThread> = {}): ReviewThread {
  return {
    id: "T1",
    resolved: true,
    path: "src/widgets/cache.ts",
    line: 1,
    author: { login: "bob" },
    body: "Please look at this.",
    createdAt: null,
    replies: [{ author: { login: "alice", id: ALICE_ID }, body: "Done.", published: true }],
    ...over,
  };
}

type Snapshot<K extends keyof PrSnapshot> = PrSnapshot[K];

/**
 * What a test says about a pull request. The merge-specific facts are handed
 * to `planMerge` as they are; everything else is what the gate reads, and
 * reaches `planMerge` only as the gate's result (see {@link factsFor}).
 */
export interface Scenario extends Omit<MergeFacts, "eligibility" | "pr"> {
  /** Seen by the gate (state, draft, head) and by the merge (branches, queue flags). */
  readonly pr: Readable<MergePrFacts & { readonly draft?: boolean }>;
  readonly consent: Snapshot<"consent">;
  readonly holds: Readable<readonly string[]>;
  readonly review: Readable<{
    readonly verdict: "pass" | "changes";
    readonly headSha: string;
  } | null>;
  readonly external: Snapshot<"externalVerdict">;
  /** The review threads themselves, as the forge returns them. */
  readonly threads: Snapshot<"threads">;
  readonly checks: ChecksInput;
  readonly security: Readable<{
    readonly headSha: string;
    readonly secretsClean: boolean;
    readonly vulnsWithinPolicy: boolean;
  }>;
  readonly mergeability: Snapshot<"mergeability">;
  readonly budget: { readonly stopped: boolean };
}

/** A scenario under which the gate passes and every merge condition holds. */
export const GOOD: Scenario = {
  threadKey: THREAD,
  expectedHead: HEAD,
  consent: ok({ granted: true, authorTrusted: true }),
  killSwitch: ok(false),
  pr: ok(PR),
  holds: ok([]),
  review: ok({ verdict: "pass", headSha: HEAD }),
  external: ok(null),
  threads: ok([thread()]),
  checks: checks("green"),
  security: ok({ headSha: HEAD, secretsClean: true, vulnsWithinPolicy: true }),
  mergeability: ok({ conflicts: "none", behindBase: false }),
  headSince: new Date(NOW.getTime() - 60_000),
  budget: { stopped: false },
  queueFailure: ok(null),
  branchUse: ok({ isDefault: false, openInto: 0, openFrom: 0 }),
  title: ok({ text: "Make widgets faster", trusted: true }),
};

function map<T, U>(read: Readable<T>, f: (value: T) => U): Readable<U> {
  return read.ok ? ok(f(read.value)) : read;
}

/** What the gate reads for a scenario: a snapshot taken at {@link NOW} and the other modules' results. */
export function gateFacts(s: Scenario): { snapshot: PrSnapshot; inputs: GateInputs } {
  const base = passingSnapshot();
  if (!base.pr.ok || !base.bodyTrust.ok || !base.internalVerdict.ok) throw new Error("fixture");
  const basePr = base.pr.value;
  const baseTrust = base.bodyTrust.value;
  const baseVerdict = base.internalVerdict.value;
  if (baseVerdict === null) throw new Error("fixture");
  const scan = (clean: (v: { secretsClean: boolean; vulnsWithinPolicy: boolean }) => boolean) =>
    s.security.ok
      ? {
          head: s.security.value.headSha,
          outcome: clean(s.security.value) ? ("clean" as const) : ("blocked" as const),
        }
      : { head: HEAD, outcome: "unreadable" as const };
  const snapshot = passingSnapshot({
    takenAt: NOW,
    pr: map(s.pr, (pr) => ({
      ...basePr,
      state: pr.state,
      draft: pr.draft ?? false,
      headSha: pr.headSha,
      headBranch: pr.headBranch,
      baseBranch: pr.baseBranch,
      headIsFork: pr.headIsFork,
    })),
    consent: s.consent,
    bodyTrust: map(s.holds, (holds) => ({ ...baseTrust, holds })),
    internalVerdict: map(s.review, (review) =>
      review === null ? null : { ...baseVerdict, verdict: review.verdict, headSha: review.headSha },
    ),
    externalVerdict: s.external,
    threads: s.threads,
    mergeability: s.mergeability,
  });
  const inputs = passingInputs({
    checks: s.checks,
    secrets: scan((v) => v.secretsClean),
    vulnerabilities: scan((v) => v.vulnsWithinPolicy),
    budget: s.budget,
    headSince: s.headSince,
  });
  return { snapshot, inputs };
}

/** The gate's own answer for a scenario: the real gate, built from the merge policy, asked for the expected head. */
export function eligibilityFor(s: Scenario, config: MergeConfig): Eligibility {
  const { snapshot, inputs } = gateFacts(s);
  return readEligibility(gateForMerge(config), snapshot, inputs, s.expectedHead);
}

/** {@link eligibilityFor}, as the bare gate result. */
export function gateResult(s: Scenario, config: MergeConfig): GateResult {
  return eligibilityFor(s, config).result;
}

/** The facts `planMerge` receives for a scenario: the merge-specific ones and the gate's result. */
export function factsFor(s: Scenario, config: MergeConfig): MergeFacts {
  return {
    threadKey: s.threadKey,
    expectedHead: s.expectedHead,
    eligibility: eligibilityFor(s, config),
    killSwitch: s.killSwitch,
    pr: s.pr,
    headSince: s.headSince,
    queueFailure: s.queueFailure,
    branchUse: s.branchUse,
    title: s.title,
  };
}

export const CONFIG: MergeConfig = {
  mode: "direct",
  strategy: "squash",
  deleteBranch: true,
  protectedBranches: ["main", "release/*"],
  baseBranches: [],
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
  retryTag: "bot:retry",
};

/** {@link CONFIG} for a repository with an external reviewer chain. */
export const WITH_EXTERNAL: Partial<MergeConfig> = { externalReviewRequired: true };
export const TRANSIENT = { ok: false, why: "transient" } as const;
/** {@link TRANSIENT} for a snapshot field, whose contract type has no transient member yet. */
export const SNAPSHOT_TRANSIENT = TRANSIENT as unknown as Readable<never>;

export const CAPS: MergeCapabilities = {
  strategies: ["squash", "merge", "rebase"],
  autoMerge: true,
  mergeQueue: true,
  headGuard: "native",
};
