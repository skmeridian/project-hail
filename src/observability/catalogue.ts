import type { MetricDefinition, Metrics } from "./types.js";

const JOB_SECONDS = [0.1, 0.5, 1, 5, 15, 60, 300, 900, 1800, 3600, 7200] as const;
const AGENT_SECONDS = [5, 15, 30, 60, 120, 300, 600, 1200, 1800, 3600, 7200] as const;
const WAIT_SECONDS = [30, 60, 300, 900, 1800, 3600, 7200, 21600] as const;
const MERGE_SECONDS = [300, 900, 1800, 3600, 10800, 21600, 43200, 86400, 259200, 604800] as const;
const ROUNDS = [1, 2, 3, 4, 5, 6, 8, 10, 15] as const;

/**
 * Every metric Hail emits. The names, types and label names are a stable
 * contract: dashboards and alerts are built on them, so a metric is added
 * here, never renamed casually, and each one is documented in
 * `docs/observability.md` (a test enforces that).
 *
 * No label carries a pull request number, a commit, a thread key or a user.
 * Labels hold configured or enumerated values only (a job kind, a runner id,
 * a forge id, a reason code).
 */
export const METRIC_CATALOGUE = [
  {
    name: "hail_repositories",
    type: "gauge",
    unit: "count",
    help: "Repositories this process serves, by write mode (live or shadow). In shadow mode Hail writes nothing to the code host.",
    labels: ["write_mode"],
  },
  {
    name: "hail_jobs_total",
    type: "counter",
    unit: "count",
    help: "Runs of jobs that ended, by job kind and outcome.",
    labels: ["kind", "outcome"],
  },
  {
    name: "hail_job_duration_seconds",
    type: "histogram",
    unit: "seconds",
    help: "Time one run of a job took, by job kind and outcome.",
    labels: ["kind", "outcome"],
    buckets: JOB_SECONDS,
  },
  {
    name: "hail_queue_depth",
    type: "gauge",
    unit: "count",
    help: "Jobs in the queue, by kind and state (queued or claimed). Read from the database.",
    labels: ["kind", "state"],
  },
  {
    name: "hail_queue_oldest_age_seconds",
    type: "gauge",
    unit: "seconds",
    help: "Age of the oldest runnable queued job of a kind. Read from the database.",
    labels: ["kind"],
  },
  {
    name: "hail_queue_oldest_lease_age_seconds",
    type: "gauge",
    unit: "seconds",
    help: "Time since the least recent heartbeat among claimed jobs. Read from the database.",
    labels: [],
  },
  {
    name: "hail_parked_threads",
    type: "gauge",
    unit: "count",
    help: "Pull request threads waiting for an event, by wait reason. Read from the database.",
    labels: ["reason"],
  },
  {
    name: "hail_pull_requests_off_for_long",
    type: "gauge",
    unit: "count",
    help: "Open pull requests that a person switched off with a comment longer ago than notices.stop_reminder. Read from the database.",
    labels: [],
  },
  {
    name: "hail_webhook_deliveries_total",
    type: "counter",
    unit: "count",
    help: "Webhook deliveries to a configured forge, by forge and result.",
    labels: ["forge", "result"],
  },
  {
    name: "hail_unconfigured_repo_events_total",
    type: "counter",
    unit: "count",
    help: "Jobs ended because their repository is not in the configuration. The log event repo.unconfigured.warn names it.",
    labels: [],
  },
  {
    name: "hail_reconcile_total",
    type: "counter",
    unit: "count",
    help: "Opted-in pull requests found without any work, by result (planned, lost-again after a plan at the same commit, idle when nothing followed a step that ran, or off-resumed for a stop whose work was lost). Each is a lost event or a defect.",
    labels: ["result"],
  },
  {
    name: "hail_agent_runs_total",
    type: "counter",
    unit: "count",
    help: "Agent runs finished, by runner, role and result.",
    labels: ["runner", "role", "result"],
  },
  {
    name: "hail_agent_run_duration_seconds",
    type: "histogram",
    unit: "seconds",
    help: "Wall-clock time of an agent run.",
    labels: ["runner", "role", "result"],
    buckets: AGENT_SECONDS,
  },
  {
    name: "hail_tokens_total",
    type: "counter",
    unit: "tokens",
    help: "Model tokens used, by runner, role, model and direction (input or output).",
    labels: ["runner", "role", "model", "direction"],
  },
  {
    name: "hail_cost_usd_total",
    type: "counter",
    unit: "usd",
    help: "Model cost in US dollars as reported or estimated, by runner, role and model.",
    labels: ["runner", "role", "model"],
  },
  {
    name: "hail_ai_calls_skipped_total",
    type: "counter",
    unit: "count",
    help: "Model calls avoided because a rule decided, by reason.",
    labels: ["reason"],
  },
  {
    name: "hail_budget_utilisation_ratio",
    type: "gauge",
    unit: "ratio",
    help: "Highest spend divided by limit among the budgets of a scope kind and unit (1 means exhausted).",
    labels: ["scope", "unit"],
  },
  {
    name: "hail_budget_exhaustions_total",
    type: "counter",
    unit: "count",
    help: "Budget or provider exhaustion events, by scope kind and the action taken.",
    labels: ["scope", "action"],
  },
  {
    name: "hail_breakers_open",
    type: "gauge",
    unit: "count",
    help: "Open breakers pausing agent work, by scope kind and reason. Read from the database.",
    labels: ["scope", "reason"],
  },
  {
    name: "hail_repositories_held",
    type: "gauge",
    unit: "count",
    help: "Served names that now belong to another repository and wait for `hail repo confirm`.",
    labels: [],
  },
  {
    name: "hail_gate_blocks_total",
    type: "counter",
    unit: "count",
    help: "Merge gate evaluations that blocked, by the first blocking reason.",
    labels: ["reason"],
  },
  {
    name: "hail_merges_total",
    type: "counter",
    unit: "count",
    help: "Merge attempts, by merge mode and result.",
    labels: ["mode", "result"],
  },
  {
    name: "hail_merge_queue_not_left_total",
    type: "counter",
    unit: "count",
    help: "Looks at which Hail's entry was still in the merge queue although it must leave, by reason. Growing means a pull request may merge after a stop or a hold.",
    labels: ["reason"],
  },
  {
    name: "hail_queue_checks_taken_back_total",
    type: "counter",
    unit: "count",
    help: "Times Hail set its own check on a merge queue's commit from success back to pending, by what was in the way.",
    labels: ["reason"],
  },
  {
    name: "hail_time_to_merge_seconds",
    type: "histogram",
    unit: "seconds",
    help: "Time from opt-in to merge of a pull request.",
    labels: [],
    buckets: MERGE_SECONDS,
  },
  {
    name: "hail_rounds_per_pr",
    type: "histogram",
    unit: "count",
    help: "Review and fix rounds a pull request took before it merged or stopped.",
    labels: ["result"],
    buckets: ROUNDS,
  },
  {
    name: "hail_check_waits_total",
    type: "counter",
    unit: "count",
    help: "Waits for required checks that ended, by result.",
    labels: ["result"],
  },
  {
    name: "hail_check_wait_duration_seconds",
    type: "histogram",
    unit: "seconds",
    help: "Time a thread waited for required checks.",
    labels: ["result"],
    buckets: WAIT_SECONDS,
  },
  {
    name: "hail_security_findings_total",
    type: "counter",
    unit: "count",
    help: "Security gate findings, by source (secret, vulnerability or risky-change), rule id and severity. A vulnerability has no rule id: its id comes from an outside report.",
    labels: ["source", "rule", "severity"],
  },
  {
    name: "hail_forge_requests_total",
    type: "counter",
    unit: "count",
    help: "Code-host API requests, by forge and status class (2xx, 3xx, 4xx, 5xx or error).",
    labels: ["forge", "status_class"],
  },
  {
    name: "hail_forge_rate_limit_remaining",
    type: "gauge",
    unit: "count",
    help: "Requests left in the code host's current rate-limit window, by forge and limit bucket.",
    labels: ["forge", "resource"],
  },
  {
    name: "hail_janitor_removals_total",
    type: "counter",
    unit: "count",
    help: "Resources removed by the janitor, by resource kind.",
    labels: ["kind"],
  },
  {
    name: "hail_janitor_bytes_freed_total",
    type: "counter",
    unit: "bytes",
    help: "Bytes freed by the janitor, by resource kind.",
    labels: ["kind"],
  },
  {
    name: "hail_resources",
    type: "gauge",
    unit: "count",
    help: "Resources in the ledger that are not yet released, by kind and state. Read from the database.",
    labels: ["kind", "state"],
  },
  {
    name: "hail_resource_bytes",
    type: "gauge",
    unit: "bytes",
    help: "Disk space used by this host's resources at the last janitor measurement, by resource kind.",
    labels: ["kind"],
  },
  {
    name: "hail_disk_free_bytes",
    type: "gauge",
    unit: "bytes",
    help: "Free bytes on the volume holding this host's work root.",
    labels: [],
  },
  {
    name: "hail_notices_total",
    type: "counter",
    unit: "count",
    help: "Notices posted to pull requests, by notice kind.",
    labels: ["kind"],
  },
  {
    name: "hail_notices_failed_total",
    type: "counter",
    unit: "count",
    help: "Notice jobs that failed, by reason. Not zero means a pull request stopped and nobody was told there.",
    labels: ["reason"],
  },
  {
    name: "hail_metrics_rejected_total",
    type: "counter",
    unit: "count",
    help: "Samples or labels the metrics registry refused, by reason. Not zero means an instrumentation bug.",
    labels: ["reason"],
  },
] as const satisfies readonly MetricDefinition[];

/** The name of a metric in the catalogue. Using a name outside it is a compile error. */
export type MetricName = (typeof METRIC_CATALOGUE)[number]["name"];

/** The recording interface restricted to catalogue names; what instrumented code depends on. */
export type HailMetrics = Metrics<MetricName>;

/** The counter the registry uses to report its own refusals. */
export const REJECTED_METRIC: MetricName = "hail_metrics_rejected_total";

/** Looks a definition up by name. */
export function findMetric(name: string): MetricDefinition | undefined {
  return METRIC_CATALOGUE.find((definition) => definition.name === name);
}
