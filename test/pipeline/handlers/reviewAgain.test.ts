// The command `review` at a commit whose review asks for changes: one more review, which counts.
import assert from "node:assert/strict";
import { test } from "node:test";

import type { OutcomeWithFollowUps } from "../../../src/core/followUps.js";
import type { Actor } from "../../../src/forge/types.js";
import { commandHandler } from "../../../src/pipeline/handlers/command.js";
import { createReviewHandler } from "../../../src/pipeline/handlers/review.js";
import { BOB, MONA } from "./harness.js";
import { THREAD, answer, followUpKinds, world } from "./support.js";
import type { ScriptedStep, World } from "./support.js";

function review(verdict: "pass" | "changes"): ScriptedStep {
  const finding = { id: "F1", severity: "MAJOR", title: "Point", body: "See." };
  return answer((request) => ({
    ...{ verdict, head: request.headSha, summary: "Read it." },
    findings: verdict === "pass" ? [] : [finding],
  }));
}

const run = (w: World) => createReviewHandler(w.deps)(w.context("run.internal-review"));
const reviews = (w: World): number => w.posted().filter((body) => /eview of /u.test(body)).length;

async function say(w: World, author: Actor, body: string): Promise<OutcomeWithFollowUps> {
  w.clock.advance(60_000);
  const comment = w.host.addComment({ kind: "pr", ...w.pr }, author, body);
  return commandHandler(w.deps)(w.context("comment", { commentId: comment.id }));
}

/** An opted-in pull request whose commit was reviewed with this verdict. */
async function reviewed(verdict: "pass" | "changes"): Promise<World> {
  const w = world();
  await w.harness.optIns.open(THREAD, w.clock.now().toISOString());
  await w.harness.run(w.harness.jobFor("pr.labeled", w.pr));
  await w.harness.store.supersedeQueued(THREAD, "test");
  w.agents.script(review(verdict));
  await run(w);
  return w;
}

test("a maintainer's `review` leads to one more review of the commit, which counts and is posted", async () => {
  const w = await reviewed("changes");
  assert.equal(
    (await run(w)).reason,
    "review-changes",
    "a repeated job repeats the stored verdict",
  );
  assert.equal(w.agents.calls.length, 1);

  assert.deepEqual(followUpKinds(await say(w, MONA, "bot:review")), ["run.internal-review"]);
  w.agents.script(review("pass"));
  assert.equal((await run(w)).reason, "review-pass");
  assert.equal(w.verdicts.rows.at(-1)?.verdict, "pass");
  assert.equal(reviews(w), 2, "both are posted");

  assert.equal((await run(w)).reason, "review-pass");
  assert.equal(w.agents.calls.length, 2, "one command, one review");
  assert.equal(reviews(w), 2);
});

test("each request leads to one review with a post of its own, also when it asks for changes again", async () => {
  const w = await reviewed("changes");
  for (const count of [2, 3]) {
    await say(w, MONA, "bot:review");
    w.agents.script(review("changes"));
    await run(w);
    await run(w);
    assert.equal(w.agents.calls.length, count);
    assert.equal(reviews(w), count);
  }
});

test("a pass stands, a stranger cannot ask, and a request is about the commit it was made at", async () => {
  const passed = await reviewed("pass");
  await say(passed, MONA, "bot:review");
  await run(passed);
  assert.equal(passed.agents.calls.length, 1);

  const asked = await reviewed("changes");
  await say(asked, BOB, "bot:review");
  await run(asked);
  assert.equal(asked.agents.calls.length, 1);

  const moved = await reviewed("changes");
  await say(moved, MONA, "bot:review");
  moved.host.pushHead(moved.pr);
  moved.agents.script(review("changes"));
  await run(moved);
  await run(moved);
  assert.equal(
    moved.agents.calls.length,
    2,
    "the new commit gets its own review and no second one",
  );
});
