import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { signBody, verifyBody } from "../../src/web/signature.js";

const NOW = new Date("2031-03-04T12:00:00.000Z");
const KEY = "invented-long-signing-key-for-tests-001";
const NEXT = "invented-long-signing-key-for-tests-002";
const BODY = new TextEncoder().encode('{"ok":true}');

describe("status snapshot signature", () => {
  it("covers the body, time and secret and accepts a two-key rotation", () => {
    const signed = signBody(KEY, NOW, BODY);
    assert.equal(verifyBody([KEY], signed, BODY, NOW), "good");
    assert.equal(verifyBody([NEXT], signed, BODY, NOW), "bad");
    assert.equal(verifyBody([NEXT, KEY], signed, BODY, NOW), "good");
    assert.equal(verifyBody([KEY, NEXT], signed, BODY, NOW), "good");
    const signedWithNewKey = signBody(NEXT, NOW, BODY);
    assert.equal(verifyBody([KEY, NEXT], signedWithNewKey, BODY, NOW), "good");
    assert.equal(verifyBody([KEY], signed, new TextEncoder().encode("changed"), NOW), "bad");
    assert.equal(
      verifyBody([KEY], { ...signed, time: String(Number(signed.time) + 1) }, BODY, NOW),
      "bad",
    );
  });

  it("rejects malformed time, signature, empty or short secrets and stale timestamps", () => {
    const signed = signBody(KEY, NOW, BODY);
    assert.equal(verifyBody([], signed, BODY, NOW), "bad");
    assert.equal(verifyBody([""], signed, BODY, NOW), "bad");
    assert.equal(verifyBody(["short"], signed, BODY, NOW), "bad");
    assert.equal(
      verifyBody([KEY], { ...signed, signature: signed.signature.slice(1) }, BODY, NOW),
      "bad",
    );
    assert.equal(verifyBody([KEY], { ...signed, time: "now" }, BODY, NOW), "bad");
    assert.equal(
      verifyBody([KEY], signBody(KEY, new Date(NOW.getTime() - 301_000), BODY), BODY, NOW),
      "bad",
    );
    assert.throws(() => signBody("short", NOW, BODY), RangeError);
  });
});
