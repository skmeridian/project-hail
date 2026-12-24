import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  EffectNotSentError,
  classifyError,
  fixRounds,
  mergePayloadKeepingMissing,
} from "../../src/core/types.js";
import type {
  BudgetLedger,
  Classification,
  TwoPhaseResourceTracker,
  EffectLedger,
  EffectRecord,
  EffectStore,
  JobStore,
  Lease,
  NewResource,
  OnceOptions,
  OnceResult,
  SupersedeGuard,
  PayloadMergers,
  ResourceKind,
  VerdictLog,
  VerdictRecord,
  VerdictStore,
  WaitRecord,
  WaitStore,
  WaitTrigger,
} from "../../src/core/types.js";
import {
  HostError,
  commandAuthors,
  currentChecks,
  deliveryOf,
  headGuardAllowsAutoMerge,
  isHostError,
  singleHeader,
} from "../../src/forge/types.js";
import type {
  CheckRun,
  Comment,
  Mergeability,
  NormalisedEvent,
  PullRequest,
} from "../../src/forge/types.js";
import { normaliseFindingTitle, sameFinding } from "../../src/pipeline/types.js";
import type {
  AdvisoryPredicate,
  InvariantPredicate,
  StrictBlocker,
  Disposition,
  FindingFingerprint,
  FixClaimCheck,
  FixResult,
  MergeEligibility,
  PushRefusal,
  ThreadStanding,
} from "../../src/pipeline/types.js";
import { killReasonOf } from "../../src/runners/types.js";
import type {
  InProcessContext,
  KillReason,
  ModelClient,
  ProcessLimits,
  RunRequest,
  RunResult,
} from "../../src/runners/types.js";

const head = "a".repeat(40);
const older = "b".repeat(40);
const threadKey = "octo-org/widgets#7";

function verdict(partial: Partial<VerdictRecord>): VerdictRecord {
  return {
    threadKey,
    headSha: head,
    source: "internal",
    verdict: "changes",
    cycle: 0,
    recordedAt: new Date(0),
    detail: {},
    ...partial,
  };
}

describe("contracts v2: core", () => {
  it("keeps queued payload fields the newer payload lacks", () => {
    const merged = mergePayloadKeepingMissing({ pr: 7, mode: "full" }, { pr: 7, head });
    assert.deepEqual(merged, { pr: 7, mode: "full", head });
    const mergers: PayloadMergers = {
      "run.merge": (queued, incoming) => ({ ...mergePayloadKeepingMissing(queued, incoming) }),
    };
    assert.equal(typeof mergers["run.merge"], "function");
    assert.equal(mergers["run.fixer"], undefined);
  });

  it("counts a fix round only from a recorded, uncarried changes verdict", () => {
    const history = [
      verdict({ headSha: older, seq: 1 }),
      verdict({ headSha: older, seq: 2 }),
      verdict({ headSha: head, verdict: "pass", seq: 3 }),
      verdict({ headSha: head, carriedFrom: older, seq: 4 }),
      verdict({ headSha: head, source: "ext-reviewer", seq: 5 }),
    ];
    assert.equal(fixRounds(history), 1);
    assert.equal(fixRounds(history, "ext-reviewer"), 1);
    assert.equal(fixRounds([]), 0);
  });

  it("lets a v1 store still satisfy the widened interfaces", async () => {
    // Implementations written against contract v1 (fewer parameters) keep compiling.
    const effects: EffectStore = {
      once: async (_t, _k, _key, fn) => ({ ran: true, value: await fn() }),
      has: () => Promise.resolve(false),
      record: () => Promise.resolve(true),
    };
    const ran = await effects.once(threadKey, "notice", `x:${head}`, () => Promise.resolve(1), {
      head,
      probe: () => Promise.resolve({ happened: false }),
    });
    assert.deepEqual(ran, { ran: true, value: 1 });

    const skipped: OnceResult<number> = { ran: false, state: "attempted" };
    assert.equal(skipped.ran, false);

    const waits: Pick<WaitStore, "wait"> = { wait: () => Promise.resolve() };
    const triggers: WaitTrigger[] = ["command", "ruling"];
    await waits.wait(threadKey, head, "awaiting-ruling", triggers, new Date(1), {
      onExpiry: "notice",
      followUp: { kind: "run.merge", payload: { pr: 7 } },
    });

    const finish: JobStore["finish"] = (_lease, _outcome, followUps) =>
      Promise.resolve((followUps ?? []).length === 1);
    const lease = { jobId: "1", workerId: "host-a:1:1", attempt: 1 };
    const next = { kind: "run.merge" as const, dedupeKey: `${threadKey}:run.merge`, threadKey };
    assert.ok(await finish(lease, { kind: "done", summary: "ok" }, [{ ...next, payload: {} }]));
  });

  it("describes effect states, the ledger and the verdict log", async () => {
    const row: EffectRecord = {
      threadKey,
      kind: "notice",
      key: `gate-blocked:${head}`,
      state: "attempted",
      head,
      detail: null,
      updatedAt: new Date(0),
    };
    const ledger: Pick<EffectLedger, "reserve" | "release" | "clearHead"> = {
      reserve: () => Promise.resolve({ reserved: false, existing: row }),
      release: (_t, _k, _key, provenAbsent) => Promise.resolve(provenAbsent === true),
      clearHead: () => Promise.resolve(1),
    };
    const reserved = await ledger.reserve(threadKey, "notice", row.key, head);
    assert.ok(!reserved.reserved && reserved.existing.state === "attempted");
    assert.equal(await ledger.release(threadKey, "notice", row.key), false);
    assert.equal(await ledger.clearHead(threadKey, "notice", head), 1);
    assert.equal(new EffectNotSentError("refused before send").name, "EffectNotSentError");

    const log: Pick<VerdictLog, "history"> & Pick<VerdictStore, "record"> = {
      record: () => Promise.resolve(),
      history: () => Promise.resolve([verdict({ seq: 1, model: "model-x", promptVersion: "p1" })]),
    };
    await log.record({
      threadKey,
      headSha: head,
      source: "internal",
      verdict: "pass",
      cycle: 1,
      detail: {},
      anchorHead: older,
      runner: "runner-a",
      effort: "high",
      specLines: ["Spec: keep the public API stable"],
      coverage: { filesInDiff: 3, filesRead: 3, truncated: false },
    });
    assert.equal((await log.history(threadKey))[0]?.seq, 1);

    const wait: WaitRecord = {
      threadKey,
      head,
      reason: "checks-pending",
      resumeOn: ["checks"],
      createdAt: new Date(0),
      expiresAt: new Date(1),
      onExpiry: "notice",
    };
    assert.equal(wait.onExpiry, "notice");
    const kinds: ResourceKind[] = ["git-lock", "credential-file", "pending-review", "job-home"];
    assert.equal(kinds.length, 4);
  });
});

