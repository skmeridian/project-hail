# Observability examples

Example dashboards, alert rules and collector configuration for Project Hail. **They are examples, not requirements.** Hail needs none of these products: it writes JSON logs to standard output and can print its state with `hail status`. The contract these files are built on (metric names, types and labels) is in [`docs/observability.md`](../../docs/observability.md).

| Path                                                                       | What it is                                                            |
| -------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| [`grafana/hail-overview.json`](grafana/hail-overview.json)                 | A Grafana dashboard over a Prometheus-compatible data source          |
| [`prometheus/alerts.yml`](prometheus/alerts.yml)                           | Prometheus alerting rules                                             |
| [`prometheus/scrape.example.yml`](prometheus/scrape.example.yml)           | A scrape job for the `/metrics` endpoint                              |
| [`otel-collector/config.example.yaml`](otel-collector/config.example.yaml) | An OpenTelemetry Collector receiving Hail's OTLP push and printing it |

## Status: read this first

Hail is pre-alpha, and so are these files.

- A unit test checks that every dashboard panel and every alert uses only metrics and labels from the metric catalogue, and that every catalogue metric has a panel.
- **The dashboard has not been imported into a real Grafana.** The rules and the scrape job were loaded by Prometheus 3.17.0 and the collector file by the OpenTelemetry Collector 0.167.0 (2026-12-25), on one host and with little data; no alert has been seen firing. Expect to adjust them.
- Only some metrics are recorded yet ([which ones](../../docs/metrics.md#what-is-counted-today)); the other panels stay empty. The host names in the scrape example are placeholders.
- Alert thresholds are guesses for a small installation.

## Using them

[`docs/metrics.md`](../../docs/metrics.md) says how to switch the metrics on.

**Grafana.** Import `grafana/hail-overview.json` (Dashboards, New, Import) and choose your Prometheus-compatible data source in the `Data source` variable at the top. The dashboard names no data source of its own.

**Prometheus.** Add the job from `prometheus/scrape.example.yml` to your configuration, list `prometheus/alerts.yml` under `rule_files`, and check it first with `promtool check rules alerts.yml`.

**OpenTelemetry Collector.** For run-once workers and serverless functions, which cannot be scraped, point Hail's OTLP exporter at a collector and let the collector forward to your backend. `otel-collector/config.example.yaml` shows the receiving side.

## One rule to keep when you write your own queries

Some gauges are read from the database: queue depth and age, the oldest lease, parked threads, open breakers and ledger resources. Every Hail process reports the same value for them. Aggregate these with `max`, not `sum`, or two workers will look like twice the queue. The catalogue marks them with "Read from the database".

No file here contains a credential.
