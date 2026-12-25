import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";

import { Loop } from "./support/loop.js";

describe("the whole loop in shadow mode", () => {
  let loop: Loop | undefined;
  afterEach(() => loop?.close());

  it("reviews, fixes, keeps the fix it did not push, and writes nothing", async () => {
    loop = await Loop.start("shadow");
    const head = loop.host.head;
    await loop.poll();
    const { code, text } = await loop.drain();
    const why = await loop.trace(text);
    assert.equal(code, 0, why);
    assert.deepEqual(loop.github.unknown, [], why);
    assert.deepEqual(loop.writes(), [], why);
    assert.equal(loop.host.head, head, why);
    // What follows the fix is not asserted: the story may go on from the kept commit.
    assert.deepEqual((await loop.agents()).slice(0, 2), ["judge", "fix"], why);
    assert.ok((await loop.story()).includes("run.fixer fix-shadowed"), why);
    const { rows } = await loop.db.db.query("SELECT parent_sha FROM shadow_commit");
    assert.deepEqual(rows, [{ parent_sha: head }], why);
    assert.ok(!(await loop.story()).some((step) => step.endsWith(" failed")), why);
  });
});
