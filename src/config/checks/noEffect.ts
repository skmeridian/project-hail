import { formatPath, type ConfigIssue } from "../errors.js";
import { DEFAULT_ASK_FIRST_PATHS, DEFAULT_BUILD_PRIORITIES } from "../schema/build.js";
import type { HailConfig, RepoConfig } from "../types.js";
import { hasForeignBots } from "./sharedWords.js";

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
  { path: "repos.*.gate.on_unreadable", normal: {}, blocks: true },
  { path: "forges.*.auth.installation_id" },
  { path: "forges.*.polling.lookback", normal: "1h" },
  { path: "agents.*.structured_output", normal: false },
  { path: "exhaustion.preserve_work", normal: true },
  { path: "exhaustion.notify.pr_notice", normal: true },
  { path: "exhaustion.notify.webhook" },
  { path: "notices.max_size", normal: "48KB" },
  { path: "notices.quote_limit", normal: "4KB" },
  { path: "notices.post_attempts", normal: 3 },
  { path: "observability.logs.level", normal: "info" },
  { path: "observability.logs.sinks", normal: [{ type: "stdout" }] },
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
  { path: "repos.*.roles.plan" },
  { path: "repos.*.roles.build" },
  { path: "repos.*.review.incremental", normal: true },
  { path: "repos.*.review.full_every_rounds", normal: 3 },
  {
    path: "repos.*.review.categories",
    normal: ["security", "data-loss", "correctness", "ci-gate"],
  },
  { path: "repos.*.review.skip_paths", normal: [] },
  { path: "repos.*.fix.auto_retry", normal: 1 },
  { path: "repos.*.approval.carry_on_base_merge", normal: true },
  { path: "repos.*.merge.allow_emulated_head_guard", normal: false },
  { path: "repos.*.merge.co_author_trailers", normal: true },
  { path: "repos.*.merge.ready_label" },
  { path: "repos.*.merge.close_linked_issues", normal: false },
  { path: "repos.*.merge.notify_on_red_default_branch", normal: false },
  { path: "repos.*.build.enabled", normal: false },
  { path: "repos.*.build.label", normal: "bot:build" },
  { path: "repos.*.build.plan_approval", normal: { mode: "never", labels: [] } },
  {
    path: "repos.*.build.ask_first",
    normal: { labels: [], paths: [...DEFAULT_ASK_FIRST_PATHS], words: [] },
  },
  { path: "repos.*.build.oversized", normal: "split" },
  { path: "repos.*.build.split_notice", normal: "comment" },
  { path: "repos.*.build.max_open_prs", normal: 3 },
  { path: "repos.*.build.attempts", normal: 2 },
  { path: "repos.*.build.corrections", normal: 2 },
  { path: "repos.*.build.max_rechecks", normal: 2 },
  { path: "repos.*.build.max_replans", normal: 2 },
  { path: "repos.*.build.unread_wait", normal: "1h" },
  { path: "repos.*.build.place_notice_after", normal: "2h" },
  { path: "repos.*.build.pr_title", normal: "{title} (#{issue})" },
  {
    path: "repos.*.build.never_documentation",
    normal: [
      "**/prompts/**",
      "**/AGENTS.md",
      "**/CLAUDE.md",
      "**/GEMINI.md",
      "**/SKILL.md",
      "**/.cursorrules",
      "**/.github/copilot-instructions.md",
      "**/.claude/**",
      "**/.cursor/rules/**",
    ],
  },
  { path: "repos.*.build.max_share", normal: 0.5 },
  { path: "repos.*.build.max_parts", normal: 5 },
  {
    path: "repos.*.build.order",
    normal: { priorities: [...DEFAULT_BUILD_PRIORITIES], bug: "bug" },
  },
  { path: "repos.*.build.order.priorities", normal: [...DEFAULT_BUILD_PRIORITIES] },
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

/** A setting in one repository, by its name and its place there. */
type Setting = { readonly name: string; readonly at: readonly string[] };

/**
 * Rules whose facts this build does not read on the repository's code host:
 * the commits of a pull request are read on GitHub only. While one is
 * `required` the gate refuses every merge by its name, and an `advisory` one
 * says nothing.
 */
export function unreadRules({ forge }: RepoConfig, { forges }: HailConfig): readonly string[] {
  return forges[forge]?.kind === "github" ? [] : ["commit-signoff"];
}

