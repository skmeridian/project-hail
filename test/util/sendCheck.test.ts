import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  assertMayLeave,
  assertMaySend,
  isSendRefusal,
  withFurtherSendCheck,
  withSendCheck,
} from "../../src/util/sendCheck.js";

describe("a further send check", () => {
  const asked: string[] = [];
  const asks = (name: string) => (): Promise<void> => {
    asked.push(name);
    return Promise.resolve();
  };

  it("is asked after the check around it, and only in its own part of the work", async () => {
    asked.length = 0;
    await withSendCheck(asks("lease"), async () => {
      await withFurtherSendCheck(asks("ownership"), assertMaySend);
      await assertMaySend();
    });
    assert.deepEqual(asked, ["lease", "ownership", "lease"]);
  });

  it("is not asked when the one around it refuses, and stands alone without one", async () => {
    asked.length = 0;
    const lost = new Error("the lease is gone");
    await assert.rejects(
      withSendCheck(
        () => Promise.reject(lost),
        () => withFurtherSendCheck(asks("ownership"), assertMaySend),
      ),
      lost,
    );
    assert.deepEqual(asked, []);
    await withFurtherSendCheck(asks("ownership"), assertMaySend);
    assert.deepEqual(asked, ["ownership"]);
  });

  it("is told whether the request leaves now, and the work is told that it did", async () => {
    const seen: (boolean | string)[] = [];
    const check = (leaving: boolean): Promise<void> => {
      seen.push(leaving);
      return seen.length < 4 ? Promise.resolve() : Promise.reject(new Error("no"));
    };
    const send = async (): Promise<void> => {
      await assertMaySend();
      await assertMayLeave();
    };
    await withFurtherSendCheck(check, send, () => seen.push("left"));
    await assert.rejects(withFurtherSendCheck(check, assertMayLeave, () => seen.push("left")));
    assert.deepEqual(seen, [false, true, "left", true]);
  });

  it("marks what a check threw as not sent, and nothing else", async () => {
    const refusal = new Error("refused");
    await assert.rejects(withFurtherSendCheck(() => Promise.reject(refusal), assertMaySend));
    assert.equal(isSendRefusal(refusal), true);
    assert.equal(isSendRefusal(new Error("refused")), false);
    assert.equal(isSendRefusal(undefined), false);
  });
});
