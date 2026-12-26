// A new file whose number the base has given away: a fact for the reviewer and a finding of the host.
import assert from "node:assert/strict";
import { test } from "node:test";

import { createReviewHandler } from "../../../src/pipeline/handlers/review.js";
import { storedFindings } from "../../../src/pipeline/handlers/reviewPrompt.js";
import { takenNamesBlocks, takenNamesFindings } from "../../../src/pipeline/handlers/takenNames.js";
import { answer, followUpKinds, world } from "./support.js";
import type { World } from "./support.js";

const TAKEN = [{ path: "migrations/0470_a.sql", takenBy: "migrations/0470_b.sql" }];
const pass = answer((request) => ({
  ...{ verdict: "pass", head: request.headSha, summary: "Read it.", findings: [] },
}));
const run = (w: World) => createReviewHandler(w.deps)(w.context("run.internal-review"));
const promptOf = (w: World): string => w.agents.calls.at(-1)?.request.prompt ?? "";

test("the reviewer is told, and the host lists it without turning the verdict", async () => {
  const w = world();
  w.checkouts.taken = TAKEN;
  w.agents.script(pass);
  const outcome = await run(w);
  assert.equal(outcome.reason, "review-pass");
  assert.deepEqual(followUpKinds(outcome), ["run.external-review"]);
  const prompt = promptOf(w);
  assert.match(prompt, /## Names already taken on the base branch/u);
  assert.match(prompt, /^- migrations\/0470_a\.sql: migrations\/0470_b\.sql has the number$/mu);
  assert.doesNotMatch(prompt, /Is this change still needed/u);

  const [row] = w.verdicts.rows;
  assert.equal(row?.verdict, "pass");
  assert.ok(row !== undefined);
  assert.deepEqual(
    storedFindings(row).map(({ id, severity, file }) => [id, severity, file]),
    [["N1", "MINOR", "migrations/0470_a.sql"]],
  );
  assert.match(w.posted().join("\n"), /\*\*MINOR\*\* N1[^]*0470_b\.sql has the number/u);
});

test("a git failure while looking costs the hint, not the review", async () => {
  const w = world();
  w.checkouts.takenError = new Error("git ls-tree failed");
  w.agents.script(pass);
  assert.equal((await run(w)).reason, "review-pass");
  assert.doesNotMatch(promptOf(w), /taken on the base/iu);
  assert.deepEqual(w.verdicts.rows.flatMap(storedFindings), []);
  assert.equal(w.log.events.filter(({ name }) => name === "review.names-unread").length, 1);
});

test("without a clash, or switched off, the prompt says nothing", async () => {
  const plain = world();
  plain.agents.script(pass);
  await run(plain);
  assert.doesNotMatch(promptOf(plain), /taken on the base/iu);
  assert.deepEqual(plain.verdicts.rows.flatMap(storedFindings), []);

  const off = world();
  off.checkouts.taken = TAKEN;
  assert.ok(off.agent.settings !== null);
  off.agent.settings = { ...off.agent.settings, baseChanges: null };
  off.agents.script(pass);
  await run(off);
  assert.doesNotMatch(promptOf(off), /taken on the base/iu);
});

test("one finding with an id of its own, however many names are taken", () => {
  const many = Array.from({ length: 25 }, (_, i) => ({
    ...{ path: `m/${String(i + 10)}_a.sql`, takenBy: `m/${String(i + 10)}_b.sql` },
  }));
  const [finding, ...others] = takenNamesFindings(many, [{ id: "F1" }, { id: "N1" }]);
  assert.equal(finding?.id, "N2");
  assert.deepEqual(others, []);
  assert.match(finding.body, /- and 5 more/u);
  assert.doesNotMatch(finding.body, /34_a/u);
  assert.deepEqual(takenNamesFindings([], []), []);
  assert.deepEqual(takenNamesBlocks([]), []);
});
