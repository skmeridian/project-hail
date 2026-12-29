import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { PlanAnswerRow } from "../../../src/core/planAnswers.js";
import { beginLine, endLine } from "../../../src/pipeline/protocol/extract.js";
import { planAnswerStore } from "../../../src/pipeline/stores/planAnswers.js";

const nonce = "planner_test_nonce_1";
const raw = `${beginLine(nonce)}\n${JSON.stringify({ change: "Make the change.", files: ["src/example.ts"], test: { file: "test/example.test.ts", name: "checks change" }, estimatedLines: 5, premise: "still-true" })}\n${endLine(nonce)}`;

function store() {
  const rows = new Map<string, PlanAnswerRow>();
  const answers = {
    get: (id: string) => Promise.resolve(rows.get(id) ?? null),
    store: ({ runId, nonce, raw, repaired, failure, final }: PlanAnswerRow) => {
      rows.set(runId, {
        ...{ runId, nonce, raw, repaired },
        ...(failure === undefined ? {} : { failure }),
        ...(final === undefined ? {} : { final }),
      });
      return Promise.resolve();
    },
  };
  return { rows, of: planAnswerStore(answers)({ forge: "github", repoId: "4711", issue: 12 }) };
}

describe("the planner's stored answers", () => {
  it("give the plan back from the answer itself, and an ending without a plan with its reason", async () => {
    const { of } = store();
    await of.storeRaw("a", { raw, nonce, repaired: false });
    const parsed = { change: "Make the change." };
    await of.storeFinal("a", { kind: "plan", plan: parsed as never, raw });
    const back = (await of.stored("a"))?.final;
    assert.equal(back?.kind === "plan" && back.plan.change, "Make the change.");
    await of.storeRaw("b", { raw: null, nonce, repaired: false, failure: "timeout" });
    await of.storeFinal("b", { kind: "no-usable-answer", reason: "timeout", raw: null });
    assert.deepEqual(await of.stored("b"), {
      ...{ raw: null, nonce, repaired: false, failure: "timeout" },
      final: { kind: "no-usable-answer", reason: "timeout", raw: null },
    });
  });

  it("do not trust an ending that does not fit its answer", async () => {
    const { rows, of } = store();
    for (const final of [{ kind: "plan" }, { kind: "approved" }, "plan", null]) {
      rows.set("a", { runId: "a", nonce, raw: "changed text", repaired: true, final });
      const back = await of.stored("a");
      assert.deepEqual(back, { raw: "changed text", nonce, repaired: true });
    }
    await assert.rejects(of.storeFinal("none", { kind: "no-usable-answer", reason: "x", raw }));
  });
});
