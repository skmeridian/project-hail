import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { METRIC_CATALOGUE } from "../../src/observability/catalogue.js";
import { formatPrometheusValue, renderPrometheus } from "../../src/observability/prometheus.js";
import { MetricRegistry } from "../../src/observability/registry.js";
import type { MetricsSnapshot } from "../../src/observability/types.js";
import { testRegistry } from "./support.js";

const SAMPLE_LINE =
  /^(hail_[a-z0-9_]+)(?:\{((?:[a-z_][a-z0-9_]*="(?:[^"\\\n]|\\\\|\\"|\\n)*",?)*)\})? (\S+)$/u;

describe("renderPrometheus", () => {
  it("renders counters, gauges and cumulative histogram buckets", () => {
    const { registry } = testRegistry();
    registry.inc("hail_things_total", { kind: "push", outcome: "done" }, 3);
    registry.set("hail_depth", 2.5, { kind: "push" });
    for (const value of [0.5, 3, 60])
      registry.observe("hail_wait_seconds", value, { kind: "push" });
    assert.equal(
      renderPrometheus(registry.collect()),
      [
        "# HELP hail_things_total Things done.",
        "# TYPE hail_things_total counter",
        'hail_things_total{kind="push",outcome="done"} 3',
        "# HELP hail_plain_total No labels.",
        "# TYPE hail_plain_total counter",
        "hail_plain_total 0",
        "# HELP hail_depth Depth.",
        "# TYPE hail_depth gauge",
        'hail_depth{kind="push"} 2.5',
        "# HELP hail_wait_seconds Wait.",
        "# TYPE hail_wait_seconds histogram",
        'hail_wait_seconds_bucket{kind="push",le="1"} 1',
        'hail_wait_seconds_bucket{kind="push",le="5"} 2',
        'hail_wait_seconds_bucket{kind="push",le="+Inf"} 3',
        'hail_wait_seconds_sum{kind="push"} 63.5',
        'hail_wait_seconds_count{kind="push"} 3',
        "# HELP hail_rejected_total Refusals.",
        "# TYPE hail_rejected_total counter",
        "",
      ].join("\n"),
    );
  });

  it("escapes help text and label values as the format requires", () => {
    const snapshot: MetricsSnapshot = {
      startedAt: new Date(0),
      takenAt: new Date(0),
      families: [
        {
          kind: "scalar",
          definition: {
            name: "hail_odd",
            type: "gauge",
            unit: "count",
            help: "A back\\slash and\r\na break.",
            labels: ["note"],
          },
          points: [{ labels: { note: 'say "hi"\\\n' }, value: 1 }],
        },
      ],
    };
    assert.equal(
      renderPrometheus(snapshot),
      [
        "# HELP hail_odd A back\\\\slash and\\na break.",
        "# TYPE hail_odd gauge",
        'hail_odd{note="say \\"hi\\"\\\\\\n"} 1',
        "",
      ].join("\n"),
    );
  });

  it("spells the special float values", () => {
    assert.equal(formatPrometheusValue(Infinity), "+Inf");
    assert.equal(formatPrometheusValue(-Infinity), "-Inf");
    assert.equal(formatPrometheusValue(Number.NaN), "NaN");
    assert.equal(formatPrometheusValue(0.25), "0.25");
  });

  it("renders nothing for an empty snapshot", () => {
    assert.equal(
      renderPrometheus({ startedAt: new Date(0), takenAt: new Date(0), families: [] }),
      "",
    );
  });

  it("renders the whole catalogue as well-formed lines with one TYPE before each metric's samples", () => {
    const registry = new MetricRegistry({ definitions: METRIC_CATALOGUE, now: () => new Date(0) });
    for (const definition of METRIC_CATALOGUE) {
      const labels = Object.fromEntries(definition.labels.map((label) => [label, "value-a"]));
      if (definition.type === "counter") registry.inc(definition.name, labels);
      if (definition.type === "gauge") registry.set(definition.name, 1.5, labels);
      if (definition.type === "histogram") registry.observe(definition.name, 2, labels);
    }
    const text = renderPrometheus(registry.collect());
    assert.ok(text.endsWith("\n"));
    assert.ok(!text.includes("\r"));
    const typed = new Map<string, string>();
    const sampled = new Set<string>();
    for (const line of text.slice(0, -1).split("\n")) {
      const type = /^# TYPE (\S+) (counter|gauge|histogram)$/u.exec(line);
      if (type !== null) {
        const name = type[1] ?? "";
        assert.ok(!typed.has(name), `second TYPE for ${name}`);
        assert.ok(!sampled.has(name), `TYPE after samples for ${name}`);
        typed.set(name, type[2] ?? "");
        continue;
      }
      if (line.startsWith("# HELP ")) continue;
      const sample = SAMPLE_LINE.exec(line);
      assert.ok(sample, `malformed line: ${line}`);
      const base = (sample[1] ?? "").replace(/_(?:bucket|sum|count)$/u, "");
      const owner = typed.has(sample[1] ?? "") ? (sample[1] ?? "") : base;
      assert.ok(typed.has(owner), `sample before TYPE: ${line}`);
      sampled.add(owner);
      assert.ok(Number.isFinite(Number(sample[3])), `value in: ${line}`);
    }
    assert.deepEqual(
      [...typed.keys()],
      METRIC_CATALOGUE.map((definition) => definition.name),
    );
    assert.equal(sampled.size, METRIC_CATALOGUE.length);
  });
});
