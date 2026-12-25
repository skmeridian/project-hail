import { formatPath, type ConfigIssue } from "../errors.js";
import type { HailConfig } from "../types.js";

/** A setting the loader accepts and nothing acts on yet. */
export interface SettingWithoutEffect {
  /** Its path in the loaded configuration; `*` stands for any key. */
  readonly path: string;
  /** Its value when nobody sets it. Absent: it has none. */
  readonly normal?: unknown;
  /**
   * True when the setting promises protection, so the merge gate refuses
   * while it is set (`uncomposedConditions`) instead of merging without it.
   */
  readonly blocks?: true;
}

/**
 * Every setting that is accepted and has no effect in this build.
 *
 * Invariant: whoever builds one takes it off this list and removes the mark
 * from its row in `docs/configuration.md`, in the same change. A test holds
 * the list against the schema, the code and the table.
 */
export const SETTINGS_WITHOUT_EFFECT: readonly SettingWithoutEffect[] = [
  { path: "repos.*.approval.human_approvals", normal: 0, blocks: true },
  { path: "repos.*.gate.on_unreadable", normal: {}, blocks: true },
  { path: "forges.*.auth.installation_id" },
  { path: "forges.*.polling.lookback", normal: "1h" },
  { path: "forges.*.pacing.write_spacing", normal: "1s" },
  { path: "forges.*.pacing.min_remaining", normal: 100 },
  { path: "agents.*.structured_output", normal: false },
  { path: "exhaustion.preserve_work", normal: true },
  { path: "exhaustion.notify.pr_notice", normal: true },
  { path: "exhaustion.notify.webhook" },
  { path: "workspace.max_disk", normal: "20GB" },
  { path: "workspace.min_free_disk", normal: "2GB" },
  { path: "workspace.cache.max_size", normal: "5GB" },
  { path: "cleanup.on_worker_start", normal: true },
  { path: "cleanup.orphan_grace", normal: "1h" },
  { path: "cleanup.transcripts.max_file_size", normal: "20MB" },
  { path: "cleanup.transcripts.max_age", normal: "14d" },
  { path: "cleanup.transcripts.max_total_size", normal: "1GB" },
  { path: "cleanup.delete_merged_branches", normal: false },
  { path: "cleanup.batch_size", normal: 500 },
  { path: "retention.deliveries", normal: "14d" },
  { path: "retention.jobs", normal: "30d" },
  { path: "retention.agent_runs", normal: "30d" },
  { path: "retention.effects", normal: "90d" },
  { path: "retention.audit", normal: "365d" },
  { path: "retention.shadow_commits", normal: "7d" },
  { path: "retention.usage", normal: "400d" },
  { path: "reconcile.enabled", normal: true },
  { path: "reconcile.lookback", normal: "24h" },
  { path: "reconcile.settle", normal: "2m" },
  { path: "notices.max_size", normal: "48KB" },
  { path: "notices.quote_limit", normal: "4KB" },
  { path: "notices.post_attempts", normal: 3 },
  { path: "observability.logs.level", normal: "info" },
  { path: "observability.logs.sinks", normal: [{ type: "stdout" }] },
  { path: "observability.metrics.exporter", normal: "none" },
  { path: "observability.traces.enabled", normal: false },
  { path: "observability.traces.endpoint" },
  { path: "observability.traces.headers", normal: {} },
  { path: "observability.traces.sample_ratio", normal: 1 },
  { path: "supervisor.enabled", normal: false },
  { path: "supervisor.version_file" },
  { path: "supervisor.poll_interval", normal: "5s" },
  { path: "supervisor.health_timeout", normal: "2m" },
  { path: "supervisor.drain_timeout", normal: "2h" },
  { path: "supervisor.self_test", normal: true },
  { path: "repos.*.commands.waive", normal: "bot:waive" },
  { path: "repos.*.markers.read_prefixes", normal: [] },
  { path: "repos.*.roles.*.allow_downgrade" },
  { path: "repos.*.review.incremental", normal: true },
  { path: "repos.*.review.full_every_rounds", normal: 3 },
  {
    path: "repos.*.review.categories",
    normal: ["security", "data-loss", "correctness", "ci-gate"],
  },
  { path: "repos.*.review.skip_paths", normal: [] },
  { path: "repos.*.fix.auto_retry", normal: 1 },
  { path: "repos.*.approval.carry_on_base_merge", normal: true },
  { path: "repos.*.checks.publish.enabled", normal: true },
  { path: "repos.*.checks.publish.review", normal: "hail/review" },
  { path: "repos.*.checks.publish.gate", normal: "hail/gate" },
  { path: "repos.*.merge.allow_emulated_head_guard", normal: false },
  { path: "repos.*.merge.co_author_trailers", normal: true },
  { path: "repos.*.merge.ready_label" },
  { path: "repos.*.merge.close_linked_issues", normal: false },
  { path: "repos.*.merge.notify_on_red_default_branch", normal: false },
  { path: "repos.*.sync.resolve_conflicts", normal: true },
  { path: "repos.*.sync.backoff", normal: "10m" },
];

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null;

