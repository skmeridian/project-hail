# Observability

How Project Hail (HAIL: Human AI Loop) reports what it is doing. Hail does not depend on any monitoring product: it writes structured logs to standard output, keeps a small set of metrics in process, and offers exporters for open formats. Grafana and Prometheus appear in this repository only as examples. To look at the numbers, start with [metrics.md](metrics.md); this page is the reference.

**Status: pre-alpha.** The log sinks, the metrics registry, the catalogue below, the tracer and every exporter on this page exist and are unit-tested against in-memory fakes. Two have met the real thing: on 2026-12-25 Prometheus 3.17.0 scraped `hail serve`, and an OpenTelemetry Collector 0.167.0 received the metrics of `hail tick`, each on one Linux host with a nearly empty queue. OTLP logs, OTLP traces and StatsD have never reached a real receiver. `hail worker`, `hail serve` and `hail tick` export metrics as [`observability.metrics`](configuration.md#observability) says. Only some of the metrics below are recorded yet; [metrics.md](metrics.md) says which. Nothing starts a span or writes to the optional log sinks. `hail report`, when a file sink is configured, counts event names from the last lines of the first one. It does not start a sink, it does not replace the metrics, and it sends nothing. For those, treat this page as the contract the modules will be written against.

## Principles

- **No vendor SDKs.** Every exporter is written by hand against a published format, using Node built-ins only.
- **Recording never fails the work.** Recording a metric never throws and never does IO. A wrong name, label or value is dropped and counted.
- **Bounded cardinality.** No label ever carries a pull request number, a commit, a thread key, a branch or a user. Those belong in logs.
- **Many workers, one truth.** A process-local counter is right for rates. Anything that must be right across many workers (queue depth, open breakers) is read from the database.
- **Stable names.** Metric names, types and label names are a contract. A metric may be added; renaming or removing one is a breaking change and is listed in the changelog.

## Logs

Hail logs structured events, one JSON object per line, to standard output. Standard output is the one interface every log collector reads, so nothing else is needed to ship logs anywhere. The logger itself lives in `src/core/log.ts`; this module adds sinks to it.

```json
{
  "ts": "2026-01-01T00:00:00.000Z",
  "level": "info",
  "event": "job.done",
  "kind": "run.merge",
  "duration_ms": 1200
}
```

- `ts`, `level` and `event` always come first. `event` is a dotted lowercase name (`job.done`, `gate.blocked`, `ai.skipped`); the names are a stable contract.
- Common fields, used with the same meaning everywhere: `thread_key`, `job_id`, `kind`, `repo`, `forge`, `runner`, `role`, `head`, `duration_ms`, `outcome`. Identifiers belong here, never in metric labels.
- `level` is `info`, `warn` or `error` and is derived from the last segment of the event name, so it cannot disagree with it.
- Every value is redacted before any sink sees it. Secret-shaped text is replaced by `[REDACTED:<kind>]`, and a string stored under a field whose name says it holds a credential (`token`, `password`, `authorization`, `api_key` and similar) is replaced whatever it looks like.

**A repository that sends events but is not in the configuration** is never acted on, and never silent: each event is logged once as `repo.unconfigured.warn` with `forge` and `repo`. `hail serve` first looks the repository up in the configuration file as it is now (`config.reread` says that the list changed, `config.reread-failed.warn` that the file cannot be used, and then the answer is 503). A repository that is not there either is answered with 200, and nothing is stored; it takes the event in only when the code host's id of the repository is known from before, as after a rename, and leaves the decision to the worker. An event that the worker drops is also counted in `hail_unconfigured_repo_events_total`; `hail serve` counts nothing, so alert on the log event. It means a missing or misspelt entry under `repos`, or a webhook set for more repositories than intended.

**A notice that could not be posted** gets no notice of its own, so the pull request stopped and says nothing. It is logged as `notice.failed` with `thread_key`, `job_id`, `reason` (why the notice job failed), `notice` and `stopped_because` (what it would have said), and counted in `hail_notices_failed_total`. Alert on that counter, and tell the people on that pull request yourself.

`worker.starting` names the revision of the changes made on the website and whether they are used (`website_changes`). When they are refused, the worker logs `config.site-refused.warn` once at its start, with reasons and paths and never a value, and takes no job that starts an agent. A running worker or `hail serve` that ends to start again with other settings logs `config.site-changed` with their revision. While it cannot look for changes it logs `config.site-look.error` once and goes on. When its tables are in another database than before, a process logs `database.restored.warn` once; see [after a restore](deployment.md#backup-and-watch).

`site.change.applied` and `site.change.refused` tell of a change from the website: its id, the reason, the names of the settings and the revision, never a value. `site.order.applied` names the issues and pull requests that a person moved in the line; `site.change.repository-unread` means that such a move waits because the code host did not answer. `site.change.file-unreadable`: the configuration file cannot be used now, so no change was looked at. `site.change.rights-unread`: the code host did not say what the person may do; the change waits.

`site.changes.unread` means the site accepted and stored a report but could not read its waiting signed changes to include in the answer. The sender can retrieve them with a later accepted report.

**An entry that does not leave the merge queue** after a hold or a stop can still merge. Where Hail may post, a notice says so on the pull request. After withdrawn consent and in shadow mode it posts nothing, so the operator has to see it: each look that finds the entry is counted in `hail_merge_queue_not_left_total` with the `reason` (`hold`, `no-consent`, `shadow`, `kill-switch` and others), and logged as `merge.held` or `merge.queue_left.warn` with the pull request. The example alert `HailMergeQueueNotLeft` fires on the third look within 20 minutes. Then take the pull request out of the queue on the code host.
| `hail_queue_checks_taken_back_total` | counter | `reason` | Times Hail set its own check on a merge queue's commit from success back to pending, by what was in the way. |

Two optional sinks from this module plug into the same logger:

- **File with rotation** (`rotatingFileSink`). Appends the same JSON lines to a file and rotates by size, keeping a fixed number of old files, so the log cannot grow without bound. If a rotation fails (for example the file is held open by another program on Windows), lines keep going to the active file and rotation is tried again on the next write.
- **OTLP logs over HTTP** (`createOtlpLogSink`). Buffers lines and posts them to `/v1/logs` on flush. It is a second copy: standard output stays the primary log.

A sink that fails is skipped; logging never fails the work being logged.

### Whether events arrive

`events.arrival` is logged every 15 minutes for each code host that sends events and says what became of them, today GitHub with an App. `state` is `failing` when at least two events failed and none arrived after them, `lost` when Hail said that it took an event and has no record of it, `quiet` when there was none in the last two hours, and `unread` when GitHub could not be asked. `failed` and `lost` are counts. `hail doctor`, also with `--quick`, reports `failing` and `lost` as a problem, so the watcher tells you. Hail still finds what it missed by looking at the pull requests itself, only later. An address where another program answers 200 to everything cannot be told apart from events that Hail leaves aside.

## Metrics

All metrics start with `hail_`. Counters end in `_total`. Durations are in seconds and sizes in bytes. Histograms have fixed buckets, declared with the metric in [`src/observability/catalogue.ts`](../src/observability/catalogue.ts), which is the source of this table.

| Metric                                | Type      | Labels                                 | Meaning                                                                                                                                                                                                                                      |
| ------------------------------------- | --------- | -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `hail_repositories`                   | gauge     | `write_mode`                           | Repositories this process serves, by write mode (live or shadow). In shadow mode Hail writes nothing to the code host.                                                                                                                       |
| `hail_jobs_total`                     | counter   | `kind`, `outcome`                      | Runs of jobs that ended, by job kind and outcome.                                                                                                                                                                                            |
| `hail_job_duration_seconds`           | histogram | `kind`, `outcome`                      | Time one run of a job took, by job kind and outcome.                                                                                                                                                                                         |
| `hail_queue_depth`                    | gauge     | `kind`, `state`                        | Jobs in the queue, by kind and state (queued or claimed). Read from the database.                                                                                                                                                            |
| `hail_queue_oldest_age_seconds`       | gauge     | `kind`                                 | Age of the oldest runnable queued job of a kind. Read from the database.                                                                                                                                                                     |
| `hail_queue_oldest_lease_age_seconds` | gauge     | none                                   | Time since the least recent heartbeat among claimed jobs. Read from the database.                                                                                                                                                            |
| `hail_parked_threads`                 | gauge     | `reason`                               | Pull request threads waiting for an event, by wait reason. Read from the database.                                                                                                                                                           |
| `hail_pull_requests_off_for_long`     | gauge     | none                                   | Open pull requests that a person switched off with a comment longer ago than notices.stop_reminder. Read from the database.                                                                                                                  |
| `hail_webhook_deliveries_total`       | counter   | `forge`, `result`                      | Webhook deliveries to a configured forge, by forge and result.                                                                                                                                                                               |
| `hail_unconfigured_repo_events_total` | counter   | none                                   | Jobs ended because their repository is not in the configuration. The log event repo.unconfigured.warn names it.                                                                                                                              |
| `hail_reconcile_total`                | counter   | `result`                               | Opted-in pull requests found without any work, by result (planned, lost-again after a plan at the same commit, idle when nothing followed a step that ran, or off-resumed for a stop whose work was lost). Each is a lost event or a defect. |
| `hail_agent_runs_total`               | counter   | `runner`, `role`, `result`             | Agent runs finished, by runner, role and result.                                                                                                                                                                                             |
| `hail_agent_run_duration_seconds`     | histogram | `runner`, `role`, `result`             | Wall-clock time of an agent run.                                                                                                                                                                                                             |
| `hail_tokens_total`                   | counter   | `runner`, `role`, `model`, `direction` | Model tokens used, by runner, role, model and direction (input or output).                                                                                                                                                                   |
| `hail_cost_usd_total`                 | counter   | `runner`, `role`, `model`              | Model cost in US dollars as reported or estimated, by runner, role and model.                                                                                                                                                                |
| `hail_ai_calls_skipped_total`         | counter   | `reason`                               | Model calls avoided because a rule decided, by reason.                                                                                                                                                                                       |
| `hail_budget_utilisation_ratio`       | gauge     | `scope`, `unit`                        | Highest spend divided by limit among the budgets of a scope kind and unit (1 means exhausted).                                                                                                                                               |
| `hail_budget_exhaustions_total`       | counter   | `scope`, `action`                      | Budget or provider exhaustion events, by scope kind and the action taken.                                                                                                                                                                    |
| `hail_breakers_open`                  | gauge     | `scope`, `reason`                      | Open breakers pausing agent work, by scope kind and reason. Read from the database.                                                                                                                                                          |
| `hail_repositories_held`              | gauge     | none                                   | Served names that now belong to another repository and wait for `hail repo confirm`.                                                                                                                                                         |
| `hail_gate_blocks_total`              | counter   | `reason`                               | Merge gate evaluations that blocked, by the first blocking reason.                                                                                                                                                                           |
| `hail_merges_total`                   | counter   | `mode`, `result`                       | Merge attempts, by merge mode and result.                                                                                                                                                                                                    |
| `hail_merge_queue_not_left_total`     | counter   | `reason`                               | Looks at which Hail's entry was still in the merge queue although it must leave, by reason. Growing means a pull request may merge after a stop or a hold.                                                                                   |
| `hail_time_to_merge_seconds`          | histogram | none                                   | Time from opt-in to merge of a pull request.                                                                                                                                                                                                 |
| `hail_rounds_per_pr`                  | histogram | `result`                               | Review and fix rounds a pull request took before it merged or stopped.                                                                                                                                                                       |
| `hail_check_waits_total`              | counter   | `result`                               | Waits for required checks that ended, by result.                                                                                                                                                                                             |
| `hail_check_wait_duration_seconds`    | histogram | `result`                               | Time a thread waited for required checks.                                                                                                                                                                                                    |
| `hail_security_findings_total`        | counter   | `source`, `rule`, `severity`           | Security gate findings, by source (secret, vulnerability or risky-change), rule id and severity. A vulnerability has no rule id: its id comes from an outside report.                                                                        |
| `hail_forge_requests_total`           | counter   | `forge`, `status_class`                | Code-host API requests, by forge and status class (2xx, 3xx, 4xx, 5xx or error).                                                                                                                                                             |
| `hail_forge_rate_limit_remaining`     | gauge     | `forge`, `resource`                    | Requests left in the code host's current rate-limit window, by forge and limit bucket.                                                                                                                                                       |
| `hail_janitor_removals_total`         | counter   | `kind`                                 | Resources removed by the janitor, by resource kind.                                                                                                                                                                                          |
| `hail_janitor_bytes_freed_total`      | counter   | `kind`                                 | Bytes freed by the janitor, by resource kind.                                                                                                                                                                                                |
| `hail_resources`                      | gauge     | `kind`, `state`                        | Resources in the ledger that are not yet released, by kind and state. Read from the database.                                                                                                                                                |
| `hail_resource_bytes`                 | gauge     | `kind`                                 | Disk space used by this host's resources at the last janitor measurement, by resource kind.                                                                                                                                                  |
| `hail_disk_free_bytes`                | gauge     | none                                   | Free bytes on the volume holding this host's work root.                                                                                                                                                                                      |
| `hail_notices_total`                  | counter   | `kind`                                 | Notices posted to pull requests, by notice kind.                                                                                                                                                                                             |
| `hail_notices_failed_total`           | counter   | `reason`                               | Notice jobs that failed, by reason. Not zero means a pull request stopped and nobody was told there.                                                                                                                                         |
| `hail_metrics_rejected_total`         | counter   | `reason`                               | Samples or labels the metrics registry refused, by reason. Not zero means an instrumentation bug.                                                                                                                                            |

### Label values

Label values are configured or enumerated names: a job kind, a runner id, a forge id, a model id, a reason code. A label that does not apply is the empty string.

**`outcome` of a job run:** `done`, `ignored` (nothing had to be done), `superseded`, `failed` (with a notice on the pull request), `retry` (after an error), `requeued` (not now; later without a used-up attempt), `lease-lost` and `write-error` (this worker recorded nothing; another run follows). One job can have several runs. A job that is given up before another run starts counts as `failed` and has no duration.

**`result` of a webhook delivery:** `accepted`, `duplicate`, `ignored` (an event Hail does not act on, or a repository that is not configured), `unverified` (the signature is wrong: check that the secret is the same on both sides), `malformed`, `refused` (wrong method, or the body is too large) and `unavailable` (the database could not be reached). A request that names no configured forge is only logged, because the sender chose the name.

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

The endpoint has no authentication of its own, and its output contains metric names, label values and numbers only. `hail serve` and a loop worker serve it on `observability.metrics.host` (default `127.0.0.1`) and `port`, on a listener of its own ([`metricsServer.ts`](../src/observability/metricsServer.ts)), never on the port that takes webhooks. Open it further only behind your platform's access control. A scrape reads the database at most every 5 seconds and waits at most 3 seconds for it; otherwise it shows the last values.

A scrape endpoint needs a process that stays up, so it suits the long-running roles (ingest server, loop worker). Run-once workers, `hail tick` and serverless functions use a push exporter.

### OTLP over HTTP (JSON)

The push exporter for any OpenTelemetry-compatible receiver. On each flush it posts the whole cumulative state to `/v1/metrics` as JSON. A long-running process pushes at its start, at every `interval` and before it exits; a run-once process pushes once before it exits, within 5 seconds. No job waits for a push.

- Counters are sent as monotonic cumulative sums, gauges as gauges, histograms as explicit-bucket histograms. Metric names are the catalogue names unchanged.
- Values are cumulative per process. Give every reporting process its own `service.instance.id` resource attribute, or a backend will see one series reset again and again.
- The exporter follows the client rules of the [OTLP specification](https://opentelemetry.io/docs/specs/otlp/) (version 1.12.0, checked on 2026-12-24): `POST` with `Content-Type: application/json`; a 200 is success, and a partial success is reported, not retried; 408, 429, 502, 503 and 504 are retried, honouring `Retry-After` up to a cap; anything else is final. The default is two tries per flush.
- Request headers (for example an authorization header) come from configuration and are never logged, and neither is the URL. A redirect is not followed, because it would carry the headers to another host.
- A failed push is logged as `otlp.export.failed` at the first failure and `otlp.export.recovered` when a push succeeds again, not at every try.
- Resource attributes: `service.name` (`hail`), `service.instance.id`, `hail.command` (`worker`, `serve`, `tick` or `poll`), `hail.write_mode` and, when it is configured, `hail.instance_id`.
- Not implemented: gzip request bodies, the binary protobuf encoding, delta temporality and exponential histograms.

### StatsD and DogStatsD

A push-per-event exporter over UDP. Each accepted sample becomes a line; lines are packed into datagrams of at most 1432 bytes by default and sent when a datagram is full, every 15 seconds and before the process ends. `prefix` replaces the leading `hail` of each name.

| Metric type | DogStatsD                           | Plain StatsD                          |
| ----------- | ----------------------------------- | ------------------------------------- |
| counter     | `name:<increment>\|c\|#label:value` | `name.<value>.<value>:<increment>\|c` |
| gauge       | `name:<value>\|g\|#label:value`     | `name.<value>:<value>\|g`             |
| histogram   | `name:<value>\|h\|#label:value`     | `name.<value>:<milliseconds>\|ms`     |

Plain StatsD has no tags, so each declared label becomes one name segment (an empty value is written `none`, and characters outside letters, digits, `_` and `-` become `_`). It also has no histogram type, so a histogram is sent as a timer; a metric measured in seconds is converted to milliseconds. UDP is best effort: a lost datagram is lost.

### None

`noopMetrics` records nothing and `noopExporter` sends nothing, for installations that want logs only.

## State from the database, and `hail status`

Some numbers must be right however many workers run, and must be available to people with no metrics stack at all: how deep the queue is and how old its oldest due job is, the oldest lease heartbeat, how many threads are parked and why, which breakers are open, and how many ledger resources are not yet released. These are read from Postgres with five small read-only queries ([`src/observability/snapshotQueries.ts`](../src/observability/snapshotQueries.ts)), plus free disk space measured on the host.

The same snapshot feeds two things:

- the gauges marked "Read from the database" in the table above, refreshed before a scrape or a push;
- a plain-text report (`formatStatus`). No command prints it: `hail status` has an output of its own:

```text
Hail status at 2026-01-01T00:00:00.000Z

Queue
  kind       queued  claimed  oldest due
  run.fixer       3        1       2m 5s
  run.merge       0        2           -

Oldest lease heartbeat: 42s ago

Parked threads
  reason          threads
  checks-pending        4

Open breakers
  scope   reason           open
  runner  usage-exhausted     1

Resources not yet released
  kind       state   count
  workspace  active      2

Disk free: 1.5 GiB
```

A section that cannot be read is shown as unavailable, never as empty, and its gauges keep their last values.

Because every process reports the same value for these gauges, aggregate them with `max`, not `sum`.

The queries read the tables `job`, `wait`, `breaker` and `resource`, and an integration test runs them against the migrated schema.

## Traces

Tracing is optional and off by default. When it is on, each job is one trace: the job is the root span, and forge calls, agent runs and git operations are child spans.

- Context is propagated in the W3C `traceparent` format ([Trace Context, W3C Recommendation of 23 November 2021](https://www.w3.org/TR/trace-context/), checked on 2026-12-24). An invalid header is ignored and a new trace starts, as the specification requires.
- Finished spans of sampled traces are buffered and posted to `/v1/traces` as OTLP JSON on flush. A span with a parent follows the parent's sampling decision.
- Span attributes and error messages pass through the same sanitiser as log fields.
- `tracestate` is not propagated, and there is no ratio sampler yet: new traces are either all recorded or none.

## The log of an agent run

A worker writes a log for every agent run, line by line while the agent works. Read it to see whether a run is hung or busy, and why it ended.

```console
$ hail runs
3f2a9c1e  octo-org/widgets#12  fix     alpha  2031-03-04 09:10 UTC  running Bash for 8 min; no sign for 8 min, is ended after 20 min
b81d04f7  octo-org/widgets#9   review  beta   2031-03-04 08:55 UTC  ended after 6 min: exited
$ hail log 12 --follow
```

`hail runs [<pr>]` lists the runs that are still going first, then the latest, on every host: it reads the database only. Two times tell hung from busy:

- **"running `Bash` for 8 min"**: the agent waits for a tool. A long test or install looks like this, and most agents print nothing meanwhile. `hail log` shows the command. A tool Hail does not know is called `other` here; the log has its name.
- **"no sign for 9 min"** without a tool: the agent itself is silent. That is the suspicious one.

`hail log <run or pull request> [--follow]` prints the last lines of the log (`--lines`), on the host that ran the agent; on another host it says where the log is. Control characters are shown as `?`, so nothing an agent printed can steer your terminal.

The path is in the database (`agent_run.transcript_path`):

`<workspace.host_root>/transcripts/<pull request>/<start time>-<role>-<id>.log`

**What it holds.** Every line starts with the time.

| Line                  | Meaning                                                                                                                                                                                                        |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `# hail transcript`   | The run, job, pull request, runner, role, model, effort, head commit, workspace, a hash of the prompt, and the free disk and memory at the start. Never the prompt itself                                      |
| `say`, `think`        | What the agent said, shortened                                                                                                                                                                                 |
| `tool`, `tool-result` | A tool call when it starts, and when it ends with how long it took, the size of its output and, where the agent reports it, the exit code. The output is shortened                                             |
| `usage`               | Tokens, as the agent reports them                                                                                                                                                                              |
| `stdout`, `stderr`    | Output Hail does not understand                                                                                                                                                                                |
| `answer`              | The final answer                                                                                                                                                                                               |
| `process`             | Only when Hail ended the run for its silence: each process of the agent with its name and the processor time it had used, children indented. Never a command line. On Windows it can be 30 seconds old         |
| `still-open`          | The tool call the agent was still waiting for when the run ended                                                                                                                                               |
| `# end`               | How the run ended: `ended=` with `exited`, `time-limit`, `silent`, `silent-after-answer`, `loop`, `stopped` or `not-started`, the exit code, the duration, the tokens, and the free disk and memory at the end |

A log without an `# end` line belongs to a run that is still going, or whose worker was killed. What was written until then stays.

**It can hold content of the repository**: files the agent read, commands, findings. Secrets are redacted before a line is written, but redaction knows shapes and registered values, not every secret. Treat the directory like the source code itself.

**Who can read it.** The files are created with access for the operating-system account of the worker only (on Windows the permissions of the directory apply), outside every directory an agent is given. An agent that runs without a sandbox under the same account can reach them; see [threat-model.md](threat-model.md). Nothing of a log is ever posted to the pull request.

**How long it stays.** Three days, and all logs together at most 1 GB, oldest first: [`cleanup.transcripts`](configuration.md#cleanup). The log of a run that is still going is never removed. On each worker, the newest log of a pull request stays as long as the pull request is open, however old it is, but not beyond the total size, and not longer than the run is on record ([`retention.agent_runs`](configuration.md), 30 days). A log lives on the disk of the worker that ran the agent: when a container's disk goes, its logs go too.

A log that cannot be written never stops a run. The worker then logs `agent.transcript-failed` once. The lines are lost; when writing works again, for example after a full disk, the log goes on and says how many are missing.

## Dashboards, alerts and other backends

[`deploy/observability/`](../deploy/observability/README.md) holds an example Grafana dashboard, example Prometheus alert rules, a scrape job and an OpenTelemetry Collector configuration. They are examples: a test keeps them consistent with the metric catalogue. Prometheus 3.17.0 accepts the rules and the scrape job, and the OpenTelemetry Collector 0.167.0 accepts its configuration; no alert has been seen firing, and the dashboard has not been imported into a real Grafana.

Hail speaks three open formats, and that is the whole integration surface. Which one to use:

| You run                                                                     | Use                                                                                     | Notes                                                                                                                     |
| --------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| Prometheus, or anything that scrapes the Prometheus text format             | the `/metrics` endpoint                                                                 | Long-running roles only.                                                                                                  |
| Any backend with an OTLP/HTTP endpoint, or an OpenTelemetry Collector       | the OTLP exporter (metrics, and optionally logs and traces)                             | The only choice for run-once workers and serverless functions besides StatsD. The endpoint must accept the JSON encoding. |
| A StatsD or DogStatsD agent (for example a Datadog agent)                   | the StatsD exporter                                                                     | Metrics only. Use the `dogstatsd` dialect when the agent supports tags.                                                   |
| A cloud monitoring service (for example Amazon CloudWatch or Azure Monitor) | the OTLP exporter into an OpenTelemetry Collector that has an exporter for that service | Hail does not talk to these services directly and contains none of their SDKs. Credentials stay in the collector.         |
| Nothing                                                                     | standard output and `hail status`                                                       | Logs carry every event; the status report carries the state.                                                              |

For logs, the simplest path on every platform is to let the platform collect standard output, which container runtimes, systemd and serverless platforms all do.

Apart from the two runs named at the top, none of these combinations has been verified end to end yet. If you try one, the result is worth a discussion post.
