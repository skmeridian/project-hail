import assert from "node:assert/strict";
import { test } from "node:test";

import { createFixHandler } from "../../../src/pipeline/handlers/fix.js";
import { holdWords } from "../../../src/util/holdTag.js";
import { verdictDetail } from "../../../src/pipeline/handlers/reviewPrompt.js";
import { THREAD, answer, followUpKinds, notices, world } from "./support.js";
import type { ScriptedStep, World } from "./support.js";
import { ON_MAIN } from "../../fakes/reviewedBase.js";

const COMMIT = "c".repeat(40);
const MONA = { id: "u-mona", login: "mona" };

const run = (w: World) => createFixHandler(w.deps)(w.context("run.fixer"));
const hold = (w: World) => w.harness.holds.place(THREAD, "comment:1", "held by command", MONA);

/** A pull request with one internal finding to fix. */
async function ready(): Promise<World> {
  const w = world();
  const finding = {
    id: "F1",
    severity: "MAJOR",
    title: "Off by one",
    body: "Stops early.",
  } as const;
  await w.verdicts.record({
    ...{ threadKey: THREAD, headSha: w.head(), source: "internal", verdict: "changes", cycle: 0 },
    detail: { ...verdictDetail("Reviewed.", [finding], false), ...ON_MAIN },
  });
  return w;
}

/** A finished fix, with something that happens while the agent works. */
function fixed(meanwhile: () => unknown = () => undefined): ScriptedStep {
  const step = answer((request) => ({
    ...{ summary: "Fixed.", startHead: request.headSha, commits: [COMMIT] },
    ...{ evidence: [], threadReplies: [] },
    dispositions: [
      { finding: "F1", kind: "fixed", sha: COMMIT, test: "test/a.test.ts", testName: "counts" },
    ],
  }));
  return (runner, request) => {
    meanwhile();
    return step(runner, request);
  };
}

const pushes = (w: World): string[] =>
  w.fixCheckouts.calls.filter((call) => call.startsWith("push"));

test("on a held pull request the fixer does not start, and one notice says how to lift the hold", async () => {
  const w = await ready();
  await hold(w);
  const outcome = await run(w);

  assert.equal(w.agents.calls.length, 0);
  assert.equal(w.fixCheckouts.acquired.length, 0);
  assert.deepEqual(followUpKinds(outcome), ["run.notice"]);
  const [notice] = notices(outcome);
  assert.equal(notice?.["notice"], "gate-blocked");
  assert.equal(notice?.["reason"], "hold");
  assert.match(JSON.stringify(notice), /`bot:unhold`/u);

  await w.harness.holds.lift(THREAD, "comment:1", MONA);
  w.agents.script(fixed());
  assert.equal((await run(w)).reason, "fix-pushed", "a lifted hold stops nothing");
});

test("a hold placed while the fixer runs stops the push, and the work is kept", async () => {
  const w = await ready();
  const before = w.head();
  w.agents.script(fixed(() => hold(w)));
  const outcome = await run(w);

  assert.equal(w.agents.calls.length, 1);
  assert.deepEqual(pushes(w), []);
  assert.equal(w.head(), before);
  assert.ok(w.fixCheckouts.calls.includes("preserve"));
  assert.equal(w.fixCheckouts.released, 1);
  assert.deepEqual(w.posted(), []);
  assert.deepEqual(followUpKinds(outcome), ["run.notice"]);
  assert.equal(notices(outcome)[0]?.["reason"], "hold");
});

test("a hold comment that no job has handled stops the push", async () => {
  const w = await ready();
  w.agents.script(fixed(() => w.host.addComment({ kind: "pr", ...w.pr }, MONA, "bot:hold")));
  const outcome = await run(w);
  assert.deepEqual(pushes(w), []);
  assert.ok(w.fixCheckouts.calls.includes("preserve"));
  assert.equal(notices(outcome)[0]?.["reason"], "hold");
});

test("holds that cannot be read count as a hold", async (t) => {
  await t.test("at the start: nothing runs", async () => {
    const w = await ready();
    w.harness.holds.failReads = true;
    await assert.rejects(run(w));
    assert.equal(w.agents.calls.length, 0);
  });
  await t.test("before the push: nothing is pushed and the work is kept", async () => {
    const w = await ready();
    w.agents.script(fixed(() => (w.harness.holds.failReads = true)));
    await assert.rejects(run(w));
    assert.deepEqual(pushes(w), []);
    assert.ok(w.fixCheckouts.calls.includes("preserve"));
  });
});

test("a hold marker in the description holds the fixer too", async (t) => {
  const MARKER = '<!-- bot:hold-merge reason="wait for @bob" -->';
  await t.test("at the start", async () => {
    const w = await ready();
    w.host.editPr(w.pr, { body: MARKER });
    const outcome = await run(w);
    assert.equal(w.agents.calls.length, 0);
    const notice = JSON.stringify(notices(outcome)[0]);
    assert.match(notice, /holds the merge with `bot:hold-merge` on line 1\. Remove it there/u);
    assert.doesNotMatch(notice, /bob/u, "the reason is untrusted");
  });
  await t.test("written while the fixer runs: nothing is pushed", async () => {
    const w = await ready();
    w.agents.script(
      fixed(() => {
        w.host.editPr(w.pr, { body: MARKER });
      }),
    );
    const outcome = await run(w);
    assert.deepEqual(pushes(w), []);
    assert.ok(w.fixCheckouts.calls.includes("preserve"));
    assert.equal(notices(outcome)[0]?.["reason"], "hold");
  });
});

test("the configured word and the default one in the description hold the fixer, and the line is named", async () => {
  for (const [tag, line, named] of [
    ["bot:hold-merge", "bot:hold-merge", "`bot:hold-merge`"],
    ["loop:wait", "- Loop:Wait", "`loop:wait` or `bot:hold-merge`"],
    ["loop:wait", "bot:hold-merge", "`loop:wait` or `bot:hold-merge`"],
  ] as const) {
    const w = await ready();
    const { settings } = w.harness;
    assert.ok(settings !== null);
    w.harness.settings = { ...settings, holdMarkers: holdWords(tag, true) };
    w.host.editPr(w.pr, { body: `Adds a widget.\r\n\r\n${line}\r\n` });
    const outcome = await run(w);
    assert.equal(w.agents.calls.length, 0);
    assert.match(JSON.stringify(notices(outcome)[0]), new RegExp(`with ${named} on line 3`, "u"));
  }
});