describe("contracts v2: forge", () => {
  const alice = { login: "alice" };
  const bob = { login: "bob" };
  const base: Comment = {
    id: "1",
    author: alice,
    body: "bot:fix",
    createdAt: "2026-01-01T00:00:00Z",
  };

  it("needs every editor of a command comment to be trusted, and fails closed", () => {
    // Neither `edited` nor `updatedAt`: the edit state is unknown, so no command.
    assert.equal(commandAuthors(base), null);
    assert.equal(commandAuthors({ ...base, lastEditor: null }), null);
    assert.deepEqual(commandAuthors({ ...base, edited: false }), [alice]);
    assert.deepEqual(commandAuthors({ ...base, lastEditor: alice }), [alice]);
    assert.deepEqual(commandAuthors({ ...base, lastEditor: bob }), [alice, bob]);
    assert.equal(commandAuthors({ ...base, minimized: true }), null);
    assert.equal(commandAuthors({ ...base, updatedAt: "2026-01-02T00:00:00Z" }), null);
    assert.deepEqual(commandAuthors({ ...base, updatedAt: base.createdAt }), [alice]);
  });

  it("counts only the newest attempt of a check at the head, per source identity", () => {
    const check = (partial: Partial<CheckRun>): CheckRun => ({
      name: "ci",
      status: "completed",
      conclusion: "success",
      ...partial,
    });
    const current = currentChecks(
      [
        check({ sourceId: "app-1", headSha: head, runAttempt: 1 }),
        check({ sourceId: "app-1", headSha: head, runAttempt: 2, conclusion: "failure" }),
        check({ sourceId: "app-1", headSha: older, runAttempt: 9 }),
        check({ sourceId: "app-2", headSha: head, required: false }),
        // No commit named: it cannot be bound to the head, so it is not current.
        check({ sourceId: "app-3" }),
      ],
      head,
    );
    assert.equal(current.length, 2);
    assert.equal(current.find((c) => c.sourceId === "app-1")?.conclusion, "failure");
    assert.equal(current.find((c) => c.sourceId === "app-2")?.conclusion, "success");
    assert.equal(
      current.some((c) => c.sourceId === "app-3"),
      false,
    );
  });

  it("adds optional facts and a typed protected-branch refusal", () => {
    const facts: Pick<
      PullRequest,
      "autoMerge" | "inMergeQueue" | "maintainerCanModify" | "bodyLastEditor"
    > = { autoMerge: false, inMergeQueue: true, maintainerCanModify: false, bodyLastEditor: null };
    assert.equal(facts.inMergeQueue, true);
    const mergeability: Mergeability = {
      conflicts: "unknown",
      draft: false,
      inMergeQueue: false,
      blockedReasons: ["required-checks"],
    };
    assert.deepEqual(mergeability.blockedReasons, ["required-checks"]);
    const err = new HostError("protected_branch", "push refused", 403);
    assert.ok(isHostError(err, "protected_branch"));
    assert.equal(err.retryClass, "fatal");
  });
});

