import { OTLP_SCOPE, otlpResource, sendOtlp, unixNanos } from "./otlp.js";
import type { OtlpDeps, OtlpKeyValue, OtlpTarget } from "./otlp.js";
import { outageLog } from "./outage.js";
import type {
  LabelValues,
  MetricFamily,
  MetricsExporter,
  MetricsReader,
  MetricsSnapshot,
  MetricUnit,
} from "./types.js";

/** `AGGREGATION_TEMPORALITY_CUMULATIVE` in the OTLP metrics data model. */
const CUMULATIVE = 2;

/** Catalogue units in the UCUM spelling OTLP uses. */
const UNITS: Readonly<Record<MetricUnit, string>> = {
  count: "1",
  ratio: "1",
  seconds: "s",
  bytes: "By",
  tokens: "{token}",
  usd: "{USD}",
};

function attributes(labels: LabelValues): OtlpKeyValue[] {
  return Object.entries(labels)
    .filter(([, value]) => value !== "")
    .map(([key, value]) => ({ key, value: { stringValue: value } }));
}

function encodeFamily(family: MetricFamily, start: string, time: string): Record<string, unknown> {
  const { name, help, unit, type } = family.definition;
  const head = { name, description: help, unit: UNITS[unit] };
  if (family.kind === "histogram") {
    return {
      ...head,
      histogram: {
        aggregationTemporality: CUMULATIVE,
        dataPoints: family.points.map((point) => ({
          attributes: attributes(point.labels),
          startTimeUnixNano: start,
          timeUnixNano: time,
          count: String(point.count),
          sum: point.sum,
          bucketCounts: point.counts.map((count) => String(count)),
          explicitBounds: [...family.bounds],
        })),
      },
    };
  }
  if (type === "counter") {
    return {
      ...head,
      sum: {
        aggregationTemporality: CUMULATIVE,
        isMonotonic: true,
        dataPoints: family.points.map((point) => ({
          attributes: attributes(point.labels),
          startTimeUnixNano: start,
          timeUnixNano: time,
          asDouble: point.value,
        })),
      },
    };
  }
  return {
    ...head,
    gauge: {
      dataPoints: family.points.map((point) => ({
        attributes: attributes(point.labels),
        timeUnixNano: time,
        asDouble: point.value,
      })),
    },
  };
}

/**
 * Encodes a snapshot as an OTLP `ExportMetricsServiceRequest` in JSON.
 *
 * Counters become monotonic cumulative sums, gauges become gauges, and
 * histograms become explicit-bucket histograms whose `bucketCounts` are per
 * bucket (not running totals) with one more entry than `explicitBounds`, as
 * the data model requires. Metric names are the catalogue names unchanged,
 * so a query written for one backend reads the same in another. Metrics
 * without any series are left out. Pure.
 */
export function encodeOtlpMetrics(
  snapshot: MetricsSnapshot,
  resource: Readonly<Record<string, string>>,
): Record<string, unknown> {
  const start = unixNanos(snapshot.startedAt);
  const time = unixNanos(snapshot.takenAt);
  return {
    resourceMetrics: [
      {
        resource: otlpResource(resource),
        scopeMetrics: [
          {
            scope: OTLP_SCOPE,
            metrics: snapshot.families
              .filter((family) => family.points.length > 0)
              .map((family) => encodeFamily(family, start, time)),
          },
        ],
      },
    ],
  };
}

/** What the OTLP metrics exporter is built from. */
export interface OtlpMetricsOptions {
  readonly reader: MetricsReader;
  readonly target: OtlpTarget;
  /** Resource attributes; set at least `service.name`, and `service.instance.id` when several hosts report. */
  readonly resource: Readonly<Record<string, string>>;
}

/**
 * Builds the push exporter for metrics. Each `flush` sends the whole
 * cumulative state, so a lost request loses nothing but freshness, and a
 * run-once worker or a serverless function can flush once before it exits.
 *
 * Because values are cumulative per process, every reporting process needs
 * its own `service.instance.id`; otherwise a backend sees one series being
 * reset again and again.
 *
 * A receiver that is down or refuses is logged at the first failed flush and
 * when a flush succeeds again, never at the tries between.
 */
export function createOtlpMetricsExporter(
  deps: OtlpDeps,
  options: OtlpMetricsOptions,
): MetricsExporter {
  const signal = "metrics";
  const outage = outageLog(
    deps.log,
    { failed: "otlp.export.failed", recovered: "otlp.export.recovered" },
    { signal },
  );
  const refused = outageLog(
    deps.log,
    { failed: "otlp.export.rejected", recovered: "otlp.export.accepted" },
    { signal },
  );
  return {
    flush: async () => {
      try {
        const body = encodeOtlpMetrics(options.reader.collect(), options.resource);
        const sent = await sendOtlp({ ...deps, log: undefined }, options.target, signal, body);
        if (!sent.ok) {
          outage.failed({ status: sent.status, attempts: sent.attempts });
          return;
        }
        outage.succeeded();
        if (sent.rejected > 0) refused.failed({ rejected: sent.rejected });
        else refused.succeeded();
      } catch {
        outage.failed({ status: null, attempts: 0 });
      }
    },
  };
}
