import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import { parse } from "yaml";

import { parseConfig } from "../../src/config/parse.js";
import { METRIC_CATALOGUE } from "../../src/observability/catalogue.js";
import type { MetricDefinition } from "../../src/observability/types.js";
import { minimal } from "../config/fixtures.js";

const DEFINITIONS: readonly MetricDefinition[] = METRIC_CATALOGUE;

function read(relative: string): string {
  return readFileSync(new URL(`../../deploy/observability/${relative}`, import.meta.url), "utf8");
}

/** Labels a scraper adds, plus the histogram bucket label. */
const BUILT_IN_LABELS: readonly string[] = ["le", "instance", "job"];

/** The catalogue metrics an expression reads. Fails on any `hail_*` token that is not one. */
function metricsIn(expr: string, where: string): MetricDefinition[] {
  const found: MetricDefinition[] = [];
  for (const [token] of expr.matchAll(/\bhail_[a-z0-9_]+/gu)) {
    const base = token.replace(/_(?:bucket|sum|count)$/u, "");
    const definition =
      DEFINITIONS.find((entry) => entry.name === token) ??
      DEFINITIONS.find((entry) => entry.name === base && entry.type === "histogram");
    assert.ok(definition, `${where}: ${token} is not in the metric catalogue`);
    found.push(definition);
  }
  assert.ok(found.length > 0, `${where}: no hail_* metric in: ${expr}`);
  return found;
}

/** Every label an expression groups by, matches on, or prints in a legend or annotation. */
function labelsIn(expr: string, templates: readonly string[]): string[] {
  const labels: string[] = [];
  for (const match of expr.matchAll(/\b(?:by|without)\s*\(([^)]*)\)/gu)) {
    labels.push(...(match[1] ?? "").split(",").map((label) => label.trim()));
  }
  for (const match of expr.matchAll(/\{([^}]*)\}/gu)) {
    for (const matcher of (match[1] ?? "").matchAll(/([a-z_][a-z0-9_]*)\s*(?:=~|!~|!=|=)/gu)) {
      labels.push(matcher[1] ?? "");
    }
  }
  for (const template of templates) {
    for (const match of template.matchAll(/\{\{\s*(?:\$labels\.)?([a-z_][a-z0-9_]*)\s*\}\}/gu)) {
      labels.push(match[1] ?? "");
    }
  }
  return labels.filter((label) => label !== "");
}

function checkExpression(
  expr: string,
  templates: readonly string[],
  where: string,
): MetricDefinition[] {
  const metrics = metricsIn(expr, where);
  const allowed = new Set<string>([
    ...BUILT_IN_LABELS,
    ...metrics.flatMap((metric) => metric.labels),
  ]);
  for (const label of labelsIn(expr, templates)) {
    assert.ok(
      allowed.has(label),
      `${where}: label ${label} is not declared by the metrics it uses`,
    );
  }
  return metrics;
}

/**
 * Gauges read from the database are reported identically by every process,
 * so summing them across instances multiplies the real value.
 */
function assertNoSharedGaugeSum(expr: string, where: string): void {
  const shared = DEFINITIONS.filter((entry) => entry.help.includes("Read from the database"));
  assert.ok(shared.length >= 5);
  for (const metric of shared) {
    const summed = new RegExp(`\\bsum(?:\\s+by\\s*\\([^)]*\\))?\\s*\\(\\s*${metric.name}\\b`, "u");
    assert.doesNotMatch(expr, summed, `${where}: sums ${metric.name} across instances`);
  }
}

interface Panel {
  readonly type: string;
  readonly title: string;
  readonly description?: string;
  readonly targets?: readonly { readonly expr: string; readonly legendFormat?: string }[];
}

describe("example Grafana dashboard", () => {
  const dashboard = JSON.parse(read("grafana/hail-overview.json")) as {
    readonly panels: readonly Panel[];
    readonly templating: {
      readonly list: readonly { readonly name: string; readonly type: string }[];
    };
  };
  const panels = dashboard.panels.filter((panel) => panel.type !== "row");

  it("uses only catalogue metrics and the labels they declare", () => {
    assert.ok(panels.length > 0);
    for (const panel of panels) {
      assert.ok((panel.description ?? "") !== "", `${panel.title}: description`);
      assert.ok((panel.targets ?? []).length > 0, `${panel.title}: targets`);
      for (const target of panel.targets ?? []) {
        checkExpression(target.expr, [target.legendFormat ?? ""], `panel "${panel.title}"`);
      }
    }
  });

  it("shows every metric in the catalogue", () => {
    const shown = new Set(
      panels.flatMap((panel) =>
        (panel.targets ?? []).flatMap((target) =>
          metricsIn(target.expr, panel.title).map((metric) => metric.name),
        ),
      ),
    );
    for (const definition of DEFINITIONS) {
      assert.ok(shown.has(definition.name), `${definition.name} has no panel`);
    }
  });

  it("never sums a gauge that every instance reads from the database", () => {
    for (const panel of panels) {
      for (const target of panel.targets ?? []) assertNoSharedGaugeSum(target.expr, panel.title);
    }
  });

  it("takes its data source from a variable, not a fixed identifier", () => {
    assert.deepEqual(
      dashboard.templating.list.map((entry) => [entry.name, entry.type]),
      [["datasource", "datasource"]],
    );
    assert.ok(!read("grafana/hail-overview.json").includes('"uid": "prometheus"'));
  });
});

