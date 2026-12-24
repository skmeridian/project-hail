import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { MetricRegistry } from "../../src/observability/registry.js";
import type {
  AcceptedSample,
  MetricFamily,
  MetricsSnapshot,
} from "../../src/observability/types.js";
import { testRegistry } from "./support.js";

function family(snapshot: MetricsSnapshot, name: string): MetricFamily {
  const found = snapshot.families.find((entry) => entry.definition.name === name);
  assert.ok(found, `family ${name}`);
  return found;
}

function scalars(snapshot: MetricsSnapshot, name: string): [Record<string, string>, number][] {
  const found = family(snapshot, name);
  assert.equal(found.kind, "scalar");
  return found.kind === "scalar" ? found.points.map((p) => [{ ...p.labels }, p.value]) : [];
}

describe("MetricRegistry", () => {
  it("adds counter increments per series", () => {
    const { registry } = testRegistry();
    registry.inc("hail_things_total", { kind: "push", outcome: "done" });
    registry.inc("hail_things_total", { kind: "push", outcome: "done" }, 2);
    registry.inc("hail_things_total", { kind: "push", outcome: "failed" });
    assert.deepEqual(scalars(registry.collect(), "hail_things_total"), [
      [{ kind: "push", outcome: "done" }, 3],
      [{ kind: "push", outcome: "failed" }, 1],
    ]);
  });

  it("exports an unlabelled counter as zero before its first increment", () => {
    const { registry } = testRegistry();
    assert.deepEqual(scalars(registry.collect(), "hail_plain_total"), [[{}, 0]]);
    assert.deepEqual(scalars(registry.collect(), "hail_depth"), []);
  });

  it("keeps the last value of a gauge and replaces all series at once", () => {
    const { registry } = testRegistry();
    registry.set("hail_depth", 4, { kind: "push" });
    registry.set("hail_depth", 2, { kind: "push" });
    registry.set("hail_depth", 9, { kind: "review" });
    registry.replace("hail_depth", [{ labels: { kind: "comment" }, value: 1 }]);
    assert.deepEqual(scalars(registry.collect(), "hail_depth"), [[{ kind: "comment" }, 1]]);
  });

  it("counts histogram observations into the first bucket whose bound is not exceeded", () => {
    const { registry } = testRegistry();
    for (const value of [0.5, 1, 1.01, 5, 60]) {
      registry.observe("hail_wait_seconds", value, { kind: "push" });
    }
    const found = family(registry.collect(), "hail_wait_seconds");
    assert.equal(found.kind, "histogram");
    if (found.kind !== "histogram") return;
    assert.deepEqual(found.bounds, [1, 5]);
    assert.deepEqual(found.points, [
      { labels: { kind: "push" }, counts: [2, 2, 1], sum: 67.51, count: 5 },
    ]);
  });

  it("drops and counts samples for unknown metrics, wrong types and bad values", () => {
    const { registry } = testRegistry({ rejectedMetric: "hail_rejected_total" });
    registry.inc("hail_missing_total");
    registry.set("hail_things_total", 1);
    registry.inc("hail_plain_total", {}, -1);
    registry.inc("hail_plain_total", {}, Number.NaN);
    registry.set("hail_depth", Infinity, { kind: "push" });
    registry.observe("hail_wait_seconds", Number.NaN, { kind: "push" });
    const snapshot = registry.collect();
    assert.deepEqual(scalars(snapshot, "hail_plain_total"), [[{}, 0]]);
    assert.deepEqual(scalars(snapshot, "hail_depth"), []);
    assert.deepEqual(scalars(snapshot, "hail_rejected_total"), [
      [{ reason: "bad-value" }, 4],
      [{ reason: "unknown-metric" }, 1],
      [{ reason: "wrong-type" }, 1],
    ]);
    assert.equal(registry.rejections().get("bad-value"), 4);
  });

  it("keeps the sample but not the identifier when a label value is refused", () => {
    const { registry } = testRegistry();
    registry.inc("hail_things_total", { kind: "octo-org/widgets#7", outcome: "done", pr: "7" });
    assert.deepEqual(scalars(registry.collect(), "hail_things_total"), [
      [{ kind: "other", outcome: "done" }, 1],
    ]);
    assert.equal(registry.rejections().get("label-value"), 1);
    assert.equal(registry.rejections().get("unknown-label"), 1);
  });

  it("folds label combinations beyond the cap into one overflow series", () => {
    const { registry } = testRegistry({ maxSeriesPerMetric: 3 });
    for (const kind of ["a", "b", "c", "d", "e", "a"]) {
      registry.inc("hail_things_total", { kind, outcome: "done" });
      registry.observe("hail_wait_seconds", 1, { kind });
    }
    const snapshot = registry.collect();
    assert.deepEqual(scalars(snapshot, "hail_things_total"), [
      [{ kind: "a", outcome: "done" }, 2],
      [{ kind: "b", outcome: "done" }, 1],
      [{ kind: "c", outcome: "done" }, 1],
      [{ kind: "other", outcome: "other" }, 2],
    ]);
    const waits = family(snapshot, "hail_wait_seconds");
    assert.equal(waits.points.length, 4);
    assert.equal(registry.rejections().get("series-limit"), 4);
  });

  it("stays bounded however many distinct values arrive", () => {
    const { registry } = testRegistry();
    for (let i = 0; i < 5000; i += 1) {
      registry.inc("hail_things_total", { kind: `k-${String(i)}x`, outcome: "done" });
    }
    const found = family(registry.collect(), "hail_things_total");
    assert.equal(found.points.length, 201);
    const total = found.kind === "scalar" ? found.points.reduce((sum, p) => sum + p.value, 0) : 0;
    assert.equal(total, 5000);
  });

  it("stamps snapshots from the injected clock", () => {
    const { registry, clock } = testRegistry();
    clock.advance(90_000);
    const snapshot = registry.collect();
    assert.equal(snapshot.startedAt.toISOString(), "2026-01-01T00:00:00.000Z");
    assert.equal(snapshot.takenAt.toISOString(), "2026-01-01T00:01:30.000Z");
  });

  it("hands accepted samples to the listener and survives a listener that throws", () => {
    const seen: AcceptedSample[] = [];
    const { registry } = testRegistry({
      onSample: (sample) => {
        seen.push(sample);
        throw new Error("listener failure");
      },
    });
    registry.inc("hail_things_total", { kind: "push", outcome: "done", pr: "7" });
    registry.inc("hail_missing_total");
    registry.observe("hail_wait_seconds", 3, { kind: "push" });
    assert.deepEqual(
      seen.map((s) => [s.definition.name, s.op, s.labels, s.value]),
      [
        ["hail_things_total", "inc", { kind: "push", outcome: "done" }, 1],
        ["hail_wait_seconds", "observe", { kind: "push" }, 3],
      ],
    );
  });

  it("refuses an invalid catalogue at construction", () => {
    assert.throws(
      () =>
        new MetricRegistry({
          now: () => new Date(0),
          definitions: [
            { name: "hail_by_pr_total", type: "counter", unit: "count", help: "x", labels: ["pr"] },
          ],
        }),
      /invalid metric definitions/u,
    );
  });
});
