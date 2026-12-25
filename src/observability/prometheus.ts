import type { LabelValues, MetricFamily, MetricsSnapshot } from "./types.js";

/**
 * The media type of the Prometheus text exposition format, version 0.0.4, as
 * given in https://prometheus.io/docs/instrumenting/exposition_formats/
 * (checked 2026-12-24).
 */
export const PROMETHEUS_CONTENT_TYPE = "text/plain; version=0.0.4; charset=utf-8";

/** Escapes a `HELP` docstring: backslash and line feed only. */
function escapeHelp(text: string): string {
  return text.replace(/\\/gu, "\\\\").replace(/\r?\n/gu, "\\n");
}

/** Escapes a label value: backslash, double quote and line feed. */
function escapeLabelValue(text: string): string {
  return text.replace(/\\/gu, "\\\\").replace(/"/gu, '\\"').replace(/\n/gu, "\\n");
}

/** Writes a sample value the way the format spells the special floats. */
export function formatPrometheusValue(value: number): string {
  if (Number.isNaN(value)) return "NaN";
  if (value === Infinity) return "+Inf";
  if (value === -Infinity) return "-Inf";
  return String(value);
}

function labelBlock(labels: LabelValues, extra?: readonly [string, string]): string {
  const pairs = Object.entries(labels).map(([key, value]) => `${key}="${escapeLabelValue(value)}"`);
  if (extra !== undefined) pairs.push(`${extra[0]}="${escapeLabelValue(extra[1])}"`);
  return pairs.length === 0 ? "" : `{${pairs.join(",")}}`;
}

function renderFamily(family: MetricFamily, lines: string[]): void {
  const { name, help, type } = family.definition;
  lines.push(`# HELP ${name} ${escapeHelp(help)}`, `# TYPE ${name} ${type}`);
  if (family.kind === "scalar") {
    for (const point of family.points) {
      lines.push(`${name}${labelBlock(point.labels)} ${formatPrometheusValue(point.value)}`);
    }
    return;
  }
  for (const point of family.points) {
    let cumulative = 0;
    family.bounds.forEach((bound, index) => {
      cumulative += point.counts[index] ?? 0;
      const le = formatPrometheusValue(bound);
      lines.push(`${name}_bucket${labelBlock(point.labels, ["le", le])} ${String(cumulative)}`);
    });
    lines.push(
      `${name}_bucket${labelBlock(point.labels, ["le", "+Inf"])} ${String(point.count)}`,
      `${name}_sum${labelBlock(point.labels)} ${formatPrometheusValue(point.sum)}`,
      `${name}_count${labelBlock(point.labels)} ${String(point.count)}`,
    );
  }
}

/**
 * Renders a snapshot in the Prometheus text exposition format 0.0.4.
 *
 * What it guarantees, each a rule of the format: one `HELP` and one `TYPE`
 * line per metric, both before its samples; all samples of a metric in one
 * group; histogram buckets cumulative, in increasing `le` order, ending with
 * `le="+Inf"` equal to `_count`; `\n` line endings with the last line
 * terminated; no timestamps (the scraper assigns them). Pure: the same
 * snapshot always gives the same text.
 */
export function renderPrometheus(snapshot: MetricsSnapshot): string {
  const lines: string[] = [];
  for (const family of snapshot.families) renderFamily(family, lines);
  return lines.length === 0 ? "" : `${lines.join("\n")}\n`;
}
