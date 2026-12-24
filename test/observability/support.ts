import { MetricRegistry } from "../../src/observability/registry.js";
import type { RegistryOptions } from "../../src/observability/registry.js";
import type { MetricDefinition } from "../../src/observability/types.js";
import { FakeClock } from "../fakes/clock.js";

/** A small invented catalogue covering each metric type, for tests that should not depend on the real one. */
export const TEST_DEFINITIONS: readonly MetricDefinition[] = [
  {
    name: "hail_things_total",
    type: "counter",
    unit: "count",
    help: "Things done.",
    labels: ["kind", "outcome"],
  },
  { name: "hail_plain_total", type: "counter", unit: "count", help: "No labels.", labels: [] },
  { name: "hail_depth", type: "gauge", unit: "count", help: "Depth.", labels: ["kind"] },
  {
    name: "hail_wait_seconds",
    type: "histogram",
    unit: "seconds",
    help: "Wait.",
    labels: ["kind"],
    buckets: [1, 5],
  },
  {
    name: "hail_rejected_total",
    type: "counter",
    unit: "count",
    help: "Refusals.",
    labels: ["reason"],
  },
];

/** A registry over {@link TEST_DEFINITIONS} with a manual clock. */
export function testRegistry(options: Partial<RegistryOptions> = {}): {
  registry: MetricRegistry;
  clock: FakeClock;
} {
  const clock = new FakeClock();
  const registry = new MetricRegistry({
    definitions: TEST_DEFINITIONS,
    now: () => clock.now(),
    ...options,
  });
  return { registry, clock };
}
