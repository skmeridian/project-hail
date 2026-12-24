/**
 * Observability contracts: what a metric is, how code records one, and how an
 * exporter reads what was recorded. Nothing here knows a monitoring vendor;
 * every backend is an exporter written against these types.
 */

/** The three instrument kinds. A counter only goes up, a gauge is a current value, a histogram counts observations into fixed buckets. */
export type MetricType = "counter" | "gauge" | "histogram";

/** The unit of a metric's value, in the base units Prometheus and OpenTelemetry both expect. */
export type MetricUnit = "count" | "seconds" | "bytes" | "tokens" | "usd" | "ratio";

/**
 * The declaration of one metric. A metric that is not declared cannot be
 * recorded, and a label that is not listed here cannot be attached, which is
 * what keeps the number of time series bounded.
 */
export interface MetricDefinition {
  /** `hail_` followed by lowercase words; counters end in `_total`. Part of the stable contract. */
  readonly name: string;
  readonly type: MetricType;
  /** One sentence for the exposition `HELP` line and the documentation. */
  readonly help: string;
  readonly unit: MetricUnit;
  /** The only label names a sample may carry. Never a pull request number, a commit or a thread key. */
  readonly labels: readonly string[];
  /** Upper bounds of a histogram's buckets, strictly increasing. Required for histograms, absent otherwise. */
  readonly buckets?: readonly number[];
}

/** Label names mapped to values for one sample. */
export type LabelValues = Readonly<Record<string, string>>;

/** One series of a gauge, for {@link Metrics.replace}. */
export interface GaugePoint {
  readonly labels: LabelValues;
  readonly value: number;
}

/**
 * How code records measurements. Recording never throws and never does IO:
 * a bad name, label or value is dropped and counted, because a metrics
 * mistake must not fail the job that made it.
 */
export interface Metrics<Name extends string = string> {
  /** Adds `value` (default 1, never negative) to a counter. */
  inc(name: Name, labels?: LabelValues, value?: number): void;
  /** Sets one series of a gauge. */
  set(name: Name, value: number, labels?: LabelValues): void;
  /** Records one observation in a histogram. */
  observe(name: Name, value: number, labels?: LabelValues): void;
  /**
   * Replaces every series of a gauge at once. Used for values read from the
   * database, so a series whose row disappeared does not linger at its old value.
   */
  replace(name: Name, points: readonly GaugePoint[]): void;
}

/** One counter or gauge series in a snapshot. */
export interface ScalarPoint {
  readonly labels: LabelValues;
  readonly value: number;
}

/** One histogram series in a snapshot. */
export interface HistogramPoint {
  readonly labels: LabelValues;
  /** Observations per bucket, NOT cumulative. One entry per bound plus a last one for everything above. */
  readonly counts: readonly number[];
  readonly sum: number;
  readonly count: number;
}

/** Every series of one metric at the moment of a snapshot. */
export type MetricFamily =
  | {
      readonly definition: MetricDefinition;
      readonly kind: "scalar";
      readonly points: readonly ScalarPoint[];
    }
  | {
      readonly definition: MetricDefinition;
      readonly kind: "histogram";
      readonly bounds: readonly number[];
      readonly points: readonly HistogramPoint[];
    };

/** A consistent copy of the registry. Counters and histograms are cumulative since `startedAt`. */
export interface MetricsSnapshot {
  /** When the registry was created; the start of every cumulative series. */
  readonly startedAt: Date;
  readonly takenAt: Date;
  /** In declaration order; series sorted by label values, so output is deterministic. */
  readonly families: readonly MetricFamily[];
}

/** The read side of a registry. Exporters depend on this, never on the registry class. */
export interface MetricsReader {
  collect(): MetricsSnapshot;
}

/** Why a sample, or part of one, was refused. Reported through the registry's own counter. */
export type RejectionReason =
  "unknown-metric" | "wrong-type" | "unknown-label" | "label-value" | "series-limit" | "bad-value";

/** A sample that passed every check, as handed to a push-style exporter. */
export interface AcceptedSample {
  readonly definition: MetricDefinition;
  readonly op: "inc" | "set" | "observe";
  /** Exactly the declared labels, after sanitising. */
  readonly labels: LabelValues;
  readonly value: number;
}

/**
 * An exporter that sends data somewhere. `flush` is called at the end of a
 * job or a serverless invocation and on shutdown; it resolves when the data
 * is sent or given up on, and never rejects.
 */
export interface MetricsExporter {
  flush(): Promise<void>;
}
