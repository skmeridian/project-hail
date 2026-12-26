import assert from "node:assert/strict";
import { test } from "node:test";

import type { EffectRecord, JsonObject } from "../../../src/core/types.js";
import type { PullCommit } from "../../../src/forge/types.js";
import { FIX_AUTHOR_EFFECT } from "../../../src/pipeline/handlers/fixAuthor.js";
import { FIX_PUSH_EFFECT } from "../../../src/pipeline/handlers/fixPush.js";
import { decideHeadAuthors, headAuthors } from "../../../src/pipeline/handlers/headAuthors.js";
import type { HeadAuthorFacts } from "../../../src/pipeline/handlers/headAuthors.js";
import { agentStepDeps } from "../../../src/pipeline/handlers/ports.js";
import { BOT } from "./harness.js";
import { THREAD, world } from "./support.js";

const HAIL = "u-bot";
const commit = (sha: string, parents: string[], ...accountIds: string[]): PullCommit => ({
  ...{ sha, message: "Change", parents, accountIds, emails: [] },
});
const row = (key: string, detail: JsonObject): EffectRecord => ({
  ...{ threadKey: THREAD, kind: FIX_AUTHOR_EFFECT, key, state: "confirmed", head: key, detail },
  updatedAt: new Date(0),
  readAt: new Date(0),
});
const by = (key: string, runner: string, startHead = "p1"): EffectRecord =>
  row(key, { runners: [runner], startHead });

/** base <- p1 <- p2: two commits by somebody else, and nothing on record. */
const decide = (facts: Partial<HeadAuthorFacts> = {}) =>
  decideHeadAuthors({
    ...{ head: "p2", commits: [commit("p1", ["base"], "u-1"), commit("p2", ["p1"], "u-1")] },
    ...{ threadKnown: true, authored: [], settled: new Map(), selfIds: [HAIL] },
    ...facts,
  });

test("commits none of Hail's agents wrote are not Hail's, and nothing more is claimed", () => {
  assert.deepEqual(decide(), { kind: "not-hail", runners: [] });
});

test("every agent with a push in the pull request is an author", async (t) => {
  await t.test("also when somebody pushed on top", () => {
    const commits = [
      commit("p1", ["base"], "u-1"),
      commit("f1", ["p1"], HAIL),
      commit("f2", ["f1"], HAIL),
      commit("g1", ["f2"], HAIL),
      commit("p2", ["g1"], "u-1"),
    ];
    // f1 has no record of its own: the push of f2 began at p1 and covers it.
    const authored = [by("f2", "alpha"), by("g1", "beta", "f2")];
    assert.deepEqual(decide({ commits, authored }), {
      kind: "runners",
      runners: ["alpha", "beta"],
    });
  });
  await t.test("also when a rebase gave its commit another id", () => {
    const commits = [commit("p1", ["base"], "u-1"), commit("p2", ["p1"], HAIL, "u-1")];
    const facts = { commits, authored: [by("f1", "alpha")], settled: new Map([["f1", true]]) };
    assert.deepEqual(decide(facts), { kind: "runners", runners: ["alpha"] });
  });
  await t.test("but not for a push that was refused", () => {
    const facts = { authored: [by("f1", "alpha")], settled: new Map([["f1", false]]) };
    assert.equal(decide(facts).kind, "not-hail");
  });
});

test("a branch update has no author; what it brought in is judged on its own", () => {
  const merge = commit("m", ["p1", "base2"], HAIL);
  const person = commit("p1", ["base"], "u-1");
  const facts = { head: "m", commits: [person, merge] };
  assert.equal(decide(facts).kind, "not-hail");
  // Also when the code host matches the merge commit to no account.
  const unmatched = { ...facts, commits: [person, commit("m", ["p1", "base2"])] };
  assert.equal(decide(unmatched).kind, "not-hail");
  const fixed = { ...facts, commits: [commit("p1", ["base"], HAIL), merge] };
  assert.deepEqual(decide({ ...fixed, authored: [by("p1", "alpha", "base")] }), {
    ...{ kind: "runners", runners: ["alpha"] },
  });
});

test("what cannot be established is unknown, and known agents are still named", () => {
  const cases: readonly [string, Partial<HeadAuthorFacts>, string[]][] = [
    ["push-outcome-unknown", { authored: [by("f1", "alpha")] }, ["alpha"]],
    ["commits-unreadable", { commits: null }, []],
    ["commits-of-another-head", { head: "elsewhere" }, []],
    ["thread-not-recorded", { threadKnown: false }, []],
    ["record-names-nobody", { authored: [row("p2", { runners: [] })] }, []],
    ["push-without-author", { settled: new Map([["p2", true]]) }, []],
    [
      "own-commit-without-record",
      { commits: [commit("p1", ["base"], HAIL), commit("p2", ["p1"], "u-1")] },
      [],
    ],
  ];
  for (const [why, facts, runners] of cases) {
    assert.deepEqual(decide(facts), { kind: "unknown", runners, why }, why);
  }
});

test("the records are read from the store, for a commit in any pull request", async (t) => {
  const ready = async () => {
    const w = world();
    await w.harness.threads.ensure(THREAD, w.pr.repo.slug, w.pr.number);
    const ask = () =>
      headAuthors(
        agentStepDeps(w.deps),
        { host: w.host, repo: w.pr.repo },
        THREAD,
        w.host.peekPr(w.pr),
      );
    return { w, ask };
  };
  const agent = { runners: ["alpha"] };
  await t.test("a pull request Hail has not on record", async () => {
    const w = world();
    const scope = { host: w.host, repo: w.pr.repo };
    const answer = await headAuthors(agentStepDeps(w.deps), scope, THREAD, w.host.peekPr(w.pr));
    assert.equal(answer.kind, "unknown");
  });
  await t.test("another pull request's push", async () => {
    const { w, ask } = await ready();
    assert.equal((await ask()).kind, "not-hail");
    await w.effects.confirm("octo-org/widgets#6", FIX_AUTHOR_EFFECT, w.head(), agent);
    assert.deepEqual((await ask()).runners, ["alpha"]);
  });
  await t.test(
    "a push held back in shadow mode, and one that never began, wrote nothing",
    async () => {
      const { w, ask } = await ready();
      await w.effects.confirm(THREAD, FIX_AUTHOR_EFFECT, w.head(), { ...agent, shadow: true });
      await w.effects.reserve(THREAD, FIX_AUTHOR_EFFECT, "f".repeat(40));
      assert.equal((await ask()).kind, "not-hail");
    },
  );
  await t.test("a push on record whose author is lost", async () => {
    const { w, ask } = await ready();
    await w.effects.confirm(THREAD, FIX_PUSH_EFFECT, w.head(), { files: 1 });
    assert.equal((await ask()).kind, "unknown");
  });
  await t.test("a commit by Hail's account that nothing records", async () => {
    const { w, ask } = await ready();
    w.host.pushHead(w.pr, undefined, { accountIds: [BOT.id ?? ""] });
    assert.equal((await ask()).kind, "unknown");
  });
});
