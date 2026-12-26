import assert from "node:assert/strict";
import { test } from "node:test";

import type { VerdictRecord } from "../../../src/core/types.js";
import { createFixHandler } from "../../../src/pipeline/handlers/fix.js";
import { createReviewHandler } from "../../../src/pipeline/handlers/review.js";
import { reviewersAt, reviewTurns } from "../../../src/pipeline/handlers/turns.js";
import { answer, fails, fakeRunner, notices, THREAD, world } from "./support.js";
import type { World, WorldOptions } from "./support.js";

const changes = answer((request) => ({
  verdict: "changes",
  head: request.headSha,
  summary: "Read.",
  findings: [
    { id: "F1", severity: "MAJOR", title: "Off by one", body: "Fix it.", category: "correctness" },
  ],
}));
const COMMIT = "c".repeat(40);
const fixed = answer((request) => ({
  summary: "Fixed.",
  startHead: request.headSha,
  commits: [COMMIT],
  dispositions: [{ finding: "F1", kind: "fixed", sha: COMMIT }],
  evidence: [],
  threadReplies: [],
}));

const review = (w: World) => createReviewHandler(w.deps)(w.context("run.internal-review"));
const fix = (w: World) => createFixHandler(w.deps)(w.context("run.fixer"));
const ranOn = (w: World): string[] => w.runs.started.map((run) => run.runner);
const [ALPHA, BETA, GAMMA] = [fakeRunner("alpha"), fakeRunner("beta"), fakeRunner("gamma")];
const apart = { distinctFromReviewer: "require" } as const;

/** Plays rounds of a review that asks for changes and the fix that answers it. */
async function rounds(options: WorldOptions, count: number): Promise<World> {
  const w = world(options);
  for (let round = 0; round < count; round += 1) {
    w.agents.script(changes, fixed);
    await review(w);
    await fix(w);
  }
  return w;
}

test("three rotating agents: author, reviewer and fixer always differ and all of them get turns", async () => {
  const w = await rounds({ runners: [ALPHA, BETA, GAMMA], rotateEveryRounds: 1, ...apart }, 4);
  const ran = ranOn(w);
  assert.equal(ran.length, 8);
  ran.forEach((id, turn) => {
    if (turn > 0) assert.notEqual(id, ran[turn - 1], `turn ${String(turn)} of ${ran.join(", ")}`);
  });
  assert.equal(new Set(ran.filter((_, turn) => turn % 2 === 0)).size, 3, "every agent reviews");
  assert.equal(new Set(ran.filter((_, turn) => turn % 2 === 1)).size, 3, "every agent fixes");
});

test("two agents keep their seats, and with one the fix stops with one notice", async () => {
  const w = await rounds({ runners: [ALPHA, BETA], rotateEveryRounds: 1, ...apart }, 2);
  assert.deepEqual(ranOn(w), ["alpha", "beta", "alpha", "beta"]);

  const one = world(apart);
  one.agents.script(changes);
  await review(one);
  const stopped = await fix(one);
  assert.equal(stopped.reason, "no-usable-runner");
  assert.equal(notices(stopped).length, 1);
  assert.match(JSON.stringify(notices(stopped)), /fix\.distinct_from_reviewer/u);
  assert.deepEqual(ranOn(one), ["alpha"], "nothing was run");
});

test("prefer lets the only agent answer its own findings, and says so once", async () => {
  const w = await rounds({ distinctFromReviewer: "prefer" }, 1);
  assert.deepEqual(ranOn(w), ["alpha", "alpha"]);
  const same = w.log.events.filter((entry) => entry.name === "assignment.same-agent");
  assert.deepEqual(
    same.map((entry) => entry.fields?.["setting"]),
    ["fix.distinct_from_reviewer"],
  );
});

test("a failover uses up the paused agent's turn in both roles", async () => {
  const w = world({
    runners: [ALPHA, BETA, GAMMA],
    roleRunners: ["alpha", "beta"],
    failover: ["gamma"],
    rotateEveryRounds: 1,
    distinctFromFixer: "off",
  });
  w.agents.script(fails("usage-exhausted"), changes, fixed, changes, fixed);
  await review(w);
  await fix(w);
  await review(w);
  await fix(w);
  assert.deepEqual(ranOn(w), ["alpha", "gamma", "gamma", "beta", "beta"]);
});

test("whose turn it was comes from the verdict log: carried verdicts are none, stand-ins name theirs", () => {
  const row = (extra: Partial<VerdictRecord>): VerdictRecord => ({
    ...{ threadKey: THREAD, headSha: "1".repeat(40), source: "internal", verdict: "changes" },
    ...{ cycle: 1, detail: {}, recordedAt: new Date(0) },
    ...extra,
  });
  const rows = [
    row({ runner: "alpha" }),
    row({ runner: "gamma", detail: { turnOf: "beta" } }),
    row({ runner: "alpha", carriedFrom: "2".repeat(40) }),
  ];
  assert.deepEqual(reviewTurns(rows), ["alpha", "beta"]);

  const head = "1".repeat(40);
  const agent = row({ source: "second", runner: "beta", seq: 2 });
  assert.deepEqual(reviewersAt([row({ runner: "alpha", seq: 1 }), agent], head), ["alpha", "beta"]);
  assert.deepEqual(reviewersAt([agent, row({ ...agent, verdict: "pass", seq: 3 })], head), []);
  assert.deepEqual(
    reviewersAt([row({ source: "hosted" })], head),
    [],
    "a hosted reviewer has no id",
  );
  assert.throws(() => reviewersAt([row({})], head), /names no agent/u);
});