describe("contracts v2: runners and pipeline", () => {
  it("carries the planned head, base and result file on a run", () => {
    const planned: Pick<RunRequest, "headSha" | "baseSha" | "resultPath"> = {
      headSha: head,
      baseSha: older,
      resultPath: "result.json",
    };
    const echoed: Pick<RunResult, "headSha" | "resultPath"> = planned;
    assert.equal(echoed.headSha, head);
    const fix: Pick<FixResult, "startHead"> = { startHead: head };
    assert.equal(fix.startHead, planned.headSha);
  });

  it("never matches an internal finding with an external one", () => {
    const titleHash = normaliseFindingTitle("  Missing NULL-check (line 12)!  ");
    assert.equal(titleHash, "missing null check line");
    const internal: FindingFingerprint = {
      source: "internal",
      path: "src/a.ts",
      line: 10,
      titleHash,
    };
    assert.ok(sameFinding(internal, { ...internal, line: 14 }));
    assert.ok(!sameFinding(internal, { ...internal, line: 30 }));
    assert.ok(!sameFinding(internal, { ...internal, path: "src/b.ts" }));
    assert.ok(!sameFinding(internal, { ...internal, source: "external" }));
    assert.ok(!sameFinding(internal, { ...internal, line: null }));
    assert.ok(sameFinding({ ...internal, line: null }, { ...internal, line: null }));
  });

  it("types fix verification with a third, infrastructure outcome", () => {
    const checks: FixClaimCheck[] = [
      { kind: "verified", finding: "F1", sha: head, testsRun: 1, failedFirst: true },
      { kind: "refuted", finding: "F2", why: "no-tests-ran", detail: "filter matched nothing" },
      { kind: "infra-error", finding: "F3", detail: "suite failed to load" },
    ];
    assert.deepEqual(
      checks.map((c) => c.kind),
      ["verified", "refuted", "infra-error"],
    );
    const deferred: Disposition = {
      finding: "F4",
      kind: "deferred",
      note: "later",
      tracking: "#12",
    };
    assert.equal(deferred.kind, "deferred");
    const refusal: PushRefusal = "lockfile-without-manifest";
    const standing: ThreadStanding = {
      kind: "wait",
      reason: "checks-pending",
      expiresAt: new Date(1),
    };
    const eligible: MergeEligibility = () => ({ kind: "pass", head });
    assert.equal(refusal.length > 0 && standing.kind === "wait", true);
    assert.equal(eligible.length, 0);
  });
});

