// Is the change still needed? The host asks only when the base changed the same files, and a person decides.
import assert from "node:assert/strict";
import { test } from "node:test";

import { createFixHandler } from "../../../src/pipeline/handlers/fix.js";
import { createReviewHandler } from "../../../src/pipeline/handlers/review.js";
import { storedFindings } from "../../../src/pipeline/handlers/reviewPrompt.js";
import { afterVerdict } from "../../../src/pipeline/handlers/reviewPost.js";
import {
  baseChangeBlocks,
  settleSuperseded,
  STILL_NEEDED_QUESTION,
} from "../../../src/pipeline/handlers/superseded.js";
import type { BaseChanges } from "../../../src/pipeline/handlers/ports.js";
import { answer, followUpKinds, notices, world } from "./support.js";
import type { ScriptedStep, World, WorldOptions } from "./support.js";

const BASE = "b".repeat(40);
const CHANGES: BaseChanges = {
  mergeBase: "a".repeat(40),
  baseTip: BASE,
  files: [
    {
      ...{ path: "src/widget.ts", blob: "1".repeat(40) },
      diff: "diff --git a/src/widget.ts b/src/widget.ts\n@@ -1 +1 @@\n-old\n+bounded by the base\n",
      partial: false,
    },
    { path: "src/wide.ts", blob: "2".repeat(40), diff: null, partial: false },
  ],
};
const QUESTION = /## Is this change still needed\?/u;

interface Seed {
  readonly severity: string;
  readonly category: string;
}
const SUPERSEDED: Seed = { severity: "MAJOR", category: "superseded" };
const BUG: Seed = { severity: "BLOCKER", category: "correctness" };

function review(...seeds: readonly Seed[]): ScriptedStep {
  return answer((request) => ({
    verdict: seeds.length === 0 ? "pass" : "changes",
    head: request.headSha,
    summary: "Read it.",
    findings: seeds.map((seed, index) => ({
      ...{ id: `F${String(index + 1)}`, title: `Point ${String(index + 1)}`, body: "See." },
      ...{ file: "src/widget.ts", line: 1, ...seed },
    })),
  }));
}

const moved = (options?: WorldOptions): World => {
  const w = world(options);
  w.checkouts.baseChanges = CHANGES;
  return w;
};
const run = (w: World) => createReviewHandler(w.deps)(w.context("run.internal-review"));
const promptOf = (w: World): string => w.agents.calls.at(-1)?.request.prompt ?? "";

test("a base that left the files alone changes nothing in the prompt", async () => {
  const w = world();
  w.agents.script(review());
  assert.equal((await run(w)).reason, "review-pass");
  assert.doesNotMatch(promptOf(w), QUESTION);
  assert.doesNotMatch(promptOf(w), /base branch/iu);
  const plain = w.verdicts.rows[0]?.promptVersion;

  const asked = moved();
  asked.agents.script(review());
  await run(asked);
  assert.notEqual(
    asked.verdicts.rows[0]?.promptVersion,
    plain,
    "other instructions, other version",
  );
});

test("a base that changed the same files: the question, with their text as data only", async () => {
  const w = moved();
  w.agents.script(review());
  assert.equal((await run(w)).reason, "review-pass", "being behind is no finding by itself");
  const prompt = promptOf(w);
  const dataAt = prompt.indexOf("## Data");
  const askedAt = prompt.search(QUESTION);
  assert.ok(askedAt > 0 && askedAt < dataAt);
  assert.ok(prompt.indexOf("bounded by the base") > dataAt);
  assert.ok(prompt.indexOf("src/wide.ts (name only)") > dataAt);
  assert.match(w.posted()[0] ?? "", /The base branch also changed 2 files of this pull request/u);
  assert.deepEqual(w.verdicts.rows[0]?.coverage?.truncated, false, "it is not part of the change");
  assert.deepEqual(w.checkouts.baseLimits, [{ maxFiles: 20, maxLines: 200 }]);
  assert.deepEqual(
    w.log.events.filter(({ name }) => name === "review.base-changed").map(({ fields }) => fields),
    [{ head: w.head(), base: BASE, files: 2, shown: 1, asked: true }],
  );
});

test("a base with no commit in common is a doubt that the review says, never a base that did nothing", async () => {
  const w = world();
  w.checkouts.baseChanges = "unknown";
  w.agents.script(review());
  await run(w);
  assert.doesNotMatch(promptOf(w), QUESTION, "there is nothing to show, so nothing is asked");
  assert.match(w.posted()[0] ?? "", /could not tell whether the base branch changed files/u);
  assert.ok(w.log.events.some(({ name }) => name === "review.no-common-commit"));
  assert.doesNotMatch(JSON.stringify(w.verdicts.rows[0]?.detail), /stillNeededGiven/u);
});

