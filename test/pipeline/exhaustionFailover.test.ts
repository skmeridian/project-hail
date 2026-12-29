// A failover must stick: the exhaustion decision and the assignment function
// are tested together here, because the bug this guards against lived between
// them. Assignment reads only breakers, so a failover that opened none sent
// the very next run back to the exhausted runner.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { ExhaustionEvent } from "../../src/core/types.js";
import type { ExhaustionState } from "../../src/pipeline/exhaustion.js";
import { decideExhaustion } from "../../src/pipeline/exhaustion.js";
import { assignFromStore } from "../../src/runners/assignment.js";
import type { AssignmentInput } from "../../src/runners/types.js";
import { FakeBreakerStore } from "../fakes/breakerStore.js";

const NOW = new Date("2026-03-15T13:45:00Z");
const SUBJECT = { threadKey: "octo-org/widgets#7", repo: "octo-org/widgets" };

const INPUT: Omit<AssignmentInput, "breakers"> = {
  assignment: {
    role: "fix",
    profile: "workspace-write",
    runners: ["hosted"],
    failover: ["local"],
  },
  turns: [],
  enforcement: { hosted: "sandboxed", local: "sandboxed" },
};

function stateFor(runner: string): ExhaustionState {
  const available = (id: string) => ({
    id,
    paused: false,
    meetsMinEnforcement: true,
    hasBudget: true,
    meetsModelFloor: true,
  });
  return {
    now: NOW,
    threadKey: "octo-org/widgets#7",
    runner,
    roleFailover: INPUT.assignment.failover,
    runners: [available("hosted"), available("local")],
    downgraded: false,
    downgradeAllowed: true,
    interrupted: true,
    resultValid: false,
    probeAttempts: 0,
  };
}

/** Carries out a decision the way the host does: open the breaker it names. */
async function carryOut(store: FakeBreakerStore, event: ExhaustionEvent): Promise<string> {
  const decision = decideExhaustion(event, stateFor("hosted"));
  if (decision.breaker !== null) await store.open(decision.breaker);
  return decision.action.kind;
}

describe("failover after exhaustion, through assignment", () => {
  it("does not assign the exhausted runner again on the next run", async () => {
    const store = new FakeBreakerStore(() => NOW);
    const before = await assignFromStore(store, SUBJECT, NOW, INPUT);
    assert.equal(before.kind === "run" && before.runnerId, "hosted");

    const event: ExhaustionEvent = {
      kind: "provider",
      runner: "hosted",
      reason: "usage-exhausted",
    };
    assert.equal(await carryOut(store, event), "failover");

    const next = await assignFromStore(store, SUBJECT, NOW, INPUT);
    assert.deepEqual(next, {
      kind: "run",
      runnerId: "local",
      turnOf: "hosted",
      failoverFrom: "hosted",
      source: "failover",
    });
    // And it stays that way on a later run, until the breaker ends.
    const later = new Date(NOW.getTime() + 5 * 60_000);
    const again = await assignFromStore(store, SUBJECT, later, INPUT);
    assert.equal(again.kind === "run" && again.runnerId, "local");
  });

  it("returns to the first choice once the stated reset has passed", async () => {
    const store = new FakeBreakerStore(() => NOW);
    const resetAt = new Date("2026-03-15T18:00:00Z");
    await carryOut(store, {
      kind: "provider",
      runner: "hosted",
      reason: "usage-exhausted",
      resetAt,
    });
    const during = await assignFromStore(store, SUBJECT, new Date("2026-03-15T17:59:00Z"), INPUT);
    assert.equal(during.kind === "run" && during.runnerId, "local");
    const after = await assignFromStore(store, SUBJECT, resetAt, INPUT);
    assert.deepEqual(after, { kind: "run", runnerId: "hosted", turnOf: "hosted" });
  });

  for (const reason of ["auth", "outdated"] as const) {
    it(`keeps a runner that reported ${reason} out until an operator resumes it`, async () => {
      const store = new FakeBreakerStore(() => NOW);
      const event: ExhaustionEvent = { kind: "provider", runner: "hosted", reason };
      const decision = decideExhaustion(event, stateFor("hosted"));
      assert.equal(decision.action.kind, "failover");
      assert.ok(decision.breaker);
      // The opener is the one caller that notifies; a duplicate event opens nothing.
      assert.equal(await store.openIfAbsent(decision.breaker, NOW), true);
      assert.equal(decision.notify.audience, "operator");
      assert.equal(await store.openIfAbsent(decision.breaker, NOW), false);

      // No clock and no probe ends it: a month on, there is still no probe
      // to claim and the role still runs on the failover runner.
      const later = new Date(NOW.getTime() + 30 * 24 * 60 * 60_000);
      const lease = new Date(later.getTime() + 60_000);
      assert.equal(await store.claimProbe("runner", "hosted", later, lease), null);
      const during = await assignFromStore(store, SUBJECT, later, INPUT);
      assert.deepEqual(during, {
        kind: "run",
        runnerId: "local",
        turnOf: "hosted",
        failoverFrom: "hosted",
        source: "failover",
      });

      assert.equal(await store.close("runner", "hosted", "alice"), true);
      const resumed = await assignFromStore(store, SUBJECT, later, INPUT);
      assert.deepEqual(resumed, { kind: "run", runnerId: "hosted", turnOf: "hosted" });
    });
  }

  it("lets a probe end the pause after usage ran out", async () => {
    const store = new FakeBreakerStore(() => NOW);
    await carryOut(store, { kind: "provider", runner: "hosted", reason: "usage-exhausted" });
    const due = new Date(NOW.getTime() + 15 * 60_000);
    const lease = new Date(due.getTime() + 60_000);
    assert.notEqual(await store.claimProbe("runner", "hosted", due, lease), null);
  });

  it("returns to the first choice when an operator resumes the runner", async () => {
    const store = new FakeBreakerStore(() => NOW);
    await carryOut(store, { kind: "provider", runner: "hosted", reason: "auth" });
    assert.equal(await store.close("runner", "hosted", "alice"), true);
    const next = await assignFromStore(store, SUBJECT, NOW, INPUT);
    assert.deepEqual(next, { kind: "run", runnerId: "hosted", turnOf: "hosted" });
  });
});