describe("contracts v2: fences, boundaries and unrepresentable states", () => {
  it("fences effects and supersedes by lease token", async () => {
    const lease: Lease = { jobId: "1", workerId: "host-a:1:1", attempt: 1, token: "t-1" };
    const lost: OnceResult<number> = { ran: false, leaseLost: true };
    const options: OnceOptions<number> = { lease, head };
    assert.equal(options.lease?.token, "t-1");
    assert.equal(lost.leaseLost, true);
    const supersede: JobStore["supersede"] = (_id, _reason, expected?: SupersedeGuard) =>
      Promise.resolve(expected?.token === lease.token);
    assert.ok(await supersede("1", "newer-head", { token: "t-1", attempt: 1 }));
    assert.ok(!(await supersede("1", "newer-head", { token: "stale" })));
  });

  it("keeps the forge id on a delivery", () => {
    const event: NormalisedEvent = {
      deliveryId: "d-1",
      event: "pull_request",
      action: "labeled",
      repo: { forgeId: "second", slug: "octo-org/widgets" },
      kind: "pr.labeled",
      threadKey: "octo-org/widgets#7@second",
      concurrencyKey: "octo-org/widgets#7@second",
      dedupeKey: "octo-org/widgets#7@second:pr.labeled",
      payload: { pr: 7 },
    };
    assert.equal(deliveryOf(event).forgeId, "second");
  });

  it("allows automatic merge behind an emulated head guard only by explicit opt-in", () => {
    assert.ok(headGuardAllowsAutoMerge("native", false));
    assert.ok(!headGuardAllowsAutoMerge("emulated", false));
    assert.ok(headGuardAllowsAutoMerge("emulated", true));
  });

  it("gives a process exit exactly one kill reason", () => {
    const flags = { timedOut: false, idleKilled: false, postFinalKilled: false, aborted: false };
    assert.equal(killReasonOf(flags), "none");
    assert.equal(killReasonOf({ ...flags, idleKilled: true }), "idle");
    assert.equal(killReasonOf({ ...flags, postFinalKilled: true }), "post-final");
    assert.equal(killReasonOf({ ...flags, aborted: true }), "aborted");
    // The single enum wins over contradictory legacy flags.
    const reason: KillReason = killReasonOf({ ...flags, timedOut: true, killReason: "aborted" });
    assert.equal(reason, "aborted");
    const limits: ProcessLimits = { maxStderrBytes: 1024, maxFinalMessageBytes: 4096 };
    assert.equal(limits.maxStderrBytes, 1024);
  });

  it("makes a route without a target and a passing invariant predicate type errors", async () => {
    const common = { predicate: "threads-resolved", reason: "conflict", message: "Conflicts." };
    const routed: StrictBlocker = { ...common, stop: "route", routeTo: "run.resolve-conflict" };
    // @ts-expect-error a route must name where it routes to
    const unrouted: StrictBlocker = { ...common, stop: "route" };
    // @ts-expect-error only a route may carry a target
    const stray: StrictBlocker = { ...common, stop: "refuse", routeTo: "run.merge" };
    assert.equal([routed, unrouted, stray].length, 3);

    const predicate = { id: "consent", inputs: ["consent" as const], check: () => "pass" as const };
    const strict: InvariantPredicate = { ...predicate, onUnreadable: "refuse", onFail: "refuse" };
    // @ts-expect-error an invariant predicate cannot pass on an unreadable input
    const loose: InvariantPredicate = { ...predicate, onUnreadable: "pass", onFail: "refuse" };
    const advisory: AdvisoryPredicate = { ...loose, advisory: true };
    assert.equal([strict, loose, advisory].length, 3);

    const model: ModelClient = {
      endpoint: "https://models.example.test/v1",
      post: () => Promise.resolve({ status: 200, headers: {}, body: "{}" }),
    };
    const context: Pick<InProcessContext, "model"> = { model };
    assert.equal((await context.model?.post("/chat", {}))?.status, 200);
    const resource: Pick<NewResource, "generation"> = { generation: "g-1" };
    const bound: Pick<FixResult, "runId"> = { runId: "run-1" };
    assert.equal(`${resource.generation ?? ""}:${bound.runId ?? ""}`, "g-1:run-1");
  });
});

describe("contracts v2: budgets, classification, headers and two-phase resources", () => {
  it("requires a retry time for a rate-limited classification", () => {
    const reset = new Date("2026-01-01T00:10:00.000Z");
    const limited: Classification = { retryClass: "rate-limited", retryAt: reset };
    // @ts-expect-error rate-limited without a retry time is not representable
    const broken: Classification = { retryClass: "rate-limited" };
    assert.equal([limited, broken].length, 2);
    assert.deepEqual(classifyError({ retryClass: "rate-limited", retryAt: reset }), limited);
    // Declared rate-limited with no reset time: bounded retry, never a free re-queue.
    assert.deepEqual(classifyError({ retryClass: "rate-limited" }), { retryClass: "transient" });
  });

  it("refuses a header that was sent more than once", () => {
    const headers = { "x-signature": "sha256=aa, sha256=bb", "x-delivery": "d-1", "x-empty": "" };
    assert.equal(singleHeader(headers, "X-Delivery"), "d-1");
    assert.equal(singleHeader(headers, "x-signature"), null);
    assert.equal(singleHeader(headers, "x-empty"), null);
    assert.equal(singleHeader(headers, "x-missing"), null);
  });

  it("reserves budget atomically and registers a process in two phases", async () => {
    const usage = { inputTokens: 10, outputTokens: 5, estimated: true };
    const subject = { runId: "run-1", threadKey, repo: "octo-org/widgets", runner: "runner-a" };
    const reservation = { id: "r-1", runId: "run-1", estimate: usage, expiresAt: new Date(1) };
    const ledger: Pick<BudgetLedger, "reserve" | "settle"> = {
      reserve: () => Promise.resolve({ ok: true, reservation }),
      settle: () => Promise.resolve(),
    };
    const reserved = await ledger.reserve(subject, usage);
    assert.ok(reserved.ok && reserved.reservation.runId === "run-1");
    await ledger.settle(reservation.id, { ...usage, estimated: false });

    const tracker: Pick<TwoPhaseResourceTracker, "registerIntent" | "attach"> = {
      registerIntent: (intent) =>
        Promise.resolve({
          ...intent,
          locator: "",
          id: "res-1",
          state: "active",
          createdAt: new Date(0),
          releasedAt: null,
        }),
      attach: () => Promise.resolve(),
    };
    const intent = await tracker.registerIntent({
      kind: "process",
      host: "host-a",
      owner: { kind: "run", id: "run-1" },
      marker: "hail-run-1",
    });
    assert.equal(intent.locator, "");
    assert.equal(intent.marker, "hail-run-1");
    await tracker.attach(intent.id, "4242", "2026-01-01T00:00:00.000Z");
  });
});
