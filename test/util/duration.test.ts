import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { formatDuration, parseDuration, tryParseDuration } from "../../src/util/duration.js";

describe("parseDuration", () => {
  it("parses each unit to milliseconds", () => {
    assert.equal(parseDuration("250ms"), 250);
    assert.equal(parseDuration("90s"), 90_000);
    assert.equal(parseDuration("5m"), 300_000);
    assert.equal(parseDuration("2h"), 7_200_000);
    assert.equal(parseDuration("7d"), 604_800_000);
  });

  it("rejects everything else", () => {
    for (const text of [
      "",
      "0s",
      "05m",
      "-5m",
      "+5m",
      "1.5h",
      "5",
      "m",
      "5 m",
      " 5m",
      "5m ",
      "5m\n",
      "5M",
      "1h30m",
      "5min",
      "1e3s",
      "\u0665m",
      "99999999999999999999d",
    ]) {
      assert.throws(() => parseDuration(text), TypeError, JSON.stringify(text));
      assert.equal(tryParseDuration(text), null, JSON.stringify(text));
    }
  });
});

describe("formatDuration", () => {
  it("uses the largest exact unit", () => {
    assert.equal(formatDuration(90_000), "90s");
    assert.equal(formatDuration(300_000), "5m");
    assert.equal(formatDuration(7_200_000), "2h");
    assert.equal(formatDuration(172_800_000), "2d");
    assert.equal(formatDuration(1_500), "1500ms");
    assert.equal(formatDuration(0), "0ms");
  });

  it("formats zero for display only: the parsers reject it", () => {
    assert.equal(formatDuration(0), "0ms");
    assert.equal(tryParseDuration(formatDuration(0)), null);
    assert.throws(() => parseDuration(formatDuration(0)), TypeError);
  });

  it("round-trips with parseDuration", () => {
    for (const ms of [1, 999, 1_000, 45_000, 60_000, 3_600_000, 86_400_000, 90_061_001]) {
      assert.equal(parseDuration(formatDuration(ms)), ms);
    }
  });

  it("rejects negative and non-integer values", () => {
    for (const ms of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.throws(() => formatDuration(ms), TypeError);
    }
  });
});
