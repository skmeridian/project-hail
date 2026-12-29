import assert from "node:assert/strict";
import test from "node:test";
import { beginLine, endLine } from "../../../src/pipeline/protocol/extract.js";
import { runPlan } from "../../../src/pipeline/handlers/planRun.js";
import type { PlanRunPorts, PlanRunResult } from "../../../src/pipeline/handlers/planRun.js";

const nonce = "planner_test_nonce_1";
const raw = (change = "Make the change.") =>
  `${beginLine(nonce)}\n${JSON.stringify({ change, files: ["src/example.ts"], test: { file: "test/example.test.ts", name: "checks change" }, estimatedLines: 5, premise: "still-true" })}\n${endLine(nonce)}`;

function ports(overrides: Partial<PlanRunPorts> = {}) {
  let turns = 0;
  let repairs = 0;
  let releases = 0;
  let repairedSession = "";
  const overrideTurn = overrides.agentTurn;
  const rows = new Map<
    string,
    {
      raw: string | null;
      nonce: string;
      repaired: boolean;
      failure?: string;
      final?: PlanRunResult;
    }
  >();
  const value: PlanRunPorts = {
    ...overrides,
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
    baseCommit: "a".repeat(40),
    settings: {
      assignment: { role: "plan", profile: "read-only", runners: ["alpha"], failover: [] },
      template: "Fixed planner rules.",
      timeoutMs: 1_000,
      maxDataChars: 2_000,
      estimate: { inputTokens: 10, outputTokens: 5, estimated: true },
    },
    checkout: {
      open: () =>
        Promise.resolve({
          cwd: "/checkout",
          scratchDir: "/scratch",
          workspaceId: "workspace",
          release: () => {
            releases += 1;
            return Promise.resolve();
          },
        }),
    },
    checkStop: overrides.checkStop ?? (() => Promise.resolve(null)),
    agentTurn: (input) => {
      turns += 1;
      return overrideTurn === undefined
        ? Promise.resolve({ kind: "answer", text: raw(), session: { id: "turn-session" } })
        : overrideTurn(input);
    },
    repair:
      overrides.repair ??
      ((_, session) => {
        repairs += 1;
        repairedSession = session.id;
        return Promise.resolve(raw());
      }),
    nonce,
    prompt: { text: "fixed instructions" },
  };
  return { value, counts: () => ({ turns, repairs, releases, repairedSession }) };
}

test("makes one agent call and at most one repair, then releases checkout", async () => {
  const setup = ports({
    agentTurn: () =>
      Promise.resolve({ kind: "answer", text: "not a result", session: { id: "turn-session" } }),
  });
  const result = await runPlan("run-one", setup.value);
  assert.equal(result.kind, "plan");
  assert.deepEqual(setup.counts(), {
    turns: 1,
    repairs: 1,
    releases: 1,
    repairedSession: "turn-session",
  });
});

test("a repeated run id uses its stored result without another model call", async () => {
  const setup = ports();
  await runPlan("same-run", setup.value);
  await runPlan("same-run", setup.value);
  assert.deepEqual(setup.counts(), { turns: 1, repairs: 0, releases: 1, repairedSession: "" });
});

test("detects a removed label while the agent is running and releases checkout", async () => {
  let reads = 0;
  const setup = ports({
    checkStop: () => {
      reads += 1;
      return Promise.resolve(reads === 3 ? "label-gone" : null);
    },
  });
  assert.deepEqual(await runPlan("stopped-run", setup.value), {
    kind: "stopped",
    reason: "label-gone",
  });
  assert.equal(setup.counts().releases, 1);
});

test("uses the paid answer after a stop is over, also under another nonce", async () => {
  let reads = 0;
  const setup = ports({
    checkStop: () => {
      reads += 1;
      return Promise.resolve(reads === 3 || reads === 4 ? "hold" : null);
    },
  });
  const held = { kind: "stopped", reason: "hold" };
  assert.deepEqual(await runPlan("held", setup.value), held);
  assert.deepEqual(await runPlan("held", setup.value), held, "consent comes before the answer");
  const later = await runPlan("held", { ...setup.value, nonce: "planner_test_nonce_2" });
  assert.equal(later.kind, "plan");
  assert.equal(setup.counts().turns, 1);
});

test("keeps the repaired answer, not the one that could not be read", async () => {
  const setup = ports({
    agentTurn: () => Promise.resolve({ kind: "answer", text: "no", session: { id: "s" } }),
  });
  const result = await runPlan("repaired", setup.value);
  assert.equal(result.kind === "plan" && result.raw, raw());
});

test("asks again when the repair of an answer never ran, and not when it did", async () => {
  let reads = 0;
  let answer = "no";
  const setup = ports({
    checkStop: () => {
      reads += 1;
      return Promise.resolve(reads === 3 ? "hold" : null);
    },
    agentTurn: () => Promise.resolve({ kind: "answer", text: answer, session: { id: "s" } }),
    repair: () => Promise.resolve("still no"),
  });
  assert.equal((await runPlan("cut", setup.value)).kind, "stopped");
  answer = raw();
  assert.equal((await runPlan("cut", setup.value)).kind, "plan");

  let calls = 0;
  const used = ports({
    agentTurn: () => {
      calls += 1;
      return Promise.resolve({ kind: "answer", text: "no", session: { id: "s" } });
    },
    repair: () => Promise.resolve("still no"),
  });
  assert.equal((await runPlan("used", used.value)).kind, "no-usable-answer");
  assert.equal((await runPlan("used", used.value)).kind, "no-usable-answer");
  assert.equal(calls, 1);
});

test("does not end the plan for a failure that says nothing about the issue", async () => {
  let transient = true;
  let calls = 0;
  const setup = ports({
    agentTurn: () => {
      calls += 1;
      return Promise.resolve({ kind: "failed", reason: "rate-limited", transient });
    },
  });
  assert.equal((await runPlan("limited", setup.value)).kind, "interrupted");
  transient = false;
  assert.equal((await runPlan("limited", setup.value)).kind, "no-usable-answer");
  assert.equal((await runPlan("limited", setup.value)).kind, "no-usable-answer");
  assert.equal(calls, 2);
});

test("asks again under the same run id once there is budget", async () => {
  let budget = false;
  const setup = ports({
    agentTurn: () =>
      Promise.resolve(
        budget ? { kind: "answer", text: raw(), session: { id: "s" } } : { kind: "out-of-budget" },
      ),
  });
  assert.deepEqual(await runPlan("poor", setup.value), { kind: "out-of-budget" });
  budget = true;
  assert.equal((await runPlan("poor", setup.value)).kind, "plan");
});

test("releases checkout when the agent call throws", async () => {
  const setup = ports({
    agentTurn: () => Promise.reject(new Error("stopped")),
  });
  await assert.rejects(runPlan("failed-run", setup.value));
  assert.equal(setup.counts().releases, 1);
});
