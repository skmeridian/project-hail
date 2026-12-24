# Observability

How Project Hail (HAIL: Human AI Loop) reports what it is doing. Hail does not depend on any monitoring product: it writes structured logs to standard output, keeps a small set of metrics in process, and offers exporters for open formats. Grafana and Prometheus appear in this repository only as examples.

**Status: pre-alpha.** The metrics registry, the catalogue below and the Prometheus endpoint exist and are tested. Nothing in Hail records into them yet, because the modules that do the work are still being built, and no command serves the endpoint yet. Treat this page as the contract those modules will be written against.

## Principles

- **No vendor SDKs.** Every exporter is written by hand against a published format, using Node built-ins only.
- **Recording never fails the work.** Recording a metric never throws and never does IO. A wrong name, label or value is dropped and counted.
- **Bounded cardinality.** No label ever carries a pull request number, a commit, a thread key, a branch or a user. Those belong in logs.
- **Many workers, one truth.** A process-local counter is right for rates. Anything that must be right across many workers (queue depth, open breakers) is read from the database.
- **Stable names.** Metric names, types and label names are a contract. A metric may be added; renaming or removing one is a breaking change and is listed in the changelog.

## Metrics

All metrics start with `hail_`. Counters end in `_total`. Durations are in seconds and sizes in bytes. Histograms have fixed buckets, declared with the metric in [`src/observability/catalogue.ts`](../src/observability/catalogue.ts), which is the source of this table.

| Metric                                | Type      | Labels                                 | Meaning                                                                                           |
| ------------------------------------- | --------- | -------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `hail_jobs_total`                     | counter   | `kind`, `outcome`                      | Jobs finished, by job kind and typed outcome.                                                     |
| `hail_job_duration_seconds`           | histogram | `kind`, `outcome`                      | Time from claim to finish of a job.                                                               |
| `hail_queue_depth`                    | gauge     | `kind`, `state`                        | Jobs in the queue, by kind and state (queued or claimed). Read from the database.                 |
| `hail_queue_oldest_age_seconds`       | gauge     | `kind`                                 | Age of the oldest runnable queued job of a kind. Read from the database.                          |
| `hail_queue_oldest_lease_age_seconds` | gauge     | none                                   | Time since the least recent heartbeat among claimed jobs. Read from the database.                 |
| `hail_parked_threads`                 | gauge     | `reason`                               | Pull request threads waiting for an event, by wait reason. Read from the database.                |
| `hail_webhook_deliveries_total`       | counter   | `forge`, `result`                      | Webhook deliveries handled by ingest, by forge and result.                                        |
| `hail_agent_runs_total`               | counter   | `runner`, `role`, `result`             | Agent runs finished, by runner, role and result.                                                  |
| `hail_agent_run_duration_seconds`     | histogram | `runner`, `role`, `result`             | Wall-clock time of an agent run.                                                                  |
| `hail_tokens_total`                   | counter   | `runner`, `role`, `model`, `direction` | Model tokens used, by runner, role, model and direction (input or output).                        |
| `hail_cost_usd_total`                 | counter   | `runner`, `role`, `model`              | Model cost in US dollars as reported or estimated, by runner, role and model.                     |
| `hail_ai_calls_skipped_total`         | counter   | `reason`                               | Model calls avoided because a rule decided, by reason.                                            |
| `hail_budget_utilisation_ratio`       | gauge     | `scope`, `unit`                        | Highest spend divided by limit among the budgets of a scope kind and unit (1 means exhausted).    |
| `hail_budget_exhaustions_total`       | counter   | `scope`, `action`                      | Budget or provider exhaustion events, by scope kind and the action taken.                         |
| `hail_breakers_open`                  | gauge     | `scope`, `reason`                      | Open breakers pausing agent work, by scope kind and reason. Read from the database.               |
| `hail_gate_blocks_total`              | counter   | `reason`                               | Merge gate evaluations that blocked, by the first blocking reason.                                |
| `hail_merges_total`                   | counter   | `mode`, `result`                       | Merge attempts, by merge mode and result.                                                         |
| `hail_time_to_merge_seconds`          | histogram | none                                   | Time from opt-in to merge of a pull request.                                                      |
| `hail_rounds_per_pr`                  | histogram | `result`                               | Review and fix rounds a pull request took before it merged or stopped.                            |
| `hail_check_waits_total`              | counter   | `result`                               | Waits for required checks that ended, by result.                                                  |
| `hail_check_wait_duration_seconds`    | histogram | `result`                               | Time a thread waited for required checks.                                                         |
| `hail_security_findings_total`        | counter   | `source`, `rule`, `severity`           | Security gate findings, by source (secret, vulnerability or risky-change), rule id and severity.  |
| `hail_forge_requests_total`           | counter   | `forge`, `status_class`                | Code-host API requests, by forge and status class (2xx, 3xx, 4xx, 5xx or error).                  |
| `hail_forge_rate_limit_remaining`     | gauge     | `forge`, `resource`                    | Requests left in the code host's current rate-limit window, by forge and limit bucket.            |
| `hail_janitor_removals_total`         | counter   | `kind`                                 | Resources removed by the janitor, by resource kind.                                               |
| `hail_janitor_bytes_freed_total`      | counter   | `kind`                                 | Bytes freed by the janitor, by resource kind.                                                     |
| `hail_resources`                      | gauge     | `kind`, `state`                        | Resources in the ledger that are not yet released, by kind and state. Read from the database.     |
| `hail_resource_bytes`                 | gauge     | `kind`                                 | Disk space used by this host's resources at the last janitor measurement, by resource kind.       |
| `hail_disk_free_bytes`                | gauge     | none                                   | Free bytes on the volume holding this host's work root.                                           |
| `hail_notices_total`                  | counter   | `kind`                                 | Notices posted to pull requests, by notice kind.                                                  |
| `hail_metrics_rejected_total`         | counter   | `reason`                               | Samples or labels the metrics registry refused, by reason. Not zero means an instrumentation bug. |