interface Rule {
  readonly alert: string;
  readonly expr: string;
  readonly for?: string;
  readonly labels?: Readonly<Record<string, string>>;
  readonly annotations?: Readonly<Record<string, string>>;
}

describe("docs/metrics.md", () => {
  it("names only metrics of the catalogue", () => {
    const page = readFileSync(new URL("../../docs/metrics.md", import.meta.url), "utf8");
    metricsIn(page, "docs/metrics.md");
    for (const [, query = ""] of page.matchAll(/```promql\r?\n([\s\S]*?)```/gu)) {
      checkExpression(query, [], "docs/metrics.md");
    }
  });
});

describe("example Prometheus alert rules", () => {
  const file = parse(read("prometheus/alerts.yml")) as {
    readonly groups: readonly { readonly name: string; readonly rules: readonly Rule[] }[];
  };
  const rules = file.groups.flatMap((group) => group.rules);

  it("uses only catalogue metrics and the labels they declare", () => {
    assert.ok(rules.length >= 10);
    for (const rule of rules) {
      checkExpression(rule.expr, Object.values(rule.annotations ?? {}), `alert ${rule.alert}`);
    }
  });

  it("never sums a gauge that every instance reads from the database", () => {
    for (const rule of rules) assertNoSharedGaugeSum(rule.expr, rule.alert);
    assert.throws(() => {
      assertNoSharedGaugeSum("sum by (kind) (hail_queue_depth) > 5", "self-check");
    });
    assert.throws(() => {
      assertNoSharedGaugeSum("sum(hail_breakers_open)", "self-check");
    });
  });

  it("gives every alert a unique name, a severity, a summary and a description", () => {
    const names = rules.map((rule) => rule.alert);
    assert.equal(new Set(names).size, names.length);
    for (const rule of rules) {
      assert.match(rule.alert, /^Hail[A-Za-z]+$/u);
      assert.ok(
        ["info", "warning", "critical"].includes(rule.labels?.["severity"] ?? ""),
        rule.alert,
      );
      assert.ok((rule.annotations?.["summary"] ?? "") !== "", rule.alert);
      assert.ok((rule.annotations?.["description"] ?? "") !== "", rule.alert);
      if (rule.for !== undefined) assert.match(rule.for, /^[0-9]+[smhd]$/u, rule.alert);
    }
  });

  it("only prints labels in an annotation that the expression keeps", () => {
    for (const rule of rules) {
      const kept = new Set(
        [...rule.expr.matchAll(/\bby\s*\(([^)]*)\)/gu)].flatMap((match) =>
          (match[1] ?? "").split(",").map((label) => label.trim()),
        ),
      );
      for (const text of Object.values(rule.annotations ?? {})) {
        for (const match of text.matchAll(/\$labels\.([a-z_]+)/gu)) {
          assert.ok(
            kept.has(match[1] ?? ""),
            `${rule.alert}: $labels.${match[1] ?? ""} is aggregated away`,
          );
        }
      }
    }
  });
});

describe("example collector and scrape configuration", () => {
  it("scrapes the port and the path that are the defaults", () => {
    const metrics = parseConfig(minimal({ observability: { metrics: { exporter: "prometheus" } } }))
      .observability.metrics;
    assert.ok(metrics.exporter === "prometheus");
    const [job] = (
      parse(read("prometheus/scrape.example.yml")) as {
        scrape_configs: { metrics_path: string; static_configs: { targets: string[] }[] }[];
      }
    ).scrape_configs;
    assert.equal(job?.metrics_path, metrics.path);
    const targets = job.static_configs.flatMap((entry) => entry.targets);
    assert.ok(targets.length > 0);
    for (const target of targets) assert.ok(target.endsWith(`:${String(metrics.port)}`), target);
  });

  it("parses as YAML and contains no credential", () => {
    for (const path of ["prometheus/scrape.example.yml", "otel-collector/config.example.yaml"]) {
      const text = read(path);
      assert.equal(typeof parse(text), "object", path);
      assert.doesNotMatch(text, /password|secret|token|api[_-]?key|bearer/iu, path);
    }
  });
});
