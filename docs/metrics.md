# Looking at Hail's metrics

How to see what Hail (HAIL: Human AI Loop) is doing in a monitoring system of your choice. Hail speaks open formats and depends on no product. What each metric means is in [observability.md](observability.md#metrics).

Metrics are off until you choose an exporter under [`observability.metrics`](configuration.md#observability). The choice applies to `hail worker`, `hail serve`, `hail tick` and `hail poll --once`.

| You run                                             | Choose       | Why                                                           |
| --------------------------------------------------- | ------------ | ------------------------------------------------------------- |
| Prometheus, and Hail as long-running processes      | `prometheus` | Prometheus reads each process.                                |
| Run-once workers, `hail tick` from a timer          | `otlp`       | The process is gone before a scrape; it sends before it ends. |
| Any other backend that takes OTLP over HTTP as JSON | `otlp`       | Directly, or through an OpenTelemetry Collector.              |
| A StatsD or DogStatsD agent                         | `statsd`     | Sent over UDP every 15 seconds and before the process ends.   |

## Prometheus and Grafana

```yaml
observability:
  metrics:
    exporter: prometheus
    # host: 127.0.0.1   the default: only this machine can read the metrics
    # port: 9464
    # path: /metrics
```

1. Start `hail serve` or `hail worker --mode loop`. The log says `metrics.listening` with the port. `curl http://127.0.0.1:9464/metrics` shows the numbers.
2. Two Hail processes on one host cannot share a port. Give the second its own: `hail worker --mode loop --metrics-port 9465`.
3. Add the job from [`scrape.example.yml`](../deploy/observability/prometheus/scrape.example.yml) and the rules from [`alerts.yml`](../deploy/observability/prometheus/alerts.yml) to Prometheus.
4. In Grafana, import [`hail-overview.json`](../deploy/observability/grafana/hail-overview.json) and choose your Prometheus as the data source.

**The endpoint has no login.** When Prometheus runs on another machine or in another container, set `host` to an address it can reach, and let a firewall or a network policy decide who else can. The endpoint has a listener of its own: `hail serve` never answers it on the port that takes webhooks.

**Run-once workers and `hail tick` open no endpoint**, because they end before a scrape; they log `metrics.endpoint.skipped`. The numbers read from the database (queue, parked pull requests, breakers, resources) are complete anyway as long as one long-running process is scraped. What such a process counts itself is lost. If you need it, use `otlp` for the whole installation; a collector can offer the result to Prometheus.

## Any OTLP receiver

```yaml
secrets:
  telemetry_token: env:HAIL_TELEMETRY_TOKEN
observability:
  metrics:
    exporter: otlp
    endpoint: https://collector.example.net:4318 # /v1/metrics is added when it is missing
    headers: { x-api-key: "${secret:telemetry_token}" }
    interval: 60s
```

- A header whose name says that it carries a credential must be a secret reference; text in its place stops loading. When the whole header is a scheme and a token (`Bearer ...`), store both as the secret's value.
- A long-running process sends at its start, then every `interval`, and once more when it stops. A run-once worker and `hail tick` send once, before they end.
- The receiver must accept OTLP as JSON. [`config.example.yaml`](../deploy/observability/otel-collector/config.example.yaml) is a collector that does.
- Each process is an instance of its own (`service.instance.id`), and a run-once process is a new one each time. Its counters begin at zero, so a query must add up instances, and a counter that a process sends only once shows no increase in Prometheus. Alert on the numbers from the database or on the log where every single event counts.

## When the receiver is down

Nothing Hail does waits for its metrics. Counting is in memory, sending runs beside the jobs, and the end of a process waits at most 5 seconds. A failure is logged when it begins (`otlp.export.failed`, `metrics.credential.failed`, `metrics.listen.failed`, `metrics.snapshot.failed`) and when it is over (the same name with `recovered`), not at every try. OTLP sends totals, so a missed push loses nothing while the process lives. StatsD runs over UDP: nobody learns of a lost packet.

## Shadow mode

`hail_repositories` says how many repositories a process serves in each write mode, and OTLP adds the attribute `hail.write_mode` (`shadow`, `live` or `mixed`) to everything a process sends. `hail serve` reads its file again for a repository it does not know, and the gauge follows; the attribute stays as it was at the start of the process. This build serves repositories in shadow mode only, so every number from it describes shadow mode:

```promql
max by (write_mode) (hail_repositories)
```

In shadow mode, `hail_gate_blocks_total` counts what the gate decided. Merges and notices that were only logged are not counted as merges or notices.

## What is counted today

The dashboard has a panel for every metric in the catalogue. Not every part of Hail records yet, so some panels stay empty: today there are the numbers from the database, `hail_repositories`, `hail_repositories_held`, `hail_pull_requests_off_for_long`, `hail_reconcile_total`, `hail_budget_exhaustions_total`, `hail_jobs_total`, `hail_job_duration_seconds`, `hail_webhook_deliveries_total`, `hail_gate_blocks_total`, `hail_merges_total`, `hail_merge_queue_not_left_total`, `hail_notices_total`, `hail_notices_failed_total`, `hail_unconfigured_repo_events_total` and `hail_metrics_rejected_total`.

No label holds a pull request, a title, a branch, a login or a repository. Look in the log for those.
