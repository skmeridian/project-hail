import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { UNIVERSAL_PREDICATES } from "../../../src/pipeline/gate/index.js";
import type { AnyPredicate } from "../../../src/pipeline/gate/index.js";
import {
  gateConfigForMerge,
  gateForMerge,
  mergeFactsReader,
  planMerge,
  readEligibility,
} from "../../../src/pipeline/merge/index.js";
import type { MergeFactSources } from "../../../src/pipeline/merge/index.js";
import {
  CAPS,
  checks,
  CONFIG,
  gateFacts,
  GOOD,
  HEAD,
  NOW,
  ok,
  OTHER_HEAD,
  PR,
} from "./fixtures.js";
import type { Scenario } from "./fixtures.js";

/** A predicate a repository's policy added: no merge while the test says the policy objects. */
function policyPredicate(state: { objects: boolean }): AnyPredicate {
  return {
    id: "policy-freeze",
    inputs: [],
    check: () =>
      state.objects
        ? {
            predicate: "policy-freeze",
            reason: "policy-freeze",
            message: "The repository's policy does not allow this merge.",
            stop: "refuse",
          }
        : "pass",
    onUnreadable: "refuse",
    onFail: "refuse",
    recheckAtMerge: false,
  };
}

function sources(scenario: Scenario, calls: string[] = []): MergeFactSources {
  const { snapshot, inputs } = gateFacts(scenario);
  return {
    threadKey: scenario.threadKey,
    expectedHead: scenario.expectedHead,
    snapshot: () => {
      calls.push("snapshot");
      return Promise.resolve(snapshot);
    },
    inputs: (head) => {
      calls.push(`inputs:${head}`);
      // The gatherer does not know when the head was first seen; the merge-only facts do.
      return Promise.resolve({ ...inputs, headSince: null });
    },
    mergeOnly: () => {
      calls.push("mergeOnly");
      return Promise.resolve({
        killSwitch: scenario.killSwitch,
        pr: scenario.pr,
        headSince: scenario.headSince,
        queueFailure: scenario.queueFailure,
        branchUse: scenario.branchUse,
        title: scenario.title,
      });
    },
  };
}

describe("mergeFactsReader: the merge asks the gate it was given", () => {
  it("reads everything once and plans from the gate's own answer", async () => {
    const calls: string[] = [];
    const read = mergeFactsReader(gateForMerge(CONFIG), sources(GOOD, calls));
    const facts = await read();
    assert.deepEqual(calls.sort(), [`inputs:${HEAD}`, "mergeOnly", "snapshot"]);
    assert.deepEqual(facts.eligibility.result, { kind: "pass", head: HEAD });
    assert.equal(planMerge(facts, CONFIG, CAPS, NOW).kind, "plan");
  });

  it("re-checks the SAME predicate list the gate evaluated, a policy's predicate included", async () => {
    const state = { objects: false };
    const gate = gateForMerge(CONFIG, undefined, [...UNIVERSAL_PREDICATES, policyPredicate(state)]);
    const { snapshot, inputs } = gateFacts(GOOD);
    // The gate passed...
    assert.equal(gate.evaluate(snapshot, inputs).kind, "pass");
    const read = mergeFactsReader(gate, sources(GOOD));
    assert.equal(planMerge(await read(), CONFIG, CAPS, NOW).kind, "plan");
    // ...then the policy changed its mind before the merge was written.
    state.objects = true;
    const decision = planMerge(await read(), CONFIG, CAPS, NOW);
    assert.ok(decision.kind === "refusal");
    assert.deepEqual([decision.predicate, decision.stop], ["policy-freeze", "refuse"]);
    assert.ok(decision.notice);
    // A reader built from the universal list alone would not have seen it.
    const universal = mergeFactsReader(gateForMerge(CONFIG), sources(GOOD));
    assert.equal(planMerge(await universal(), CONFIG, CAPS, NOW).kind, "plan");
  });

  it("ends quietly when the head moved after the gate passed", async () => {
    const moved: Scenario = { ...GOOD, pr: ok({ ...PR, headSha: OTHER_HEAD }) };
    const read = mergeFactsReader(gateForMerge(CONFIG), sources(moved));
    const decision = planMerge(await read(), CONFIG, CAPS, NOW);
    assert.ok(decision.kind === "refusal");
    assert.deepEqual(
      [decision.reason, decision.stop, decision.notice],
      ["head-moved", "skip", null],
    );
  });

  it("measures a park from when the head was first seen", async () => {
    const headSince = new Date(NOW.getTime() - 60_000);
    const parked: Scenario = { ...GOOD, checks: checks("pending"), headSince };
    const read = mergeFactsReader(gateForMerge(CONFIG), sources(parked));
    const decision = planMerge(await read(), CONFIG, CAPS, NOW);
    assert.ok(decision.kind === "refusal" && decision.stop === "park");
    assert.equal(decision.expiresAt?.getTime(), headSince.getTime() + CONFIG.checksWaitMs);
  });
});

describe("gateConfigForMerge", () => {
  it("states the sync policy, the reviewer chain and the wait limits explicitly, and only tightens", () => {
    const config = gateConfigForMerge({ ...CONFIG, externalReviewRequired: true });
    assert.equal(config.sync, CONFIG.sync.policy);
    assert.equal(config.externalReview, "required");
    assert.equal(config.internalReview, "required");
    assert.deepEqual(config.expiryMs, {
      "approvals-missing": 14 * 24 * 60 * 60_000,
      "rule-human-approvals": 14 * 24 * 60 * 60_000,
      "rule-dependency-added-needs-approval": 14 * 24 * 60 * 60_000,
      "rule-visual-approval": 14 * 24 * 60 * 60_000,
      "visual-check-pending": CONFIG.checksWaitMs,
      "risky-change-unapproved": 14 * 24 * 60 * 60_000,
      "build-unproven": 14 * 24 * 60 * 60_000,
      "checks-pending": CONFIG.checksWaitMs,
      "checks-missing": CONFIG.checksWaitMs,
      "external-pending": CONFIG.externalWaitMs,
      "mergeability-unknown": CONFIG.mergeabilityWaitMs,
    });
    const base = gateConfigForMerge(CONFIG, {
      requireUpToDate: true,
      sync: "never",
      fixOnRedChecks: false,
      internalReview: "advisory",
      externalReview: "advisory",
    });
    assert.equal(base.requireUpToDate, true);
    assert.equal(base.externalReview, "advisory", "the review policy's own setting stands");
    assert.equal(base.internalReview, "advisory");
    assert.equal(base.fixOnRedChecks, false);
  });

  it("an answer is bound to the head it was asked about", () => {
    const { snapshot, inputs } = gateFacts(GOOD);
    const answer = readEligibility(gateForMerge(CONFIG), snapshot, inputs, HEAD);
    assert.equal(Object.isFrozen(answer), true);
    assert.equal(answer.expectedHead, HEAD);
  });
});
