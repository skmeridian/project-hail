import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  classifyError,
  fixRounds,
  mergePayloadDroppingHeadBound,
  mergePayloadKeepingMissing,
} from "../../src/core/types.js";
import type { Classification, NewResource, VerdictRecord } from "../../src/core/types.js";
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
  FindingFingerprint,
  FixResult,
} from "../../src/pipeline/types.js";
import { killReasonOf } from "../../src/runners/types.js";
import type {
  InProcessContext,
  KillReason,
  ModelClient,
  ProcessLimits,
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
  });

  it("clears a queued payload field only on an explicit null", () => {
    const queued = { pr: 7, mode: "full", verdictId: "v-1" };
    assert.deepEqual(mergePayloadKeepingMissing(queued, { verdictId: null }), {
      pr: 7,
      mode: "full",
    });
    // A null for a field the queued row never had adds nothing.
    assert.deepEqual(mergePayloadKeepingMissing({ pr: 7 }, { mode: null }), { pr: 7 });
    assert.deepEqual(queued, { pr: 7, mode: "full", verdictId: "v-1" }, "inputs are not mutated");
  });

  it("drops head-bound payload fields when the head changes, and only then", () => {
    const merge = mergePayloadDroppingHeadBound(["verdictId", "carryProof"]);
    const queued = { pr: 7, mode: "full", headSha: older, verdictId: "v-1", carryProof: "p-1" };
    assert.deepEqual(merge(queued, { headSha: head }), { pr: 7, mode: "full", headSha: head });
    // Same head: nothing is dropped.
    assert.deepEqual(merge(queued, { headSha: older, mode: "quick" }), {
      ...queued,
      mode: "quick",
    });
    // An event that names no head says nothing about the head: keep everything.
    assert.deepEqual(merge(queued, { mode: "quick" }), { ...queued, mode: "quick" });
    // The new payload's own head-bound facts are for the new head and survive.
    assert.deepEqual(merge(queued, { headSha: head, verdictId: "v-2" }), {
      pr: 7,
      mode: "full",
      headSha: head,
      verdictId: "v-2",
    });
  });

  it("counts a fix round only from a recorded, uncarried changes verdict", () => {
    const history = [
      verdict({ headSha: older, seq: 1 }),
      verdict({ headSha: older, seq: 2 }),
      verdict({ headSha: head, verdict: "pass", seq: 3 }),
      verdict({ headSha: head, carriedFrom: older, seq: 4 }),
      verdict({ headSha: head, source: "ext-reviewer", seq: 5 }),
    ];
    assert.equal(fixRounds(history, {}), 1);
    assert.equal(fixRounds(history, {}, "ext-reviewer"), 1);
    assert.equal(fixRounds([], {}), 0);
  });

  it("counts every fixer run at a head, so a head that never moves still uses up rounds", () => {
    const history = [verdict({ headSha: older, seq: 1 }), verdict({ headSha: head, seq: 2 })];
    assert.equal(fixRounds(history, {}), 2);
    // The runs are a required argument: a caller that left them out would count heads only.
    // @ts-expect-error the second argument cannot be omitted
    assert.throws(() => fixRounds(history));
    // Three fixer runs handed back at `older` without moving the head: three rounds, not one.
    assert.equal(fixRounds(history, { [older]: 3 }), 4);
    assert.equal(fixRounds(history, { [older]: 3, [head]: 2 }), 5);
    // Runs at a head with no changes verdict are not rounds; junk counts never lower the total.
    assert.equal(fixRounds(history, { ["c".repeat(40)]: 9 }), 2);
    assert.equal(fixRounds(history, { [older]: 0, [head]: Number.NaN }), 2);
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

  it("does not count a check that names no commit as current", () => {
    const green: CheckRun = { name: "ci", status: "completed", conclusion: "success" };
    assert.deepEqual(currentChecks([green], head), []);
    assert.deepEqual(currentChecks([{ ...green, sourceId: "app-1" }], head), []);
    // A commit-less success never hides or replaces the failure that is for the head.
    const red: CheckRun = { ...green, conclusion: "failure", headSha: head, runAttempt: 1 };
    assert.deepEqual(currentChecks([red, { ...green, runAttempt: 2 }], head), [red]);
  });

  it("binds a check to its producer id, not to the display source", () => {
    const real: CheckRun = {
      name: "ci",
      status: "completed",
      conclusion: "failure",
      headSha: head,
      source: "ci-service",
      sourceId: "app-1",
      createdAt: "2026-01-01T00:00:00Z",
    };
    // Same name and display source, another producer, posted later: both are kept.
    const spoof: CheckRun = {
      ...real,
      conclusion: "success",
      sourceId: "app-2",
      createdAt: "2026-01-02T00:00:00Z",
    };
    const current = currentChecks([real, spoof], head);
    assert.equal(current.length, 2);
    assert.equal(current.find((c) => c.sourceId === "app-1")?.conclusion, "failure");
    // A name or id containing the separator cannot collide with another identity.
    const odd = currentChecks(
      [
        { ...real, sourceId: "a", name: "b\u0000c" },
        { ...real, sourceId: "a\u0000b", name: "c", conclusion: "success" },
      ],
      head,
    );
    assert.equal(odd.length, 2);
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
});

describe("contracts v2: fences, boundaries and unrepresentable states", () => {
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
});
