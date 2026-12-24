# observability

**Responsibility:** how Hail reports what it is doing, without tying an installation to a monitoring product: the metric catalogue, the in-process metrics registry and its label guard, and exporters written by hand against open formats.

**Allowed dependencies:** `src/util` and the types of `src/core` (`Logger`, `Clock`). No third-party libraries and no vendor SDKs. Node built-ins only (`node:http`, `fetch`, `node:dgram`) and only behind an interface.

**Rules:**

- Recording a metric never throws and never does IO. A wrong name, label or value is dropped and counted in `hail_metrics_rejected_total`.
- Metric names, types and label names are a stable contract, declared once in `catalogue.ts` and documented in [`docs/observability.md`](../../docs/observability.md). A test fails when the two disagree.
- No label carries a pull request number, a commit, a thread key or a user. The label guard refuses values of those shapes and caps the number of series per metric.
- Values that must be right across many workers come from the database, not from process memory.
- Exporters are pure encoders plus a thin sender behind an interface, so each format is tested without a network.

| File                | What it provides                                                            |
| ------------------- | --------------------------------------------------------------------------- |
| `types.ts`          | `Metrics`, `MetricsReader`, `MetricDefinition`, snapshot and exporter types |
| `catalogue.ts`      | `METRIC_CATALOGUE`: every `hail_*` metric with type, help, unit and labels  |
| `labelGuard.ts`     | Label value shape check, label fitting, definition validation               |
| `registry.ts`       | `MetricRegistry`: counters, gauges, fixed-bucket histograms, series cap     |
| `prometheus.ts`     | Prometheus text exposition format 0.0.4 renderer                            |
| `metricsHandler.ts` | Framework-free `GET /metrics` handler                                       |

Status: the registry, the catalogue and the Prometheus endpoint exist and are tested. Nothing in Hail records into them yet; the modules that do the work are still being built.
