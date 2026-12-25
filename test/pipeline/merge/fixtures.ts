import { DEFAULT_GATE_CONFIG, universalGate } from "../../../src/pipeline/gate/index.js";
import type { ChecksInput } from "../../../src/pipeline/gate/index.js";
import { gateConfigForMerge } from "../../../src/pipeline/merge/index.js";
import type {
  MergeCapabilities,
  MergeConfig,
  MergeFacts,
  MergePrFacts,
} from "../../../src/pipeline/merge/index.js";
import type { GateResult, PrSnapshot, Readable } from "../../../src/pipeline/types.js";
import { passingInputs, passingSnapshot } from "../gate/fixtures.js";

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
  return { verdict, head };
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
  readonly unresolvedThreads: Readable<number>;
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
  unresolvedThreads: ok(0),
  checks: checks("green"),
  security: ok({ headSha: HEAD, secretsClean: true, vulnsWithinPolicy: true }),
  mergeability: ok({ conflicts: "none", behindBase: false }),
  headSince: new Date(NOW.getTime() - 60_000),
  budget: { stopped: false },
  queueFailure: ok(null),
  openPrsTargetingHead: ok(0),
  title: ok({ text: "Make widgets faster", trusted: true }),
};

function map<T, U>(read: Readable<T>, f: (value: T) => U): Readable<U> {
  return read.ok ? ok(f(read.value)) : read;
}

/** The gate's answer for a scenario: the real `universalGate`, configured from the merge policy. */
export function gateResult(s: Scenario, config: MergeConfig): GateResult {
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
    threads: map(s.unresolvedThreads, (count) =>
      Array.from({ length: count }, (_, i) => ({
        id: `T${String(i)}`,
        resolved: false,
        path: "src/widgets/cache.ts",
        line: 1,
        author: { login: "bob" },
        body: "Please look at this.",
        createdAt: null,
        replies: [{ author: { login: "alice" }, body: "Done.", published: true }],
      })),
    ),
    mergeability: s.mergeability,
  });
  const inputs = passingInputs({
    checks: s.checks,
    secrets: scan((v) => v.secretsClean),
    vulnerabilities: scan((v) => v.vulnsWithinPolicy),
    budget: s.budget,
  });
  // A scenario that says something about the external verdict has a reviewer chain configured.
  const chain = !(s.external.ok && s.external.value === null);
  const gateConfig = { ...DEFAULT_GATE_CONFIG, externalReviewRequired: chain };
  return universalGate(inputs, gateConfigForMerge(config, gateConfig))(snapshot);
}

/** The facts `planMerge` receives for a scenario: the merge-specific ones and the gate's result. */
export function factsFor(s: Scenario, config: MergeConfig): MergeFacts {
  return {
    threadKey: s.threadKey,
    expectedHead: s.expectedHead,
    eligibility: gateResult(s, config),
    killSwitch: s.killSwitch,
    pr: s.pr,
    headSince: s.headSince,
    queueFailure: s.queueFailure,
    openPrsTargetingHead: s.openPrsTargetingHead,
    title: s.title,
  };
}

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
};

export const CAPS: MergeCapabilities = {
  strategies: ["squash", "merge", "rebase"],
  autoMerge: true,
  mergeQueue: true,
  headGuard: "native",
};
