import assert from "node:assert/strict";
import { it } from "node:test";

import type { MergeLineStore } from "../../../src/pipeline/ordering/line.js";

const [A, B, C] = ["octo-org/widgets#1", "octo-org/widgets#2", "octo-org/widgets#3"] as const;
const at = (paths: readonly string[] | null = null, base = "main", head = "aaa") => ({
  ...{ base, head, paths },
});

/** What every {@link MergeLineStore} does, in memory and on Postgres. */
export function mergeLineSuite(
  make: () => MergeLineStore,
  /** What a person sets on the website: 0 is next, a position counts from 1, null is not now. */
  give: (line: MergeLineStore, threadKey: string, place: number | null) => Promise<void>,
): void {
  const keys = async (line: MergeLineStore, key: string, base = "main") =>
    (await line.join(key, at(null, base))).map(({ threadKey }) => threadKey);

  it("keeps the order of arrival, also for one that asks again", async () => {
    const line = make();
    assert.deepEqual(await line.join(A, at(["a.ts"])), []);
    const [first, ...others] = await line.join(B, at(["b.ts"]));
    assert.deepEqual([first?.threadKey, first?.paths, others], [A, ["a.ts"], []]);
    assert.ok(first !== undefined && first.heldForMs >= 0 && first.heldForMs < 60_000);
    assert.deepEqual(await keys(line, A), [], "asking again costs it no place");
    assert.deepEqual(await keys(line, C), [A, B]);
    assert.deepEqual(await keys(line, B), [A]);
  });

  it("puts those that a person ordered before all others, whenever they came", async () => {
    const line = make();
    for (const key of [A, B, C]) await line.join(key, at());
    await give(line, C, 2);
    assert.deepEqual([await keys(line, C), await keys(line, A)], [[], [C]]);
    await give(line, B, 0);
    assert.deepEqual([await keys(line, B), await keys(line, C)], [[], [B]]);
    assert.deepEqual(await keys(line, A), [B, C]);
  });

  it("knows what a person does not want now", async () => {
    const line = make();
    assert.equal(await line.notNow(A), false);
    await give(line, A, null);
    await give(line, B, 0);
    assert.deepEqual([await line.notNow(A), await line.notNow(B)], [true, false]);
  });

  it("takes the given place from one that held the others back too long", async () => {
    const line = make();
    await line.join(A, at());
    await line.join(B, at());
    await give(line, B, 0);
    const [seen] = await line.join(A, at());
    assert.ok(seen !== undefined && (await line.drop(A, seen, true)));
    assert.deepEqual(await keys(line, B), [A], "it is at the end and not in front again");
  });

  it('keeps "not now" on one that held the others back too long', async () => {
    const line = make();
    await line.join(A, at());
    await line.join(B, at());
    await give(line, A, null);
    const seen = (await line.join(B, at())).find(({ threadKey }) => threadKey === A);
    assert.ok(seen !== undefined && (await line.drop(B, seen, true)));
    assert.equal(await line.notNow(A), true);
  });

  it("forgets the files of one that got a new commit, and not its place", async () => {
    const line = make();
    await line.join(A, at(["a.ts"]));
    await line.forgetPaths(A);
    await line.forgetPaths(C);
    const seen = (await line.join(B, at())).map(({ threadKey, paths }) => [threadKey, paths]);
    assert.deepEqual(seen, [[A, null]], "and one that is in no line gets no place");
  });

  it("compares only one repository and one base branch, and a new base is a new place", async () => {
    const line = make();
    await keys(line, A);
    assert.deepEqual(await keys(line, "octo-org/gadgets#9"), []);
    assert.deepEqual(await keys(line, B, "next"), []);
    assert.deepEqual(await keys(line, A, "next"), [B]);
    assert.deepEqual(await keys(line, C), [], "nobody is left on the old base");
  });

  it("knows who waits for whom, and nobody waits for one that left", async () => {
    const line = make();
    await keys(line, A);
    await line.join(B, at(null, "main", "bbb"));
    const behind = { threadKey: A, number: 1, shared: true, paths: ["a.ts"] };
    assert.equal(await line.wait(B, behind), true);
    assert.deepEqual(await line.behind(A), [{ threadKey: B, head: "bbb" }]);
    assert.deepEqual((await line.join(C, at())).at(-1)?.paths, ["a.ts"]);
    assert.deepEqual([await line.leave(A), await line.leave(A)], [true, false]);
    assert.equal(await line.wait(C, behind), false);
    await keys(line, B);
    assert.deepEqual(await line.behind(A), [], "it goes on, so it waits for nobody");
  });

  it("starts a new turn for one that waited, and none for one that asks again", async () => {
    const line = make();
    const front = async () =>
      (await line.join(C, at())).map(({ turn, waits }) => ({ turn, waits }));
    await line.join(A, at());
    await line.join(B, at());
    const [a, b] = await front();
    await line.wait(B, { threadKey: A, number: 1, shared: true, paths: null });
    assert.deepEqual(await front(), [a, { ...b, waits: true }]);
    await line.join(A, at());
    await line.join(B, at());
    const [again, next] = await front();
    assert.deepEqual(again, a);
    assert.deepEqual([next?.waits, next?.turn === b?.turn], [false, false]);
  });

  it("drops another one once, as it was seen, and it comes back at the end", async () => {
    const line = make();
    await line.join(A, at());
    const [seen] = await line.join(B, at());
    await line.join(C, at());
    assert.ok(seen !== undefined);
    assert.equal(await line.drop(B, { ...seen, turn: "1" }, true), false, "another turn");
    const once = await Promise.all([line.drop(B, seen, true), line.drop(C, seen, true)]);
    assert.deepEqual(once.sort(), [false, true]);
    assert.deepEqual([await line.skipped(A), await line.skipped(B)], [seen.turn, null]);
    assert.deepEqual(await keys(line, C), [B]);
    assert.equal(
      await line.wait(B, { threadKey: A, number: 1, shared: true, paths: null }),
      false,
      "it has no place",
    );
    assert.deepEqual(await keys(line, A), [B, C]);
    assert.equal(await line.skipped(A), null);
    const [other] = await line.join(C, at());
    assert.ok(other !== undefined && (await line.drop(C, other, false)));
    assert.deepEqual([await line.skipped(B), await line.leave(B)], [null, false]);
  });

  it("lets nobody wait for one that went to the line of another base branch, or repository", async () => {
    const line = make();
    const other = "octo-org/gadgets#1";
    await keys(line, A);
    await keys(line, B);
    await keys(line, other);
    const behind = { number: 1, shared: true, paths: null };
    assert.equal(await line.wait(B, { ...behind, threadKey: other }), false);
    await keys(line, A, "next");
    assert.equal(await line.wait(B, { ...behind, threadKey: A }), false);
    assert.deepEqual(await line.behind(A), []);
  });

  it("lets exactly one of two that join at the same time see the other", async () => {
    for (let round = 0; round < 10; round += 1) {
      const line = make();
      const seen = await Promise.all([keys(line, A), keys(line, B)]);
      assert.equal(seen.flat().length, 1);
      await Promise.all([line.leave(A), line.leave(B)]);
    }
  });
}
