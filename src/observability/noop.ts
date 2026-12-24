import type { Metrics, MetricsExporter } from "./types.js";

/** The `none` backend: a `Metrics` that records nothing, for hosts that want no metrics at all. */
export const noopMetrics: Metrics = {
  inc: () => undefined,
  set: () => undefined,
  observe: () => undefined,
  replace: () => undefined,
};

/** An exporter with nothing to send. */
export const noopExporter: MetricsExporter = { flush: () => Promise.resolve() };

/**
 * Flushes several exporters as one. Resolves when all have settled and never
 * rejects, so one backend being down cannot delay or fail another.
 */
export function combineExporters(exporters: readonly MetricsExporter[]): MetricsExporter {
  return {
    flush: async () => {
      await Promise.allSettled(exporters.map((exporter) => exporter.flush()));
    },
  };
}
