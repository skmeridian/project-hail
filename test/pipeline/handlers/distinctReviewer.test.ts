import assert from "node:assert/strict";
import { test } from "node:test";

import { RunnersPausedError } from "../../../src/core/types.js";
import { FIX_AUTHOR_EFFECT, startOfOwnPush } from "../../../src/pipeline/handlers/fixAuthor.js";
import { createFixHandler } from "../../../src/pipeline/handlers/fix.js";
import { createReviewHandler } from "../../../src/pipeline/handlers/review.js";
import { answer, fails, fakeRunner, notices, THREAD, world } from "./support.js";
import type { World, WorldOptions } from "./support.js";

const reviewed = (verdict: "pass" | "changes") =>
  answer((request) => ({
    verdict,
    head: request.headSha,
    summary: "Read.",
    findings:
      verdict === "pass"
        ? []
        : [
            {
              id: "F1",
              severity: "MAJOR",
              title: "Off by one",
              body: "Fix it.",
              category: "correctness",
            },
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
/** The runner of every run so far, in order. */
const ranOn = (w: World): string[] => w.runs.started.map((run) => run.runner);

/** A pull request whose head was just pushed by Hail's fixer, which ran on `alpha`. */
async function afterFix(options: WorldOptions): Promise<World> {
  const w = world(options);
  const before = w.head();
  w.agents.script(reviewed("changes"));
  w.agents.script(fixed);
  await review(w);
  await fix(w);
  assert.notEqual(w.head(), before, "the fix was pushed");
  assert.equal(ranOn(w)[1], "alpha", "alpha wrote it");
  return w;
}
const TWO = [fakeRunner("alpha"), fakeRunner("beta")];

test("the agent that wrote the head does not review it; the next one does", async () => {
  const w = await afterFix({ runners: TWO });
  w.agents.script(reviewed("pass"));
  assert.equal((await review(w)).reason, "review-pass");
  assert.deepEqual(ranOn(w), ["alpha", "alpha", "beta"]);
});

test("the author is not used as a failover either: the review waits for the other agent", async () => {
  const w = await afterFix({ runners: TWO, roleRunners: ["alpha"], failover: ["beta", "alpha"] });
  w.agents.script(fails("usage-exhausted"));
  await assert.rejects(review(w), RunnersPausedError);
  assert.deepEqual(ranOn(w), ["alpha", "alpha", "beta"], "alpha never stood in");
});

test("an agent that began the fix before a failover counts as an author too", async () => {
  const w = world({ runners: TWO, roleRunners: ["alpha"], failover: ["beta"] });
  w.agents.script(reviewed("changes"));
  w.agents.script(fails("usage-exhausted"));
  w.agents.script(fixed);
  await review(w);
  await fix(w);
  await w.breakers.close("runner", "alpha", "mona");
  const row = await w.effects.get(THREAD, FIX_AUTHOR_EFFECT, w.head());
  assert.deepEqual(row?.detail?.["runners"], ["alpha", "beta"]);
  assert.equal((await review(w)).reason, "no-usable-runner");
});

test("a fix records every commit the push brings before the push is sent", async () => {
  const w = world({ runners: [fakeRunner("alpha")], roleRunners: ["alpha"] });
  const head = "e".repeat(40);
  const earlier = "d".repeat(40);
  w.fixCheckouts.brought = [head, earlier];
  w.fixCheckouts.pushOutcome = { kind: "pushed", head, files: 1 };
  let recorded: unknown;
  w.fixCheckouts.duringInspect = async () => {
    const row = await w.effects.get(THREAD, FIX_AUTHOR_EFFECT, head);
    recorded = row?.detail?.["commits"];
  };
  w.agents.script(reviewed("changes"));
  w.agents.script(fixed);
  await review(w);
  await fix(w);
  assert.deepEqual(recorded, [head, earlier]);
  assert.equal(w.fixCheckouts.calls.includes("broughtCommits"), false);
});

test("the push is on record with the commit the fix began at, and only once it is certain", async () => {
  const w = world({ runners: TWO, roleRunners: ["alpha"] });
  const before = w.head();
  w.agents.script(reviewed("changes"));
  w.agents.script(fixed);
  await review(w);
  await fix(w);
  assert.notEqual(w.head(), before);
  assert.equal(await startOfOwnPush(w.effects, THREAD, w.head()), before);
  assert.equal(await startOfOwnPush(w.effects, THREAD, before), null, "somebody else's commit");
  const other = "f".repeat(40);
  await w.effects.reserve(THREAD, FIX_AUTHOR_EFFECT, other);
  assert.equal(await startOfOwnPush(w.effects, THREAD, other), null, "never confirmed");
});

test("an agent that only ran the repair turn counts as an author too", async () => {
  const w = world({ runners: TWO, roleRunners: ["alpha"], failover: ["beta"] });
  w.agents.script(reviewed("changes"));
  w.agents.script(async () => {
    // Alpha answers without a result block and is paused before the repair turn.
    const pause = { reason: "usage-exhausted", until: null, nextProbeAt: null, detail: {} };
    await w.breakers.open({ scope: "runner", scopeId: "alpha", ...pause });
    return { finalMessage: "I fixed it." };
  });
  w.agents.script(fixed);
  await review(w);
  await fix(w);
  const row = await w.effects.get(THREAD, FIX_AUTHOR_EFFECT, w.head());
  assert.deepEqual(row?.detail?.["runners"], ["alpha", "beta"]);
});

test("who built the change does not review it after somebody else fixed it", async () => {
  const three = [...TWO, fakeRunner("gamma")];
  const w = world({ runners: three, roleRunners: ["alpha"], failover: ["beta", "gamma"] });
  const build = { runners: ["beta"], startHead: w.head(), commits: [w.head()], build: true };
  await w.effects.reserve(THREAD, FIX_AUTHOR_EFFECT, w.head());
  await w.effects.confirm(THREAD, FIX_AUTHOR_EFFECT, w.head(), build);
  w.agents.script(reviewed("changes"));
  w.agents.script(fixed);
  await review(w);
  await fix(w);
  w.agents.script(reviewed("pass"));
  await review(w);
  assert.deepEqual(ranOn(w), ["alpha", "alpha", "gamma"]);
});

test("with one agent the review stops with one notice that says what to change", async () => {
  const w = await afterFix({});
  const outcome = await review(w);
  assert.equal(outcome.reason, "no-usable-runner");
  assert.equal(notices(outcome).length, 1);
  assert.match(JSON.stringify(notices(outcome)), /distinct_from_fixer/u);
  assert.equal(ranOn(w).length, 2, "nothing was run");
});

test("with the setting off, the author reviews its own change", async () => {
  const w = await afterFix({ distinctFromFixer: "off" });
  w.agents.script(reviewed("pass"));
  assert.equal((await review(w)).reason, "review-pass");
  assert.deepEqual(ranOn(w), ["alpha", "alpha", "alpha"]);
});

test("prefer: another agent reviews when one can run, else the author, with one log line", async () => {
  const same = (w: World) => w.log.events.filter((entry) => entry.name === "assignment.same-agent");
  const two = await afterFix({ runners: TWO, distinctFromFixer: "prefer" });
  two.agents.script(reviewed("pass"));
  await review(two);
  assert.deepEqual(ranOn(two), ["alpha", "alpha", "beta"]);
  assert.equal(same(two).length, 0);

  const one = await afterFix({ distinctFromFixer: "prefer" });
  one.agents.script(reviewed("pass"));
  assert.equal((await review(one)).reason, "review-pass");
  assert.deepEqual(ranOn(one), ["alpha", "alpha", "alpha"]);
  assert.equal(same(one).length, 1);

  const paused = await afterFix({ runners: TWO, distinctFromFixer: "prefer" });
  const pause = { reason: "usage-exhausted", until: null, nextProbeAt: null, detail: {} };
  await paused.breakers.open({ scope: "runner", scopeId: "beta", ...pause });
  paused.agents.script(reviewed("pass"));
  await review(paused);
  assert.deepEqual(ranOn(paused), ["alpha", "alpha", "alpha"], "it does not wait for beta");
});

test("a head a person pushed excludes nobody, even after an earlier fix", async () => {
  const w = await afterFix({});
  w.host.pushHead(w.pr, "9".repeat(40));
  w.agents.script(reviewed("pass"));
  assert.equal((await review(w)).reason, "review-pass");
});

test("the author is recorded before the push, so a crash right after it loses nothing", async () => {
  const w = world();
  w.agents.script(reviewed("changes"));
  w.agents.script(fixed);
  await review(w);
  w.fixCheckouts.onPushed = (head) => {
    w.host.pushHead(w.pr, head);
    throw new Error("the worker was killed");
  };
  await assert.rejects(fix(w), /killed/u);
  assert.equal((await review(w)).reason, "no-usable-runner");
});

test("a fix that commits nothing does not make its agent the author of the head", async () => {
  const w = world();
  w.agents.script(reviewed("changes"));
  w.agents.script(fixed);
  await review(w);
  w.fixCheckouts.pushOutcome = { kind: "nothing-to-push", head: w.head() };
  await fix(w);
  assert.equal(await w.effects.get(THREAD, FIX_AUTHOR_EFFECT, w.head()), null);
});

test("a record that names nobody fails the review instead of allowing everyone", async () => {
  const w = world();
  await w.effects.reserve(THREAD, FIX_AUTHOR_EFFECT, w.head());
  await w.effects.confirm(THREAD, FIX_AUTHOR_EFFECT, w.head(), {});
  await assert.rejects(review(w), /names no agent/u);
  assert.equal(ranOn(w).length, 0);
});
