import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { Actor, ReviewThread, ThreadReply } from "../../../src/forge/types.js";
import { createFixHandler } from "../../../src/pipeline/handlers/fix.js";
import { FIX_ANSWER_EFFECT } from "../../../src/pipeline/handlers/fixRecovery.js";
import { verdictDetail } from "../../../src/pipeline/handlers/reviewPrompt.js";
import { ON_MAIN } from "../../fakes/reviewedBase.js";
import { BOB, BOT, MONA } from "./harness.js";
import { THREAD, answer, listReviewer, world } from "./support.js";
import type { World } from "./support.js";

const COMMIT = "c".repeat(40);
const SPEC = "Spec: keep the loop bound as it is";
const READER: Actor = { login: "second-reader", id: "5150" };

const says = (author: Actor, body: string, id = "c1"): ThreadReply => ({
  ...{ id, author, body, published: true, edited: false },
});

/** One round that claims F1 fixed and answers a maintainer's thread, by a fix unless stated. */
function scene(kind: "declined" | "fixed" = "fixed", replies: ThreadReply[] = []) {
  const w = world();
  w.agent.instructions = { specLines: [SPEC] };
  const { id } = w.host.addThread(w.pr, { author: MONA, body: "Rename this.", replies });
  const now = (): ReviewThread => {
    const thread = w.host.peekThreads(w.pr).find((one) => one.id === id);
    assert.ok(thread !== undefined);
    return thread;
  };
  const say = (reply: ThreadReply): void => {
    w.host.changeThread(w.pr, id, { replies: [...now().replies, reply] });
  };
  const fix = (finding: string) => ({
    ...{ finding, kind: "fixed", sha: COMMIT, test: "test/widget.test.ts", testName: "counts" },
  });
  const decline = (finding: string) => ({
    ...{ finding, kind: "declined", reason: "As told.", specRef: SPEC },
  });
  const run = async (push = true): Promise<void> => {
    const finding = { id: "F1", severity: "MAJOR", title: "Off by one", body: "Early." } as const;
    await w.verdicts.record({
      ...{ threadKey: THREAD, headSha: w.head(), source: "internal", verdict: "changes", cycle: 0 },
      detail: { ...verdictDetail("Reviewed.", [finding], false), ...ON_MAIN },
    });
    w.agents.script(
      answer((request) => ({
        ...{ summary: "Done.", startHead: request.headSha, evidence: [] },
        commits: push ? [COMMIT] : [],
        dispositions: [push ? fix("F1") : decline("F1"), kind === "fixed" ? fix(id) : decline(id)],
        threadReplies: [{ threadId: id, body: "Kept.", resolves: true }],
      })),
    );
    await createFixHandler(w.deps)(w.context("run.fixer"));
  };
  const mine = (): ThreadReply[] => now().replies.filter(({ author }) => author?.id === BOT.id);
  const recorded = (): Promise<boolean> =>
    kind === "fixed"
      ? w.effects.has(THREAD, "fix-verified", `${id}:${COMMIT}`)
      : w.effects.has(THREAD, "thread-settled", `${id}:${mine().at(-1)?.id ?? ""}`);
  return { w, id, now, say, run, mine, recorded };
}

/** Runs `then` when the push arrived: the fixer has read the threads, and nothing is posted yet. */
function whileFixing(w: World, then: () => void): void {
  w.fixCheckouts.onPushed = (head) => {
    w.host.pushHead(w.pr, head);
    then();
  };
}

const left = (w: World): unknown[] =>
  w.log.events
    .filter(({ name }) => name === "fix.thread.left-open")
    .map(({ fields }) => fields?.["reason"]);