/** What {@link uncheckedRules} warns about: which settings, and what becomes of them. */
const UNCHECKED: readonly {
  readonly of: (repo: RepoConfig, config: HailConfig) => readonly Setting[];
  readonly says: string;
}[] = [
  {
    of: (repo, config) => rulesIn(repo, config, "required"),
    says: "this version does not check it on this code host, so `hail worker` refuses every merge",
  },
  {
    of: (repo, config) => rulesIn(repo, config, "advisory"),
    says: "it has no effect yet: `hail worker` does not check it on this code host and reports nothing",
  },
  {
    of: ({ security }) =>
      security.risky_changes
        .filter(({ action }) => action === "finding")
        .map(({ id }) => ({ name: id, at: ["security", "risky_changes", id] })),
    says: "it has no effect yet: `hail worker` raises no finding for it",
  },
  {
    of: ({ roles }) =>
      (roles.resolve?.rotate_every_rounds ?? 0) === 0
        ? []
        : [{ name: "rotate_every_rounds", at: ["roles", "resolve", "rotate_every_rounds"] }],
    says: "it has no effect for this role: the first agent that can run takes every conflict",
  },
  {
    of: ({ authz, forge }, { forges }) =>
      forges[forge]?.kind !== "github"
        ? []
        : Object.entries(authz.roles)
            .filter(([, role]) => role.teams.length > 0)
            .map(([name]) => ({ name: `teams of ${name}`, at: ["authz", "roles", name, "teams"] })),
    says: "it has no effect on GitHub: Hail does not read teams there. List the accounts by id",
  },
];

function rulesIn(repo: RepoConfig, config: HailConfig, mode: "required" | "advisory"): Setting[] {
  return Object.entries(repo.rules)
    .filter(([id]) => unreadRules(repo, config).includes(id))
    .filter(([, rule]) => (typeof rule === "string" ? rule : rule?.mode) === mode)
    .map(([name]) => ({ name, at: ["rules", name] }));
}

/**
 * Warnings for conditions that `hail worker` does not evaluate yet, where the
 * value decides what happens: one that must hold refuses every merge
 * (`uncomposedConditions`), and one that only reports stays silent, which
 * nobody would notice. One warning for each outcome: it names the first place
 * and every other setting it holds for, because repositories inherit them.
 * Whoever composes such a condition removes it here.
 */
function uncheckedRules(config: HailConfig): ConfigIssue[] {
  return UNCHECKED.flatMap(({ of, says }) => {
    const found = Object.values(config.repos).flatMap((repo) =>
      of(repo, config).map(({ name, at }) => ({ name, at: ["repos", repo.slug, ...at] })),
    );
    const [first] = found;
    if (first === undefined) return [];
    const others = [...new Set(found.map(({ name }) => name))].filter(
      (name) => name !== first.name,
    );
    const repos = new Set(found.map(({ at }) => at[1])).size;
    const also = others.length === 0 ? "" : `. The same holds for ${others.join(", ")}`;
    const places = repos === 1 ? "" : `. Set in ${String(repos)} repositories`;
    return [{ path: formatPath(first.at), message: `is set, but ${says}${also}${places}` }];
  });
}

/** Whether a blocking setting asks for more than Hail does: `wait` is what an unreadable input gets anyway. */
export function unreadableRefusals(rules: Readonly<Record<string, string | undefined>>): string[] {
  return Object.keys(rules).filter((condition) => rules[condition] === "refuse");
}

/**
 * One warning per setting that somebody changed and nothing acts on, naming
 * the first place and how many more there are, and one per secret store,
 * because none is part of this build. Command words are left out beside
 * another bot: there they should be renamed before they do anything.
 */
export function noEffectWarnings(config: HailConfig): ConfigIssue[] {
  const seen = served(config);
  // The words mostly stand under `defaults`, which the repositories of every code host share.
  const renamed = Object.values(seen.repos).some((repo) => hasForeignBots(seen, repo));
  const unread = SETTINGS_WITHOUT_EFFECT.flatMap(({ path, normal, blocks }) => {
    if (renamed && path.startsWith("repos.*.commands.")) return [];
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
  return [...unread, ...uncheckedRules(seen), ...editor, ...stores];
}
