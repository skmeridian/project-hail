# observability

**Responsibility:** how Hail reports what it is doing, without tying an installation to a monitoring product: the metric catalogue, the in-process metrics registry and its label guard, and exporters written by hand against open formats.

**Allowed dependencies:** `src/util`, the types of `src/core` (`Logger`, `Clock`, `LogSink`) and the core log sanitiser (`src/core/log.ts`), so logs and traces share one set of redaction rules. No third-party libraries and no vendor SDKs. Node built-ins only (`node:http`, `fetch`, `node:dgram`) and only behind an interface.

**Rules:**

- Recording a metric never throws and never does IO. A wrong name, label or value is dropped and counted in `hail_metrics_rejected_total`.
- Metric names, types and label names are a stable contract, declared once in `catalogue.ts` and documented in [`docs/observability.md`](../../docs/observability.md). A test fails when the two disagree.
- No label carries a pull request number, a commit, a thread key or a user. The label guard refuses values of those shapes and caps the number of series per metric.
- Values that must be right across many workers come from the database, not from process memory.
- Exporters are pure encoders plus a thin sender behind an interface, so each format is tested without a network.

| File                 | What it provides                                                              |
| -------------------- | ----------------------------------------------------------------------------- |
| `types.ts`           | `Metrics`, `MetricsReader`, `MetricDefinition`, snapshot and exporter types   |
| `catalogue.ts`       | `METRIC_CATALOGUE`: every `hail_*` metric with type, help, unit and labels    |
| `labelGuard.ts`      | Label value shape check, label fitting, definition validation                 |
| `registry.ts`        | `MetricRegistry`: counters, gauges, fixed-bucket histograms, series cap       |
| `prometheus.ts`      | Prometheus text exposition format 0.0.4 renderer                              |
| `metricsHandler.ts`  | Framework-free `GET /metrics` handler                                         |
| `metricsServer.ts`   | `node:http` listener of its own for that handler                              |
| `outage.ts`          | Logs the beginning and the end of an outage, not every failed try             |
| `statsd.ts`          | StatsD and DogStatsD line format, datagram packing                            |
| `otlp.ts`            | OTLP/HTTP JSON: value encoding, the send-and-retry rules, a bounded buffer    |
| `otlpMetrics.ts`     | OTLP metrics encoder and push exporter                                        |
| `otlpLogs.ts`        | OTLP logs encoder and a sink for the core logger                              |
| `otlpTraces.ts`      | OTLP traces encoder and span sink                                             |
| `logFile.ts`         | A sink for the core logger: file with rotation by size                        |
| `tracing.ts`         | Minimal tracer, W3C `traceparent` parse and format, `noopTracer`              |
| `snapshotQueries.ts` | Read-only SQL and row mappers for queue, lease, waits, breakers and resources |
| `snapshot.ts`        | `readSnapshot`, and turning a snapshot into the database-derived gauges       |
| `formatStatus.ts`    | The plain-text report for `hail status`                                       |
| `noop.ts`            | The `none` backend and `combineExporters`                                     |
| `node.ts`            | IO adapters: file system, UDP socket and random source                        |

Status: everything in the table exists and is tested against in-memory fakes (the UDP adapter against the loopback interface). No exporter has been run against a real collector or agent yet. Nothing in Hail records into the registry or starts a span yet; the modules that do the work are still being built, and the configuration keys that select an exporter do not exist yet. The snapshot queries are tested against the migrated schema. Example dashboards and alert rules are in [`deploy/observability`](../../deploy/observability/README.md).
