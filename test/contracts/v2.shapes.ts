/**
 * Compile-time checks of the second contract revision. Nothing here runs:
 * `pnpm typecheck` compiles this file, and it stops compiling when a contract
 * loses a field, a parameter or a union member that callers rely on.
 *
 * These used to be runtime tests that asserted on literals they had just
 * built, which can never fail. Behaviour is tested where an implementation
 * exists: the job store conformance suite (`test/core/jobStoreConformance.ts`)
 * and the unit tests of each module.
 */
import type {
  BudgetLedger,
  EffectLedger,
  EffectRecord,
  EffectStore,
  JobStore,
  Lease,
  NewJob,
  OnceOptions,
  OnceResult,
  ResourceKind,
  SupersedeGuard,
  TwoPhaseResourceTracker,
  VerdictLog,
  VerdictRecord,
  WaitRecord,
  WaitStore,
  WaitTrigger,
} from "../../src/core/types.js";
import type {
  Disposition,
  FixClaimCheck,
  FixResult,
  PushRefusal,
  ThreadStanding,
} from "../../src/pipeline/types.js";
import type { RunRequest, RunResult } from "../../src/runners/types.js";

/** A store written against contract v1 (fewer parameters) still satisfies the widened interfaces. */
export const v1EffectStore: EffectStore = {
  once: async (_thread, _kind, _key, fn) => ({ ran: true, value: await fn() }),
  has: () => Promise.resolve(false),
  record: () => Promise.resolve(true),
};

/** `once` reports a skipped effect with its state, and a lost lease, without a value. */
export const onceResults: readonly OnceResult<number>[] = [
  { ran: true, value: 1 },
  { ran: false, state: "attempted" },
  { ran: false, leaseLost: true },
];

/** An effect is fenced by the full lease, token included. */
export const fencedOnce = (lease: Lease, head: string): OnceOptions<number> => ({ lease, head });

/** `finish` takes its follow-ups; `supersede` takes the guard with the lease token. */
export type FinishParameters =
  Parameters<JobStore["finish"]> extends [Lease, unknown, (readonly NewJob[] | undefined)?]
    ? true
    : never;
export const finishTakesFollowUps: FinishParameters = true;
export const supersedeGuard: Required<SupersedeGuard> = {
  attempt: 1,
  token: "t-1",
  workerId: "host-a:1:1",
};

/** A wait carries its expiry action and an optional follow-up. */
export const waitOptions: Parameters<WaitStore["wait"]>[5] = {
  onExpiry: "notice",
  followUp: { kind: "run.merge", payload: { pr: 7 } },
};
export const newTriggers: readonly WaitTrigger[] = ["command", "ruling"];
export const waitRow: Pick<WaitRecord, "expiresAt" | "onExpiry"> = {
  expiresAt: new Date(1),
  onExpiry: "notice",
};

/** Effect rows have a state and a head; the ledger can reserve, release and clear by head. */
export const effectRow: Pick<EffectRecord, "state" | "head"> = { state: "attempted", head: "h" };
export type LedgerMethods = keyof Pick<
  EffectLedger,
  | "reserve"
  | "markAttempted"
  | "markLeaving"
  | "takeBackNeverLeft"
  | "confirm"
  | "release"
  | "clearHead"
>;

/** The verdict log is append-only with a sequence and provenance. */
export type VerdictProvenance = Pick<
  VerdictRecord,
  | "seq"
  | "carriedFrom"
  | "anchorHead"
  | "runner"
  | "model"
  | "effort"
  | "promptVersion"
  | "specLines"
  | "coverage"
>;
export type VerdictHistory = VerdictLog["history"];

export const newResourceKinds: readonly ResourceKind[] = [
  "git-lock",
  "credential-file",
  "pending-review",
  "job-home",
];

/** A run carries the head and base it was planned on and where its result goes. */
export type PlannedRun = Pick<RunRequest, "headSha" | "baseSha" | "resultPath">;
export type EchoedRun = Pick<RunResult, "headSha" | "resultPath">;
export type FixStart = Pick<FixResult, "startHead" | "runId">;

/** Fix verification has a third, infrastructure outcome. */
export const fixChecks: readonly FixClaimCheck[] = [
  { kind: "verified", finding: "F1", sha: "h", testsRun: 1, failedFirst: true },
  { kind: "refuted", finding: "F2", why: "no-tests-ran", detail: "filter matched nothing" },
  { kind: "infra-error", finding: "F3", detail: "suite failed to load" },
];
export const deferred: Disposition = {
  finding: "F4",
  kind: "deferred",
  note: "later",
  tracking: "#12",
};
export const refusal: PushRefusal = "lockfile-without-manifest";
export const standing: ThreadStanding = {
  kind: "wait",
  reason: "checks-pending",
  expiresAt: new Date(1),
};

/** Budget is reserved before a run and settled after; a process is registered in two phases. */
export type BudgetTwoStep = Pick<BudgetLedger, "reserve" | "settle">;
export type ResourceTwoPhase = Pick<TwoPhaseResourceTracker, "registerIntent" | "attach">;