test("the same question is asked once, and again when the base goes on with these files", async () => {
  const w = moved();
  w.agents.script(review(BUG), review(BUG), review(BUG));
  const asked: boolean[] = [];
  const next = async (): Promise<void> => {
    w.host.pushHead(w.pr);
    await run(w);
    asked.push(QUESTION.test(promptOf(w)));
  };
  await next();
  await next();
  const [first, ...others] = CHANGES.files;
  assert.ok(first !== undefined);
  const files = [{ ...first, blob: "3".repeat(40) }, ...others];
  w.checkouts.baseChanges = { ...CHANGES, files };
  await next();
  assert.deepEqual(asked, [true, false, true]);
});

test("a change found superseded is asked about again at the next head", async () => {
  const w = moved();
  w.agents.script(review(SUPERSEDED), review());
  await run(w);
  w.host.pushHead(w.pr);
  await run(w);
  assert.match(promptOf(w), QUESTION);
  assert.doesNotMatch(promptOf(w), /Point 1/u, "it is no prior finding to be repeated");
});

test("switched off, the base is not even read", async () => {
  const w = moved();
  assert.ok(w.agent.settings !== null);
  w.agent.settings = { ...w.agent.settings, baseChanges: null };
  w.agents.script(review());
  await run(w);
  assert.deepEqual(w.checkouts.baseLimits, []);
  assert.doesNotMatch(promptOf(w), QUESTION);
});

test("a superseded change goes to a person, whatever else was found, and no fixer starts", async () => {
  for (const seeds of [[SUPERSEDED], [SUPERSEDED, BUG], [{ ...SUPERSEDED, severity: "MINOR" }]]) {
    const w = moved();
    w.agents.script(review(...seeds));
    const outcome = await run(w);
    assert.deepEqual(followUpKinds(outcome), ["run.notice"]);
    const [notice] = notices(outcome);
    assert.equal(notice?.["reason"], "change-superseded");
    assert.match(JSON.stringify(notice?.["actions"]), /merge the base branch into it/u);
    assert.equal(w.verdicts.rows[0]?.verdict, "changes", "the gate does not pass");

    // The gate, or a person's command, may still ask for a fix at this head.
    const fix = await createFixHandler(w.deps)(w.context("run.fixer"));
    assert.equal(fix.reason, "nothing-to-fix");
    assert.deepEqual(fix.followUps ?? [], []);
    assert.equal(w.agents.calls.length, 1, "only the review ran");
  }
});

test("without the question the category keeps nothing from the fixer", async () => {
  const w = world();
  w.agents.script(review(SUPERSEDED));
  assert.deepEqual(followUpKinds(await run(w)), ["run.fixer"]);
  const [row] = w.verdicts.rows;
  assert.ok(row !== undefined);
  assert.equal(storedFindings(row)[0]?.category, "other");
});

test("an advisory review says it and holds nothing up", () => {
  const stages = { internal: "advisory", external: "off", advisoryFindings: "fix" } as const;
  const finding = {
    id: "F1",
    severity: "MAJOR",
    title: "t",
    body: "b",
    ...{ category: "superseded" },
  } as const;
  const other = { ...finding, category: "correctness" };
  assert.equal(afterVerdict({ stages }, "changes", [finding, other]).next, "onward");
  assert.equal(afterVerdict({ stages }, "changes", [other]).next, "fix");
});

test("a review whose base cannot be read runs no agent and gives everything back", async () => {
  const w = world();
  w.checkouts.baseFailure = new Error("the remote is unreachable");
  await assert.rejects(run(w), /unreachable/u);
  assert.equal(w.agents.calls.length, 0);
  assert.equal(w.checkouts.released, 1);
  assert.equal(w.budget.settled.length, 0);
});

test("the list of files is bounded, and no finding is changed that is not about this", () => {
  const files = Array.from({ length: 2_000 }, (_, i) => ({
    ...{ path: `src/generated/file-${String(i)}.ts`, blob: null, diff: null, partial: false },
  }));
  const [only, ...rest] = baseChangeBlocks({ ...CHANGES, files });
  assert.ok((only?.text.length ?? Infinity) < 4_200);
  assert.match(only?.text ?? "", /\(2000 files in all\)/u);
  assert.deepEqual(rest, []);
  assert.deepEqual(baseChangeBlocks(null), []);
  const plain = { id: "F1", severity: "MINOR", title: "t", body: "b", category: "other" } as const;
  assert.deepEqual(settleSuperseded([plain], true), [plain]);
  // What the question itself costs a review that is asked: about 250 tokens.
  assert.ok(STILL_NEEDED_QUESTION.length < 1_200, String(STILL_NEEDED_QUESTION.length));
});
