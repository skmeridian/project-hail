import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  guardLabels,
  isBoundedLabelValue,
  OTHER_LABEL_VALUE,
  validateDefinitions,
} from "../../src/observability/labelGuard.js";
import type { MetricDefinition } from "../../src/observability/types.js";

const counter: MetricDefinition = {
  name: "hail_things_total",
  type: "counter",
  unit: "count",
  help: "Things.",
  labels: ["kind", "outcome"],
};

describe("isBoundedLabelValue", () => {
  it("accepts category-shaped values", () => {
    for (const value of [
      "",
      "run.fixer",
      "done",
      "2xx",
      "hail-bot",
      "model-large-v2",
      "octo/widgets",
    ]) {
      assert.equal(isBoundedLabelValue(value), true, value);
    }
  });

  it("refuses identifier-shaped values", () => {
    const refused = [
      "42",
      "0123456",
      "3f9a2c1",
      "3f9a2c1d5e6b7a8c9d0e1f2a3b4c5d6e7f8a9b0c",
      "octo-org/widgets#12",
      "octo-org/widgets#12@gitlab",
      "two words",
      "line\nbreak",
      "x".repeat(65),
    ];
    for (const value of refused) assert.equal(isBoundedLabelValue(value), false, value);
  });

  it("does not mistake a hexadecimal-looking word for a commit", () => {
    assert.equal(isBoundedLabelValue("feedback"), true);
    assert.equal(isBoundedLabelValue("decade"), true);
  });
});

describe("guardLabels", () => {
  it("orders values by declaration and fills a missing label with the empty string", () => {
    const guarded = guardLabels(counter, { outcome: "done" });
    assert.deepEqual(guarded.values, ["", "done"]);
    assert.deepEqual(guarded.rejections, []);
  });

  it("removes an undeclared label and reports it", () => {
    const guarded = guardLabels(counter, { kind: "push", outcome: "done", pr: "7" });
    assert.deepEqual(guarded.values, ["push", "done"]);
    assert.deepEqual(guarded.rejections, ["unknown-label"]);
  });

  it("replaces an identifier-shaped value and reports it", () => {
    const guarded = guardLabels(counter, { kind: "octo-org/widgets#7", outcome: "done" });
    assert.deepEqual(guarded.values, [OTHER_LABEL_VALUE, "done"]);
    assert.deepEqual(guarded.rejections, ["label-value"]);
  });
});

describe("validateDefinitions", () => {
  const problemsOf = (patch: Partial<MetricDefinition>): string[] =>
    validateDefinitions([{ ...counter, ...patch }]);

  it("accepts a well-formed definition", () => {
    assert.deepEqual(validateDefinitions([counter]), []);
  });

  it("refuses names outside the scheme and duplicates", () => {
    assert.equal(problemsOf({ name: "things_total" }).length, 1);
    assert.equal(problemsOf({ name: "hail_Things_total" }).length, 1);
    assert.match(validateDefinitions([counter, counter]).join("\n"), /declared twice/u);
  });

  it("ties the _total suffix to counters", () => {
    assert.match(problemsOf({ name: "hail_things" }).join("\n"), /must end in _total/u);
    assert.match(problemsOf({ type: "gauge" }).join("\n"), /only a counter/u);
  });

  it("refuses labels that would carry an identifier", () => {
    const untrusted = ["title", "login", "email", "repo", "path", "url", "message"];
    const ids = ["pr", "sha", "head", "thread_key", "job_id", "user", "branch", "le"];
    for (const label of [...ids, ...untrusted]) {
      assert.match(problemsOf({ labels: [label] }).join("\n"), /identifier or is reserved/u, label);
    }
  });

  it("requires strictly increasing buckets on histograms only", () => {
    const histogram = { name: "hail_wait_seconds", type: "histogram" } as const;
    assert.match(problemsOf(histogram).join("\n"), /needs buckets/u);
    assert.match(problemsOf({ ...histogram, buckets: [1, 1] }).join("\n"), /strictly increasing/u);
    assert.deepEqual(problemsOf({ ...histogram, buckets: [1, 2] }), []);
    assert.match(problemsOf({ buckets: [1] }).join("\n"), /only a histogram/u);
  });
});
