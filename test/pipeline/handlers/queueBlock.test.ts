import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { conditionsAtQueue } from "../../../src/pipeline/gate/index.js";
import { blockNotice, blockWords, queueBlocks } from "../../../src/pipeline/handlers/queueBlock.js";

const ABOUT = { threadKey: "octo-org/widgets#7", head: "a".repeat(40), check: "hail/review" };

describe("what is in the way of a queued merge", () => {
  it("is everything that takes a success back, when nothing could be read", () => {
    const blocks = queueBlocks(null, null);
    assert.deepEqual(
      blocks.map(({ what }) => what),
      ["kill-switch", "off", ...conditionsAtQueue("takes-back").map(({ id }) => id)],
    );
    assert.ok(blocks.every(({ detail }) => detail === null));
    assert.equal(blockNotice(blocks, ABOUT), null, "nobody is told what was not read");
  });

  it("has words of its own for every cause, read or not", () => {
    for (const { what } of queueBlocks(null, null)) {
      for (const detail of [null, "read"]) {
        assert.doesNotMatch(blockWords([{ what, detail }]), /condition/u, what);
      }
    }
  });

  it("is told for an open thread and a request for changes, and not under an operator's stop or after an `off`", () => {
    const thread = { what: "threads-resolved", detail: "One thread is open." };
    const hold = { what: "hold", detail: "A hold is in force." };
    const stop = { what: "kill-switch", detail: "" };
    assert.match(blockNotice([thread], ABOUT)?.why ?? "", /One thread is open\.$/u);
    assert.match(blockNotice([hold, thread], ABOUT)?.why ?? "", /A hold is in force\. One thread/u);
    const off = { what: "off", detail: "" };
    assert.equal(blockNotice([off, thread], ABOUT), null);
    const request = { what: "human-review", detail: "Changes were requested." };
    assert.equal(blockNotice([thread], ABOUT)?.reason, "queue-check-pending");
    assert.equal(blockNotice([request, thread], ABOUT)?.reason, "queue-changes-requested");
    assert.equal(blockNotice([stop, request], ABOUT), null);
    assert.equal(blockNotice([hold], ABOUT), null);
    assert.equal(blockNotice([stop, thread], ABOUT), null);
    assert.equal(blockNotice([{ ...thread, detail: null }], ABOUT), null);
  });
});