### Label values

Label values are configured or enumerated names: a job kind, a runner id, a forge id, a model id, a reason code. A label that does not apply is the empty string.

The registry enforces this at run time:

- a label that the metric does not declare is removed;
- a value that is only digits, looks like a commit hash, contains `#` or whitespace, or is longer than 64 characters is replaced by `other`;
- each metric holds at most 200 series by default; further label combinations are folded into one series whose labels are all `other`;
- a sample for an undeclared metric, of the wrong type, or with a value that is not a finite number (or is negative, for a counter) is dropped.

In every case the sample is counted in `hail_metrics_rejected_total` with the reason (`unknown-metric`, `wrong-type`, `unknown-label`, `label-value`, `series-limit`, `bad-value`). That counter should stay at zero; anything else is an instrumentation bug worth reporting.

The repository slug is deliberately not a label. Break results down by repository from the logs.

## Exporters

### Prometheus scrape endpoint

`createMetricsHandler` in [`src/observability/metricsHandler.ts`](../src/observability/metricsHandler.ts) is a plain function from a request (`method`, `path`) to a response (`status`, `headers`, `body`). Any HTTP host can serve it. It answers `GET` and `HEAD` on `/metrics` (the path is configurable) in the Prometheus text exposition format, version 0.0.4, with content type `text/plain; version=0.0.4; charset=utf-8`.

The output follows the [exposition format specification](https://prometheus.io/docs/instrumenting/exposition_formats/) (checked on 2026-12-24): one `HELP` and one `TYPE` line per metric before its samples, escaped help text and label values, cumulative histogram buckets ending in `le="+Inf"`, and no timestamps.

The endpoint has no authentication of its own, and its output contains metric names, label values and numbers only. Expose it on an internal interface or behind your platform's access control.

A scrape endpoint needs a process that stays up, so it suits the long-running roles (ingest server, loop worker). Run-once workers and serverless functions need a push exporter, which is planned next.
