// A person answers "superseded" with the command `review`: one more review, without the question, that counts.
import assert from "node:assert/strict";
import { test } from "node:test";

import type { OutcomeWithFollowUps } from "../../../src/core/followUps.js";
import type { Actor } from "../../../src/forge/types.js";
import { commandHandler } from "../../../src/pipeline/handlers/command.js";
import { APPROVAL_EFFECT } from "../../../src/pipeline/handlers/command.js";
import type { BaseChanges } from "../../../src/pipeline/handlers/ports.js";
import { createReviewHandler } from "../../../src/pipeline/handlers/review.js";
import { STILL_NEEDED_EFFECT } from "../../../src/pipeline/handlers/stillNeeded.js";
import { BOB, MONA } from "./harness.js";
import { answer, followUpKinds, notices, THREAD, world } from "./support.js";
import type { ScriptedStep, World } from "./support.js";

const at = (blob: string): BaseChanges => ({
  ...{ mergeBase: "a".repeat(40), baseTip: "b".repeat(40) },
  files: [{ path: "src/widget.ts", blob: blob.repeat(40), diff: "+on the base", partial: false }],
});
const QUESTION = /## Is this change still needed\?/u;

function review(category?: string): ScriptedStep {
  const finding = { id: "F1", severity: "MAJOR", title: "Point", body: "See." };
  return answer((request) => ({
    ...{ verdict: category === undefined ? "pass" : "changes", head: request.headSha },
    ...{ summary: "Read it.", findings: category === undefined ? [] : [{ ...finding, category }] },
  }));
}

const run = (w: World, payload = {}) =>
  createReviewHandler(w.deps)(w.context("run.internal-review", payload));

async function say(w: World, author: Actor, body: string): Promise<OutcomeWithFollowUps> {
  w.clock.advance(60_000);
  const comment = w.host.addComment({ kind: "pr", ...w.pr }, author, body);
  return commandHandler(w.deps)(w.context("comment", { commentId: comment.id }));
}

/** Opts the pull request in and lets the router see its head, as an event would; its own first step is set aside. */
async function seen(w: World): Promise<World> {
  await w.harness.optIns.open(THREAD, w.clock.now().toISOString());
  await w.harness.run(w.harness.jobFor("pr.labeled", w.pr));
  await w.harness.store.supersedeQueued(THREAD, "test");
  return w;
}

/** A pull request whose review found it superseded. */
async function superseded(): Promise<World> {
  const w = await seen(world());
  w.checkouts.baseChanges = at("1");
  w.agents.script(review("superseded"));
  const outcome = await run(w);
  assert.match(JSON.stringify(notices(outcome)[0]?.["actions"]), /comment `bot:review`/u);
  return w;
}

test("a maintainer's `review` leads to one more review without the question, and it counts", async () => {
  const w = await superseded();
  // Without an answer a repeated job only says the same again.
  assert.deepEqual(followUpKinds(await run(w)), ["run.notice"]);
  assert.equal(w.agents.calls.length, 1);

  assert.deepEqual(followUpKinds(await say(w, MONA, "bot:review")), ["run.internal-review"]);
  w.agents.script(review());
  const second = await run(w);
  assert.equal(second.reason, "review-pass");
  assert.deepEqual(followUpKinds(second), ["run.external-review"]);
  assert.doesNotMatch(w.agents.calls[1]?.request.prompt ?? "", QUESTION);
  assert.equal(w.verdicts.rows.at(-1)?.verdict, "pass");
  assert.equal(w.verdicts.rows.at(-1)?.headSha, w.head());
  assert.equal(w.posted().filter((body) => /eview of /u.test(body)).length, 2, "both are posted");

  // A repeated job posts nothing more and goes the same way.
  assert.equal((await run(w)).reason, "review-pass");
  assert.equal(w.agents.calls.length, 2);
  assert.equal(w.posted().filter((body) => /eview of /u.test(body)).length, 2);
  // It is no approval of a merge.
  assert.deepEqual(
    w.effects.all().filter(({ kind }) => kind === APPROVAL_EFFECT),
    [],
  );
});

test("the answer holds for later commits, until the base changes these files once more", async () => {
  const w = await superseded();
  await say(w, MONA, "bot:review");
  w.agents.script(review("correctness"), review("correctness"), review());
  const asked: boolean[] = [];
  const next = async (): Promise<void> => {
    await run(w);
    asked.push(QUESTION.test(w.agents.calls.at(-1)?.request.prompt ?? ""));
    w.host.pushHead(w.pr);
  };
  await next();
  await next();
  w.checkouts.baseChanges = at("2");
  await next();
  assert.deepEqual(asked, [false, false, true]);
});

test("the answer reaches the review of this branch, also after a newer one on another branch", async () => {
  const w = await superseded();
  w.host.editPr(w.pr, { baseBranch: "release" });
  w.checkouts.baseChanges = null;
  w.agents.script(review(), review());
  assert.equal(
    (await run(w)).reason,
    "review-pass",
    "what the other branch holds says nothing here",
  );

  w.host.editPr(w.pr, { baseBranch: "main" });
  w.checkouts.baseChanges = at("1");
  assert.deepEqual(followUpKinds(await run(w)), ["run.notice"]);
  assert.equal(w.agents.calls.length, 2);

  await say(w, MONA, "bot:review");
  assert.equal((await run(w)).reason, "review-pass");
  assert.equal(w.agents.calls.length, 3);
  assert.doesNotMatch(w.agents.calls[2]?.request.prompt ?? "", QUESTION);
  assert.equal(
    w.posted().filter((body) => /eview of /u.test(body)).length,
    3,
    "each is posted once",
  );
});

test("an account without the role cannot answer", async () => {
  const w = await superseded();
  await say(w, BOB, "bot:review");
  assert.deepEqual(followUpKinds(await run(w)), ["run.notice"]);
  assert.equal(w.agents.calls.length, 1);
  assert.equal(w.effects.all().filter(({ kind }) => kind === STILL_NEEDED_EFFECT).length, 0);
});

test("`review` at a commit with an ordinary finding is no answer to that question", async () => {
  const w = await seen(world());
  w.agents.script(review("correctness"), review("correctness"));
  await run(w);
  await say(w, MONA, "bot:review");
  assert.deepEqual(followUpKinds(await run(w)), ["run.fixer"]);
  assert.equal(w.effects.all().filter(({ kind }) => kind === STILL_NEEDED_EFFECT).length, 0);
});

test("a stored commit of shadow mode is answered at the head a person can see", async () => {
  const w = world({ distinctFromFixer: "off" });
  w.harness.mode = "shadow";
  await seen(w);
  const commit = "c".repeat(40);
  const files = [{ path: "src/widget.ts", status: "modified" as const }];
  const diff = "diff --git a/src/widget.ts b/src/widget.ts\n@@ -1 +1 @@\n-old\n+new\n";
  w.unpushedCheckouts.commits.set(commit, { files, diff });
  w.unpushedCheckouts.baseChanges = at("1");
  const payload = { headSha: w.head(), unpushedSha: commit };
  w.agents.script(review("superseded"), review());
  assert.equal(notices(await run(w, payload))[0]?.["reason"], "change-superseded");

  const [job, ...others] = (await say(w, MONA, "bot:review")).followUps ?? [];
  assert.deepEqual([job?.payload, others], [payload, []]);
  assert.deepEqual(followUpKinds(await run(w, payload)), ["run.merge"], "on to the gate");
  assert.doesNotMatch(w.agents.calls[1]?.request.prompt ?? "", QUESTION);
});
