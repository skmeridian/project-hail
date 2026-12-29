import assert from "node:assert/strict";
import test from "node:test";
import { beginLine, endLine } from "../../../src/pipeline/protocol/extract.js";
import { PlanStoppedError, planRunId, runPlan } from "../../../src/pipeline/handlers/planRun.js";
import type {
  PlanEnding,
  PlanRunPorts,
  PlanStop,
  StoredPlanAnswer,
} from "../../../src/pipeline/handlers/planRun.js";

const nonce = "planner_test_nonce_1";
const raw = (change = "Make the change.") =>
  `${beginLine(nonce)}\n${JSON.stringify({ change, files: ["src/example.ts"], test: { file: "test/example.test.ts", name: "checks change" }, estimatedLines: 5, premise: "still-true" })}\n${endLine(nonce)}`;

test("plan run id is stable and changes with every question input", () => {
  const input = {
    forge: "github",
    repoId: "repo-7",
    issue: 12,
    round: 1,
    base: "a".repeat(40),
    textDigest: "b".repeat(64),
    answerId: null,
  };
  const original = planRunId(input);
  assert.equal(planRunId(input), original);
  for (const changed of [
    { ...input, forge: "gitlab" },
    { ...input, repoId: "repo-8" },
    { ...input, issue: 13 },
    { ...input, round: 2 },
    { ...input, base: "c".repeat(40) },
    { ...input, textDigest: "d".repeat(64) },
    { ...input, answerId: "comment-1" },
  ])
    assert.notEqual(planRunId(changed), original);
});

type Ask = PlanRunPorts["ask"];
const says =
  (...texts: readonly string[]): Ask =>
  () => {
    const [text = "", ...rest] = texts;
    texts = rest.length === 0 ? [text] : rest;
    return Promise.resolve({ kind: "answer", text });
  };

function ports(overrides: Partial<Pick<PlanRunPorts, "ask" | "checkStop">> = {}) {
  const prompts: string[] = [];
  let closed = 0;
  type Row = StoredPlanAnswer & { readonly final?: PlanEnding };
  const rows = new Map<string, Row>();
  const value: PlanRunPorts = {
    stored: (id) => Promise.resolve(rows.get(id) ?? null),
    storeRaw: (id, answer) => {
      rows.set(id, answer);
      return Promise.resolve();
    },
    storeFinal: (id, result) => {
      const row = rows.get(id);
      assert.ok(row);
      rows.set(id, { ...row, final: result });
      return Promise.resolve();
    },
    checkStop: overrides.checkStop ?? (() => Promise.resolve(null)),
    ask: (prompt) => {
      prompts.push(prompt);
      return (overrides.ask ?? says(raw()))(prompt);
    },
    close: () => {
      closed += 1;
      return Promise.resolve();
    },
    nonce,
    prompt: "the whole question",
  };
  return { value, prompts, closed: () => closed };
}

/** A stop at the given reads of the consent, counted from 1. */
const stopAt = (reason: PlanStop, ...reads: readonly number[]) => {
  let read = 0;
  return () => {
    read += 1;
    return Promise.resolve(reads.includes(read) ? reason : null);
  };
};

test("asks once and repairs at most once, then gives the checkout back", async () => {
  const setup = ports({ ask: says("not a result", raw()) });
  assert.equal((await runPlan("run-one", setup.value)).kind, "plan");
  assert.equal(setup.prompts.length, 2);
  assert.equal(setup.prompts[0], "the whole question");
  assert.match(setup.prompts[1] ?? "", /not a result/u);
  assert.equal(setup.closed(), 1);
});

test("a repeated run id uses its stored result without another model call", async () => {
  const setup = ports();
  await runPlan("same-run", setup.value);
  await runPlan("same-run", setup.value);
  assert.equal(setup.prompts.length, 1);
});

test("a stop after the answer, or during the run, ends as a stop and gives the checkout back", async () => {
  const stopped = { kind: "stopped", reason: "label-gone" };
  const after = ports({ checkStop: stopAt("label-gone", 2) });
  assert.deepEqual(await runPlan("after", after.value), stopped);
  assert.equal(after.closed(), 1);
  const during = ports({ ask: () => Promise.reject(new PlanStoppedError("label-gone")) });
  assert.deepEqual(await runPlan("during", during.value), stopped);
  assert.equal(during.closed(), 1);
  assert.equal(await during.value.stored("during"), null);
});

