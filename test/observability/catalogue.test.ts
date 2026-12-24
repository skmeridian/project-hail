import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import {
  findMetric,
  METRIC_CATALOGUE,
  REJECTED_METRIC,
} from "../../src/observability/catalogue.js";
import { validateDefinitions } from "../../src/observability/labelGuard.js";

interface DocRow {
  readonly type: string;
  readonly labels: string[];
  readonly meaning: string;
}

/** Reads the metric table of the documentation page: name -> type, labels, meaning. */
function documentedMetrics(): Map<string, DocRow> {
  const text = readFileSync(new URL("../../docs/observability.md", import.meta.url), "utf8");
  const rows = new Map<string, DocRow>();
  for (const line of text.split(/\r?\n/u)) {
    const cells = line.split("|").map((cell) => cell.trim());
    const name = /^`(hail_[a-z0-9_]+)`$/u.exec(cells[1] ?? "");
    if (name?.[1] === undefined) continue;
    const labels = [...(cells[3] ?? "").matchAll(/`([a-z0-9_]+)`/gu)].map(
      (match) => match[1] ?? "",
    );
    rows.set(name[1], { type: cells[2] ?? "", labels, meaning: cells[4] ?? "" });
  }
  return rows;
}

describe("METRIC_CATALOGUE", () => {
  it("is a valid set of definitions", () => {
    assert.deepEqual(validateDefinitions(METRIC_CATALOGUE), []);
  });

  it("declares the counter the registry reports its refusals to", () => {
    const definition = findMetric(REJECTED_METRIC);
    assert.equal(definition?.type, "counter");
    assert.deepEqual(definition?.labels, ["reason"]);
  });

  it("is documented metric for metric in docs/observability.md", () => {
    const documented = documentedMetrics();
    for (const definition of METRIC_CATALOGUE) {
      const row = documented.get(definition.name);
      assert.ok(row, `${definition.name} is missing from docs/observability.md`);
      assert.equal(row.type, definition.type, `type of ${definition.name}`);
      assert.deepEqual(row.labels, [...definition.labels], `labels of ${definition.name}`);
      assert.equal(row.meaning, definition.help, `meaning of ${definition.name}`);
    }
    const known = new Set<string>(METRIC_CATALOGUE.map((definition) => definition.name));
    for (const name of documented.keys()) {
      assert.ok(known.has(name), `${name} is documented but not in the catalogue`);
    }
  });
});
