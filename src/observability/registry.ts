import { guardLabels, labelsOf, OTHER_LABEL_VALUE, validateDefinitions } from "./labelGuard.js";
import type {
  AcceptedSample,
  GaugePoint,
  HistogramPoint,
  LabelValues,
  MetricDefinition,
  MetricFamily,
  Metrics,
  MetricsReader,
  MetricsSnapshot,
  RejectionReason,
  ScalarPoint,
} from "./types.js";

/** Default cap on series per metric before new label combinations fold into the overflow series. */
export const DEFAULT_MAX_SERIES_PER_METRIC = 200;

/** What a registry is built from. */
export interface RegistryOptions {
  readonly definitions: readonly MetricDefinition[];
  /** The time source (a `Clock`'s `now`), so snapshots are deterministic in tests. */
  readonly now: () => Date;
  /** See {@link DEFAULT_MAX_SERIES_PER_METRIC}. */
  readonly maxSeriesPerMetric?: number;
  /** Name of a counter with a `reason` label that receives refusals, when it is among the definitions. */
  readonly rejectedMetric?: string;
  /** Called with every accepted sample, for push-per-event exporters. A throwing listener is ignored. */
  readonly onSample?: (sample: AcceptedSample) => void;
}

interface HistogramState {
  readonly counts: number[];
  sum: number;
  count: number;
}

interface Entry {
  readonly definition: MetricDefinition;
  readonly scalars: Map<string, number>;
  readonly histograms: Map<string, HistogramState>;
}

const SEPARATOR = "\u0000";

/**
 * The in-process metrics store: cumulative counters and histograms, current
 * gauges, all in memory and all bounded.
 *
 * Invariants: recording never throws and never does IO; a series exists only
 * for a declared metric with declared labels; the number of series per metric
 * never exceeds the cap plus one overflow series, whatever callers pass.
 * The registry is process-local, so values that must be right across many
 * workers (queue depth, breakers) are read from the database and written
 * with {@link MetricRegistry.replace}.
 */
export class MetricRegistry implements Metrics, MetricsReader {
  private readonly entries = new Map<string, Entry>();
  private readonly rejected = new Map<RejectionReason, number>();
  private readonly startedAt: Date;
  private readonly now: () => Date;
  private readonly maxSeries: number;
  private readonly rejectedMetric: string | undefined;
  private readonly onSample: ((sample: AcceptedSample) => void) | undefined;

  /** @throws Error listing every invalid definition; a bad catalogue must fail at start-up. */
  constructor(options: RegistryOptions) {
    const problems = validateDefinitions(options.definitions);
    if (problems.length > 0) {
      throw new Error(`invalid metric definitions:\n${problems.join("\n")}`);
    }
    for (const definition of options.definitions) {
      this.entries.set(definition.name, {
        definition,
        scalars: new Map(),
        histograms: new Map(),
      });
    }
    this.now = options.now;
    this.startedAt = options.now();
    this.maxSeries = Math.max(1, options.maxSeriesPerMetric ?? DEFAULT_MAX_SERIES_PER_METRIC);
    this.rejectedMetric = options.rejectedMetric;
    this.onSample = options.onSample;
  }

  inc(name: string, labels: LabelValues = {}, value = 1): void {
    const entry = this.entryFor(name, "counter");
    if (entry === undefined) return;
    if (!Number.isFinite(value) || value < 0) return this.reject("bad-value");
    const values = this.seriesFor(entry, labels, entry.scalars);
    const key = values.join(SEPARATOR);
    entry.scalars.set(key, (entry.scalars.get(key) ?? 0) + value);
    this.emit(entry.definition, "inc", values, value);
  }

  set(name: string, value: number, labels: LabelValues = {}): void {
    const entry = this.entryFor(name, "gauge");
    if (entry === undefined) return;
    if (!Number.isFinite(value)) return this.reject("bad-value");
    const values = this.seriesFor(entry, labels, entry.scalars);
    entry.scalars.set(values.join(SEPARATOR), value);
    this.emit(entry.definition, "set", values, value);
  }