test("uses the paid answer after a stop is over, also under another nonce", async () => {
  const setup = ports({ checkStop: stopAt("hold", 2, 3) });
  const held = { kind: "stopped", reason: "hold" };
  assert.deepEqual(await runPlan("held", setup.value), held);
  assert.deepEqual(await runPlan("held", setup.value), held, "consent comes before the answer");
  const later = await runPlan("held", { ...setup.value, nonce: "planner_test_nonce_2" });
  assert.equal(later.kind, "plan");
  assert.equal(setup.prompts.length, 1);
});

test("keeps the repaired answer, not the one that could not be read", async () => {
  const setup = ports({ ask: says("no", raw()) });
  const result = await runPlan("repaired", setup.value);
  assert.equal(result.kind === "plan" && result.raw, raw());
});

test("asks again when the repair of an answer never ran, and not when it did", async () => {
  const cut = ports({ ask: says("no", raw()), checkStop: stopAt("hold", 2) });
  assert.equal((await runPlan("cut", cut.value)).kind, "stopped");
  assert.equal((await runPlan("cut", cut.value)).kind, "plan");
  assert.equal(cut.prompts[1], "the whole question");

  const used = ports({ ask: says("no", "still no") });
  assert.equal((await runPlan("used", used.value)).kind, "no-usable-answer");
  assert.equal((await runPlan("used", used.value)).kind, "no-usable-answer");
  assert.equal(used.prompts.length, 2);
});

test("stores no ending without an answer, so the next attempt is a real one", async () => {
  let transient = true;
  const setup = ports({
    ask: () => Promise.resolve({ kind: "failed", reason: "idle", transient }),
  });
  assert.equal((await runPlan("limited", setup.value)).kind, "interrupted");
  transient = false;
  const crashed = { kind: "failed", reason: "idle" };
  assert.deepEqual(await runPlan("limited", setup.value), crashed);
  assert.deepEqual(await runPlan("limited", setup.value), crashed);
  assert.equal(setup.prompts.length, 3);
});

test("a repair that failed ends nothing, and the next answer replaces the one before", async () => {
  for (const transient of [true, false]) {
    let asked = 0;
    const { value } = ports({
      ask: () => {
        asked += 1;
        return Promise.resolve(
          asked === 2
            ? { kind: "failed", reason: "timeout", transient }
            : { kind: "answer", text: asked === 1 ? "unreadable" : raw() },
        );
      },
    });
    const kind = transient ? "interrupted" : "failed";
    assert.deepEqual(await runPlan("r", value), { kind, reason: "timeout" });
    assert.equal((await value.stored("r"))?.final, undefined);
    assert.equal((await runPlan("r", value)).kind, "plan");
    assert.equal((await value.stored("r"))?.raw, raw());
  }
});

test("keeps and reads the same text, without what the database refuses and within its limit", async () => {
  const setup = ports({ ask: says(`${"é\0".repeat(700_000)}\n${raw("Make\ud800 it.")}`) });
  const result = await runPlan("odd", setup.value);
  assert.equal(result.kind, "plan");
  const stored = (await setup.value.stored("odd"))?.raw ?? "";
  assert.equal(result.kind === "plan" && result.raw, stored);
  assert.ok(Buffer.byteLength(stored) <= 1024 * 1024);
  assert.doesNotMatch(stored, /\0/u);
});

test("a refusal is not stored, so the same question is asked once an agent may run", async () => {
  const refusal = { kind: "halt", reason: "no agent" } as const;
  let allowed = false;
  const setup = ports({
    ask: () =>
      Promise.resolve(allowed ? { kind: "answer", text: raw() } : { kind: "refused", refusal }),
  });
  assert.deepEqual(await runPlan("poor", setup.value), { kind: "refused", refusal });
  allowed = true;
  assert.equal((await runPlan("poor", setup.value)).kind, "plan");
});

test("gives the checkout back when the agent call throws", async () => {
  const setup = ports({ ask: () => Promise.reject(new Error("paused")) });
  await assert.rejects(runPlan("failed-run", setup.value), /paused/u);
  assert.equal(setup.closed(), 1);
});
