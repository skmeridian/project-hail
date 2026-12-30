import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { judgeArrival } from "../../src/core/eventArrival.js";
import type { ArrivalDelivery } from "../../src/core/eventArrival.js";

const NOW = new Date("2031-03-04T12:00:00Z");
const delivery = (guid: string, age: number, statusCode = 204): ArrivalDelivery => ({
  guid,
  deliveredAt: new Date(NOW.getTime() - age).toISOString(),
  statusCode,
});
const judge = (deliveries: readonly ArrivalDelivery[], known: readonly string[] = []) =>
  judgeArrival({ deliveries, known: new Set(known), now: NOW });

describe("judgeArrival", () => {
  it("is quiet with no deliveries in the window", () => {
    assert.deepEqual(judge([]), { state: "quiet", failed: 0, lost: 0, newestGoodAt: null });
  });

  it("includes only deliveries from five minutes through two hours old", () => {
    const result = judge([
      delivery("too-new", 4 * 60_000),
      delivery("too-old", 2 * 60 * 60_000 + 1),
    ]);
    assert.equal(result.state, "quiet");
    assert.equal(judge([delivery("at-new", 5 * 60_000)]).state, "ok");
    assert.equal(judge([delivery("at-old", 2 * 60 * 60_000)]).state, "ok");
  });

  it("applies the age window to the newest entry for a repeated guid", () => {
    const result = judge([
      delivery("redelivered", 20 * 60_000, 500),
      delivery("redelivered", 4 * 60_000),
    ]);
    assert.equal(result.state, "quiet");
  });

  it("uses the newest entry for a repeated guid", () => {
    const result = judge(
      [delivery("one", 20 * 60_000, 500), delivery("one", 10 * 60_000)],
      ["one"],
    );
    assert.equal(result.state, "ok");
    assert.equal(result.failed, 0);
    assert.equal(
      result.newestGoodAt?.toISOString(),
      new Date(NOW.getTime() - 10 * 60_000).toISOString(),
    );
    const worse = judge([delivery("one", 10 * 60_000, 500), delivery("one", 20 * 60_000)]);
    assert.deepEqual([worse.failed, worse.newestGoodAt], [1, null]);
  });

  it("is failing when two events failed after the newest good one", () => {
    const bad = [delivery("a", 10 * 60_000, 199), delivery("b", 11 * 60_000, 300)];
    const result = judge([...bad, delivery("good", 12 * 60_000)], ["good"]);
    assert.deepEqual([result.state, result.failed], ["failing", 2]);
    assert.equal(judge(bad).state, "failing");
  });

  it("takes one failure for a restart, and older ones for over", () => {
    assert.equal(judge([delivery("a", 10 * 60_000, 500)]).state, "ok");
    const result = judge([
      ...[delivery("a", 20 * 60_000, 500), delivery("b", 21 * 60_000, 500)],
      delivery("good", 10 * 60_000),
    ]);
    assert.deepEqual([result.state, result.failed], ["ok", 0]);
  });

  it("misses an event only when Hail said that it took it", () => {
    const taken = [delivery("taken", 10 * 60_000, 202)];
    assert.deepEqual([judge(taken).state, judge(taken).lost], ["lost", 1]);
    assert.equal(judge(taken, ["taken"]).state, "ok");
    assert.equal(judge([delivery("left aside", 10 * 60_000, 200)]).state, "ok");
  });

  it("ignores invalid timestamps", () => {
    assert.equal(judge([{ guid: "bad", deliveredAt: "invalid", statusCode: 500 }]).state, "quiet");
  });
});