  observe(name: string, value: number, labels: LabelValues = {}): void {
    const entry = this.entryFor(name, "histogram");
    if (entry === undefined) return;
    if (!Number.isFinite(value)) return this.reject("bad-value");
    const bounds = entry.definition.buckets ?? [];
    const values = this.seriesFor(entry, labels, entry.histograms);
    const key = values.join(SEPARATOR);
    let state = entry.histograms.get(key);
    if (state === undefined) {
      state = { counts: new Array<number>(bounds.length + 1).fill(0), sum: 0, count: 0 };
      entry.histograms.set(key, state);
    }
    const found = bounds.findIndex((bound) => value <= bound);
    const slot = found === -1 ? bounds.length : found;
    state.counts[slot] = (state.counts[slot] ?? 0) + 1;
    state.sum += value;
    state.count += 1;
    this.emit(entry.definition, "observe", values, value);
  }

  replace(name: string, points: readonly GaugePoint[]): void {
    const entry = this.entryFor(name, "gauge");
    if (entry === undefined) return;
    entry.scalars.clear();
    for (const point of points) this.set(name, point.value, point.labels);
  }

  collect(): MetricsSnapshot {
    const families: MetricFamily[] = [];
    for (const entry of this.entries.values()) {
      const definition = entry.definition;
      if (definition.type === "histogram") {
        const bounds = definition.buckets ?? [];
        const points: HistogramPoint[] = sortedKeys(entry.histograms).map((key) => {
          const state = entry.histograms.get(key);
          return {
            labels: labelsOf(definition, key.split(SEPARATOR)),
            counts: [...(state?.counts ?? [])],
            sum: state?.sum ?? 0,
            count: state?.count ?? 0,
          };
        });
        if (points.length === 0 && definition.labels.length === 0) {
          points.push({ labels: {}, counts: bounds.map(() => 0).concat(0), sum: 0, count: 0 });
        }
        families.push({ definition, kind: "histogram", bounds, points });
        continue;
      }
      const points: ScalarPoint[] = sortedKeys(entry.scalars).map((key) => ({
        labels: labelsOf(definition, definition.labels.length === 0 ? [] : key.split(SEPARATOR)),
        value: entry.scalars.get(key) ?? 0,
      }));
      // An unlabelled counter is exported as 0 from the start so a rate over it is defined.
      if (points.length === 0 && definition.type === "counter" && definition.labels.length === 0) {
        points.push({ labels: {}, value: 0 });
      }
      families.push({ definition, kind: "scalar", points });
    }
    return { startedAt: this.startedAt, takenAt: this.now(), families };
  }

  /** Refusals so far by reason, for tests and for `hail status`. */
  rejections(): ReadonlyMap<RejectionReason, number> {
    return new Map(this.rejected);
  }

  private entryFor(name: string, type: MetricDefinition["type"]): Entry | undefined {
    const entry = this.entries.get(name);
    if (entry === undefined) {
      this.reject("unknown-metric");
      return undefined;
    }
    if (entry.definition.type !== type) {
      this.reject("wrong-type");
      return undefined;
    }
    return entry;
  }

  /** Sanitises labels and applies the series cap; returns the ordered values of the series to write. */
  private seriesFor(
    entry: Entry,
    labels: LabelValues,
    existing: ReadonlyMap<string, unknown>,
  ): readonly string[] {
    const guarded = guardLabels(entry.definition, labels);
    for (const reason of guarded.rejections) this.reject(reason);
    if (existing.has(guarded.values.join(SEPARATOR)) || existing.size < this.maxSeries) {
      return guarded.values;
    }
    this.reject("series-limit");
    return entry.definition.labels.map(() => OTHER_LABEL_VALUE);
  }

  private reject(reason: RejectionReason): void {
    this.rejected.set(reason, (this.rejected.get(reason) ?? 0) + 1);
    const entry =
      this.rejectedMetric === undefined ? undefined : this.entries.get(this.rejectedMetric);
    if (entry?.definition.type !== "counter") return;
    // Written directly: going through `inc` could recurse if this counter were itself misdeclared.
    const key = entry.definition.labels
      .map((label) => (label === "reason" ? reason : ""))
      .join(SEPARATOR);
    entry.scalars.set(key, (entry.scalars.get(key) ?? 0) + 1);
  }

  private emit(
    definition: MetricDefinition,
    op: AcceptedSample["op"],
    values: readonly string[],
    value: number,
  ): void {
    if (this.onSample === undefined) return;
    try {
      this.onSample({ definition, op, labels: labelsOf(definition, values), value });
    } catch {
      // A listener failure must not reach the code that recorded the sample.
    }
  }
}

function sortedKeys(map: ReadonlyMap<string, unknown>): string[] {
  return [...map.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}
