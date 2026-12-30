import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { encodeAnswer, parseAnswer } from "../../src/web/changeAnswer.js";

const change = {
  id: "123e4567-e89b-42d3-a456-426614174000",
  raw: "opaque",
  signature: "a".repeat(86),
};

describe("website change answer", () => {
  it("round trips opaque waiting changes", () => {
    assert.deepEqual(parseAnswer(encodeAnswer([change])), [change]);
  });

  it("rejects malformed wrappers, fields, duplicates and bounds", () => {
    const bad = [
      "{",
      "[]",
      JSON.stringify({ schema: 2, changes: [] }),
      JSON.stringify({ schema: 1, changes: [], extra: true }),
      JSON.stringify({ schema: 1 }),
      JSON.stringify({ schema: 1, changes: Array(21).fill(change) }),
      JSON.stringify({ schema: 1, changes: [{ ...change, id: change.id.toUpperCase() }] }),
      JSON.stringify({ schema: 1, changes: [{ ...change, id: "bad" }] }),
      JSON.stringify({ schema: 1, changes: [{ ...change, raw: "" }] }),
      JSON.stringify({ schema: 1, changes: [{ ...change, raw: "x".repeat(16_385) }] }),
      JSON.stringify({ schema: 1, changes: [{ ...change, signature: "a".repeat(85) }] }),
      JSON.stringify({ schema: 1, changes: [{ ...change, signature: "!".repeat(86) }] }),
      JSON.stringify({ schema: 1, changes: [change, change] }),
      "x".repeat(400 * 1024 + 1),
    ];
    for (const raw of bad) assert.equal(parseAnswer(raw), null, raw.slice(0, 60));
  });

  it("counts UTF-8 bytes and leaves raw message content uninterpreted", () => {
    assert.deepEqual(parseAnswer(encodeAnswer([{ ...change, raw: "\u0000\ud83d\ude00" }])), [
      { ...change, raw: "\u0000\ud83d\ude00" },
    ]);
    assert.equal(parseAnswer(encodeAnswer([{ ...change, raw: "é".repeat(8193) }])), null);
  });

  it("hands out only as many as the largest answer holds", () => {
    const many = Array.from({ length: 20 }, (_, index) => ({
      id: `123e4567-e89b-42d3-a456-${String(index).padStart(12, "0")}`,
      ...{ raw: '"'.repeat(16_000), signature: "a".repeat(86) },
    }));
    const got = parseAnswer(encodeAnswer(many));
    assert.ok(got !== null && got.length > 5 && got.length < 20);
    assert.deepEqual(got, many.slice(0, got.length));
  });
});