/** Every value at `path`, with the place it stands. A place that is not set is left out. Pure. */
export function valuesAt(
  value: unknown,
  path: readonly string[],
  at: readonly string[] = [],
): { readonly at: readonly string[]; readonly value: unknown }[] {
  const [key, ...rest] = path;
  if (key === undefined) return value === undefined ? [] : [{ at, value }];
  if (!isRecord(value)) return [];
  const keys = key === "*" ? Object.keys(value) : Object.hasOwn(value, key) ? [key] : [];
  return keys.flatMap((name) => valuesAt(value[name], rest, [...at, name]));
}

/** The configuration without the repositories that are off. */
const served = (config: HailConfig): HailConfig => ({
  ...config,
  repos: Object.fromEntries(Object.entries(config.repos).filter(([, { mode }]) => mode !== "off")),
});

/** Whether a blocking setting asks for more than Hail does: `wait` is what an unreadable input gets anyway. */
export function unreadableRefusals(rules: Readonly<Record<string, string | undefined>>): string[] {
  return Object.keys(rules).filter((condition) => rules[condition] === "refuse");
}

/**
 * One warning per setting that somebody changed and nothing acts on, naming
 * the first place and how many more there are, and one per secret store,
 * because none is part of this build.
 */
export function noEffectWarnings(config: HailConfig): ConfigIssue[] {
  const seen = served(config);
  const unread = SETTINGS_WITHOUT_EFFECT.flatMap(({ path, normal, blocks }) => {
    const usual = JSON.stringify(normal);
    const [first, ...others] = valuesAt(seen, path.split(".")).filter(
      ({ value }) => JSON.stringify(value) !== usual,
    );
    if (first === undefined) return [];
    const more = others.length === 0 ? "" : ` (and in ${String(others.length)} more places)`;
    return [
      {
        path: formatPath(first.at),
        message: blocks
          ? `is not built yet${more}. Hail cannot hold a merge to it, so where it asks for more than Hail does, every merge is refused`
          : `is set and has no effect yet${more}: nothing in this build acts on it`,
      },
    ];
  });
  const editor = Object.values(seen.repos)
    .filter(({ trust }) => trust.body_trust === "author")
    .map(({ slug }) => ({
      path: formatPath(["repos", slug, "trust", "body_trust"]),
      message:
        "is author, which Hail treats as last-editor: a description that somebody else edited last is not trusted for its author's sake",
    }));
  const stores = Object.keys(config.secrets.providers).map((store) => ({
    path: formatPath(["secrets", "providers", store]),
    message:
      "has no effect yet: no secret store is part of this build, and a secret from one fails when it is first read. Use env, file or exec",
  }));
  return [...unread, ...editor, ...stores];
}