describe("a comment written while a fix round runs", () => {
  const cases: readonly [string, Actor, "write" | "unread" | null, boolean][] = [
    ["a trusted person", MONA, null, true],
    ["the external reviewer", READER, null, true],
    ["a person who can write here", BOB, "write", true],
    ["a person whose access cannot be read", BOB, "unread", true],
    ["a stranger", BOB, null, false],
  ];
  for (const kind of ["declined", "fixed"] as const) {
    for (const [name, author, access, holds] of cases) {
      it(`by ${name}, thread ${kind}: ${holds ? "is not overruled" : "changes nothing"}`, async () => {
        const s = scene(kind);
        listReviewer(s.w, READER.id ?? "");
        if (access === "write") s.w.harness.permissions.setPermission(BOB.id ?? "", "write");
        whileFixing(s.w, () => {
          if (access === "unread") s.w.harness.permissions.failTransiently();
          s.say(says(author, "No, wrong."));
        });
        await s.run();
        assert.equal(s.mine().length, 1, "the reply is posted all the same");
        assert.equal(await s.recorded(), !holds);
        // A decline never resolves a thread, whoever wrote in it.
        assert.equal(s.now().resolved, !holds && kind === "fixed");
        const why = kind === "declined" ? ["no-claim"] : holds ? ["comment-not-shown"] : [];
        assert.deepEqual(left(s.w), why);
      });
    }
  }

  it("counts also when it is a change of a comment the fixer was shown", async () => {
    for (const change of ["reply", "opening", "none"] as const) {
      const s = scene("fixed", [says(MONA, "Is it needed?")]);
      whileFixing(s.w, () => {
        if (change === "reply") {
          s.w.host.changeThread(s.w.pr, s.id, { replies: [says(MONA, "It is needed.")] });
        }
        if (change === "opening") s.w.host.changeThread(s.w.pr, s.id, { body: "Remove this." });
      });
      await s.run();
      assert.equal(await s.recorded(), change === "none", change);
      assert.equal(s.now().resolved, change === "none", change);
    }
  });

  it("leaves the thread open when it arrives between the reply and the resolve", async () => {
    const s = scene();
    const { effects } = s.w;
    const confirm = effects.confirm.bind(effects);
    // The reply was read back when its record is made; what follows is the resolve.
    effects.confirm = (threadKey, kind, ...rest) => {
      if (kind === "fix-verified") s.say(says(MONA, "No, wrong."));
      return confirm(threadKey, kind, ...rest);
    };
    await s.run();
    assert.equal(await s.recorded(), true, "the gate sees the comment after this answer");
    assert.equal(s.now().resolved, false);
    assert.deepEqual(left(s.w), ["comment-not-shown"]);
  });

  it("is not overruled by the answer that a crash held back", async () => {
    for (const objects of [false, true]) {
      const s = scene("declined");
      whileFixing(s.w, () => {
        throw new Error("the worker was killed");
      });
      await assert.rejects(s.run(), /killed/u);
      if (objects) s.say(says(MONA, "No, wrong."));
      await createFixHandler(s.w.deps)(s.w.context("run.fixer"));
      assert.equal(s.mine().length, 1);
      assert.equal(await s.recorded(), !objects);
    }
  });

  it("an answer kept without what the fixer was shown resolves nothing", async () => {
    const s = scene();
    whileFixing(s.w, () => {
      throw new Error("the worker was killed");
    });
    await assert.rejects(s.run(), /killed/u);
    const row = await s.w.effects.get(THREAD, FIX_ANSWER_EFFECT, s.w.head());
    const { shown, ...older } = row?.detail ?? {};
    assert.ok(shown !== undefined);
    await s.w.effects.clearHead(THREAD, FIX_ANSWER_EFFECT, s.w.head());
    await s.w.effects.record(THREAD, FIX_ANSWER_EFFECT, s.w.head(), older);
    await createFixHandler(s.w.deps)(s.w.context("run.fixer"));
    assert.equal(s.mine().length, 1);
    assert.equal(await s.recorded(), false);
    assert.equal(s.now().resolved, false);
  });
});

it("a comment withheld from the fixer is not overruled when its author can write here", async () => {
  const s = scene("fixed", [says(BOB, "This breaks the callers.")]);
  s.w.harness.permissions.setPermission(BOB.id ?? "", "write");
  await s.run();
  assert.equal(await s.recorded(), false);
  assert.equal(s.now().resolved, false);
});

it("a comment without an author is not overruled when it came after an answer of Hail's", async () => {
  for (const [replies, settles] of [
    [[says(BOT, "Declined. Spec: keep it.", "a1"), { ...says(BOB, "No."), author: null }], false],
    [[{ ...says(BOB, "No."), author: null }, says(BOT, "Declined. Spec: keep it.", "a1")], true],
  ] as const) {
    const s = scene("fixed", [...replies]);
    await s.run();
    assert.equal(s.mine().length, 2);
    assert.equal(await s.recorded(), settles);
    assert.equal(s.now().resolved, settles);
  }
});

it("a declined thread is answered again after a person's comment, also at the same commit, and stays open", async () => {
  const s = scene("declined");
  await s.run();
  assert.equal(await s.recorded(), true);
  const head = s.w.head();
  s.say(says(MONA, "Are you sure?"));
  s.w.fixCheckouts.pushOutcome = { kind: "nothing-to-push", head };
  await s.run(false);
  assert.equal(s.w.head(), head);
  assert.equal(s.mine().length, 2);
  assert.equal(await s.recorded(), true);
  assert.equal(s.now().resolved, false);
});
