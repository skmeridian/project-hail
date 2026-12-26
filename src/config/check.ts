import { auditSecrets, collectConfigStrings, collectSecretReferences } from "../secrets/index.js";
import { canMention } from "../util/mentions.js";
import { looksLikeSecret } from "../util/redact.js";
import { botsAsPeopleWarnings } from "./checks/botsAsPeople.js";
import { ciRerunNotes } from "./checks/ciReruns.js";
import { claimTestNotes } from "./checks/claimTests.js";
import { fixCheckNotes, uncheckedFixWarnings } from "./checks/fixChecks.js";
import { geminiSettingsNotes } from "./checks/geminiSettings.js";
import { unreadHostRuleNotes } from "./checks/hostRules.js";
import { repoOffNotes } from "./checks/repoOff.js";
import { mergeMessageWarnings } from "./checks/mergeMessage.js";
import { noEffectWarnings } from "./checks/noEffect.js";
import { noPassWarnings } from "./checks/noPass.js";
import { readTokenNotes } from "./checks/readToken.js";
import { noRequiredCheckFindings } from "./checks/noRequiredCheck.js";
import { secretDeclarations } from "./checks/secrets.js";
import { shortTurnWarnings } from "./checks/shortTurn.js";
import { sharedWordNotes } from "./checks/sharedWords.js";
import { unboundCheckWarnings } from "./checks/unboundChecks.js";
import { workerStartProblems } from "./checks/workerStart.js";
import { ConfigError, formatPath, issueLines } from "./errors.js";
import type { ConfigIssue } from "./errors.js";
import { isPlainObject } from "./merge.js";
import { parseConfig, readYaml } from "./parse.js";
import { anyReviewRequired, reviewStagesOf, externalFixerRule } from "./reviewStages.js";
import { formatStages, personMerges, stagesOf } from "./stages.js";
import type { StageSummary } from "./stages.js";
import type { HailConfig } from "./types.js";

/** The warnings that the start of a worker prints as well: with each of them, Hail refuses what the operator expects. */
export function startWarnings(config: HailConfig): ConfigIssue[] {
  return [...unboundCheckWarnings(config), ...botsAsPeopleWarnings(config)];
}

/** One effective setting: its path and its value as text. */
export interface EffectiveSetting {
  /** Dotted path inside the repository's view or the installation, such as `merge.mode`. */
  readonly path: string;
  /** The value as it would be written in the file; {@link HIDDEN} for a secret-like setting. */
  readonly value: string;
}

/** What `hail config check` reports. Safe to print: it never contains a secret-like value. */
export interface ConfigCheck {
  /** True when the configuration loads. */
  readonly ok: boolean;
  /** Why the configuration does not load. Empty when `ok`. */
  readonly problems: readonly ConfigIssue[];
  /** Why `hail worker` does not start with it, although it loads. Such a configuration fails the check. */
  readonly startProblems: readonly ConfigIssue[];
  /** Things worth fixing that do not stop loading, such as a declared secret nothing refers to. */
  readonly warnings: readonly ConfigIssue[];
  /** Choices worth seeing that are not problems, such as a review stage set to advisory. Never fail `--strict`. */
  readonly notes: readonly ConfigIssue[];
  /** Which stages run for each repository and who merges, in file order. Empty unless `ok`. */
  readonly stages: readonly StageSummary[];
  /** The installation-wide settings with every default applied. Empty unless `ok`. */
  readonly installation: readonly EffectiveSetting[];
  /** Per repository, by slug: its settings with defaults and overrides applied. Empty unless `ok`. */
  readonly effective: Readonly<Record<string, readonly EffectiveSetting[]>>;
}

/** Printed in place of the value of a secret-like setting. */
export const HIDDEN = "(set, not shown)";

/** Setting names that hold a credential or a reference to one: `secret`, `token`, `private_key`, `access_key_id`. */
const SECRET_LIKE = /(?:^|_)(?:secret|token|password|credential|key|key_id)$/iu;

/**
 * True when the value at `path` must not be printed: the setting's own name
 * is secret-like (`webhook.secret`, `operator_token`, `private_key`), or it
 * sits under `headers`, whose values may carry a credential. A name that only
 * mentions a secret (`secret_scan`, `api_key_env`) holds none and is shown.
 *
 * A declaration under `secrets` is judged differently, because its key is a
 * name the operator chose and its value says where the secret lives: the
 * source is shown, and the arguments of an `exec` command never are.
 */
export function isSecretLike(path: readonly PropertyKey[]): boolean {
  if (path[0] === "secrets" && path.length > 1 && path[1] !== "providers") {
    return path[2] === "command";
  }
  const leaf = path.findLast((part) => typeof part === "string");
  return (typeof leaf === "string" && SECRET_LIKE.test(leaf)) || path.includes("headers");
}

/**
 * A URL as it may be printed: scheme, host and path only. User, password,
 * query string and fragment are dropped, because any of them can carry a
 * credential, and a path segment that looks like a token is replaced. Text that is not an http(s) URL is returned unchanged.
 */
export function printableUrl(value: string): string {
  if (!/^https?:\/\//iu.test(value)) return value;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return value;
  }
  const path = url.pathname
    .split("/")
    .map((segment) => (isTokenLike(segment) ? HIDDEN_SEGMENT : segment))
    .join("/");
  return `${url.protocol}//${url.host}${path}`;
}

/** Printed in place of a path segment that may be a credential. */
export const HIDDEN_SEGMENT = "(hidden)";

/**
 * True when a path segment may be a credential, as in a webhook URL whose
 * path is the secret: a known secret shape, or one opaque run of at least 20
 * letters, digits, `-` and `_` that mixes letters and digits. Erring towards
 * hiding costs a readable id; erring the other way prints a secret.
 */
function isTokenLike(segment: string): boolean {
  let text = segment;
  try {
    text = decodeURIComponent(segment);
  } catch {
    // Not valid percent-encoding: judge the segment as written.
  }
  if (looksLikeSecret(text)) return true;
  return /^[A-Za-z0-9_-]{20,}$/u.test(text) && /[0-9]/u.test(text) && /[A-Za-z]/u.test(text);
}

function render(value: unknown): string {
  return typeof value === "string" ? JSON.stringify(printableUrl(value)) : String(value);
}

/**
 * Flattens settings into one line per scalar. A secret-like setting is
 * reported as present and never shown; so is any text that looks like a
 * credential wherever it sits, as a second net under the loader's refusal.
 */
export function flattenSettings(value: unknown, path: PropertyKey[] = []): EffectiveSetting[] {
  if (Array.isArray(value)) {
    if (value.length === 0) return [{ path: formatPath(path), value: "[]" }];
    if (isSecretLike(path)) return [{ path: formatPath(path), value: HIDDEN }];
    if (value.every((item) => typeof item !== "object" || item === null)) {
      const shown = value.map((item) =>
        typeof item === "string" && looksLikeSecret(item) ? HIDDEN : render(item),
      );
      return [{ path: formatPath(path), value: `[${shown.join(", ")}]` }];
    }
    return value.flatMap((item, index) => flattenSettings(item, [...path, index]));
  }
  if (isPlainObject(value)) {
    const entries = Object.entries(value);
    if (entries.length === 0) return [{ path: formatPath(path), value: "{}" }];
    if (isSecretLike(path)) return [{ path: formatPath(path), value: HIDDEN }];
    return entries.flatMap(([key, item]) => flattenSettings(item, [...path, key]));
  }
  if (value === undefined) return [];
  const hide = isSecretLike(path) || (typeof value === "string" && looksLikeSecret(value));
  return [{ path: formatPath(path), value: hide ? HIDDEN : render(value) }];
}

function secretWarnings(config: HailConfig): ConfigIssue[] {
  const { secrets, ...rest } = config;
  const declared = secretDeclarations(secrets).map((declaration) => declaration.name);
  const strings = [
    ...collectConfigStrings(rest),
    ...collectConfigStrings(secrets.providers, "secrets.providers"),
  ];
  const audit = auditSecrets(declared, collectSecretReferences(strings), []);
  return audit.unused.map((name) => ({
    path: formatPath(["secrets", name]),
    message: "is declared but nothing refers to it",
  }));
}

const STAGE_NOTE = {
  advisory: "is advisory: the review runs and its verdict is posted, but it does not block a merge",
  off: "is off: this review never runs",
} as const;

/**
 * What `hail config check` says about the review stages of each repository.
 *
 * One finding per repository when no stage is `required`: nothing then
 * reviews a change in a way that can block its merge, whatever combination
 * of `advisory` and `off` produced that. It is a warning when Hail merges
 * (`merge.allow_unreviewed`), and a note when a person does: a person who
 * merges is the review, so that is a choice and not a problem. The default (internal required, no
 * external reviewer configured) says nothing. A stage somebody set to
 * `advisory` or `off` while another stage is still required is a note: a
 * choice worth seeing, not a problem.
 */
function reviewStageFindings(config: HailConfig): {
  readonly warnings: ConfigIssue[];
  readonly notes: ConfigIssue[];
} {
  const warnings: ConfigIssue[] = [];
  const notes: ConfigIssue[] = [];
  for (const repo of Object.values(config.repos)) {
    if (repo.mode === "off") continue;
    const stages = reviewStagesOf(repo);
    if (!anyReviewRequired(stages)) {
      const byPerson = personMerges(repo);
      const merges = byPerson
        ? `a person merges (merge.mode ${repo.merge.mode}), and that person is the only reviewer`
        : "Hail merges such a pull request itself (merge.allow_unreviewed is true)";
      (byPerson ? notes : warnings).push({
        path: formatPath(["repos", repo.slug, "review"]),
        message: `NO REVIEW IS REQUIRED: internal is ${stages.internal} and external is ${stages.external}, so no review can block a merge; ${merges}`,
      });
      continue;
    }
    const chosen = {
      internal: repo.review.internal !== undefined || !repo.review.enabled,
      external: repo.review.external !== undefined,
    };
    for (const stage of ["internal", "external"] as const) {
      const mode = stages[stage];
      if (mode === "required" || !chosen[stage]) continue;
      notes.push({
        path: formatPath(["repos", repo.slug, "review", stage]),
        message: STAGE_NOTE[mode],
      });
    }
  }
  return { warnings, notes };
}

/** The agents that may end up in a seat: its own, or only the pinned one, and its failover. */
function able(seat: {
  readonly agents: readonly string[];
  readonly failover: readonly string[];
  readonly pinned?: string | undefined;
}): string[] {
  return [...(seat.pinned === undefined ? seat.agents : [seat.pinned]), ...seat.failover];
}

/**
 * One warning per repository and external reviewer that is an agent, when its
 * `require` rules can bar every agent it has. Hail then says the review is
 * unavailable, which never counts as a pass.
 */
function agentReviewerWarnings(config: HailConfig): ConfigIssue[] {
  const warnings: ConfigIssue[] = [];
  for (const repo of Object.values(config.repos)) {
    const stages = reviewStagesOf(repo);
    if (repo.mode === "off" || stages.external === "off") continue;
    const seats = {
      fix: repo.fix.enabled && repo.roles.fix !== undefined ? able(repo.roles.fix) : [],
      review:
        stages.internal !== "off" && repo.roles.review !== undefined ? able(repo.roles.review) : [],
    };
    for (const id of repo.external_review.reviewers) {
      const reviewer = config.reviewers[id];
      if (reviewer?.type !== "agent") continue;
      const fixerRule = externalFixerRule(stages.external, reviewer.distinct_from_fixer);
      if (fixerRule !== reviewer.distinct_from_fixer) {
        warnings.push({
          path: formatPath(["reviewers", id, "distinct_from_fixer"]),
          message:
            `is ${reviewer.distinct_from_fixer}, which has no effect in ${repo.slug}: its external review is required, ` +
            "and a pass that counts for a merge never comes from the agent that wrote the change. " +
            "Set it to require, or set review.external to advisory there",
        });
      }
      const fixers = fixerRule === "require" ? seats.fix : [];
      const reviewers = reviewer.distinct_from_reviewer === "require" ? seats.review : [];
      const barsAll = (barred: readonly (string | undefined)[]): boolean =>
        able(reviewer).every((agent) => barred.includes(agent));
      const pairs = [undefined, ...fixers].flatMap((fixer) =>
        [undefined, ...reviewers].map((other) => [fixer, other]),
      );
      if (!pairs.some(barsAll)) continue;
      warnings.push({
        path: formatPath(["repos", repo.slug, "external_review", "reviewers"]),
        message:
          `${id} can be left with no agent: its distinct_from_fixer and distinct_from_reviewer rules can bar all of ` +
          `${[...new Set(able(reviewer))].join(", ")}, and its review is then unavailable, never a pass. ` +
          `Name another agent in reviewers.${id} (agents or failover)`,
      });
    }
  }
  return warnings;
}

/**
 * One warning per repository whose review would stop after a fix because the
 * only agents that may review are also the ones that fix.
 *
 * `review.distinct_from_fixer: require` keeps an agent from reviewing its own change,
 * so for every agent that may fix there must be another that may review.
 */
function selfReviewWarnings(config: HailConfig): ConfigIssue[] {
  const warnings: ConfigIssue[] = [];
  for (const repo of Object.values(config.repos)) {
    const { review, fix } = repo.roles;
    if (repo.mode === "off" || !repo.fix.enabled || repo.review.distinct_from_fixer !== "require") {
      continue;
    }
    if (reviewStagesOf(repo).internal === "off" || review === undefined || fix === undefined) {
      continue;
    }
    const stuck = [...new Set(able(fix))].filter((id) => able(review).every((one) => one === id));
    if (stuck.length === 0) continue;
    warnings.push({
      path: formatPath(["repos", repo.slug, "review", "distinct_from_fixer"]),
      message:
        `is require, and ${stuck.join(", ")} is the only agent that may review what it fixed: ` +
        "every review after such a fix stops with a notice. Add a second agent to roles.review " +
        "(agents or failover), or set this to prefer to accept a review by the change's own author when there is no other",
    });
  }
  return warnings;
}

/**
 * The logic of `hail config check`: validates a configuration exactly as the
 * loader does (unknown keys are refused) and, when it loads, reports the
 * effective value of every setting per repository. Pure: text or plain data
 * in, a report out. It never throws for a bad configuration.
 *
 * Invariant: the report repeats no secret-like value. Problems name settings
 * and never values; effective settings with a secret-like name are reported
 * only as present.
 *
 * @param source the YAML text of the configuration, or the same document as plain data
 */
export function checkConfig(source: unknown): ConfigCheck {
  let config: HailConfig;
  try {
    config = parseConfig(typeof source === "string" ? readYaml(source) : source);
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    return {
      ok: false,
      problems: error.issues,
      startProblems: [],
      warnings: [],
      notes: [],
      stages: [],
      installation: [],
      effective: {},
    };
  }
  const { repos, ...installation } = config;
  const stageFindings = reviewStageFindings(config);
  const checkFindings = noRequiredCheckFindings(config);
  const warnings = [
    ...secretWarnings(config),
    ...stageFindings.warnings,
    ...selfReviewWarnings(config),
    ...agentReviewerWarnings(config),
    ...noPassWarnings(config),
    ...checkFindings.warnings,
    ...startWarnings(config),
    ...uncheckedFixWarnings(config),
    ...noEffectWarnings(config),
    ...mergeMessageWarnings(config),
    ...shortTurnWarnings(config),
  ];
  for (const repo of Object.values(repos)) {
    const kind = config.forges[repo.forge]?.kind;
    if (kind !== undefined && repo.mentions.teams.length > 0 && !canMention(kind, "team")) {
      warnings.push({
        path: formatPath(["repos", repo.slug, "mentions", "teams"]),
        message: `has no effect: Hail cannot mention a team on ${kind}; list people instead`,
      });
    }
    if (!repo.owned) {
      warnings.push({
        path: formatPath(["repos", repo.slug]),
        message: "is not in routing.owned_repos, so this instance drops its events",
      });
    }
  }
  return {
    ok: true,
    problems: [],
    startProblems: workerStartProblems(config, true),
    warnings,
    notes: [
      ...stageFindings.notes,
      ...checkFindings.notes,
      ...fixCheckNotes(config),
      ...claimTestNotes(config),
      ...ciRerunNotes(config),
      ...unreadHostRuleNotes(config),
      ...repoOffNotes(config),
      ...sharedWordNotes(config),
      ...readTokenNotes(config),
      ...geminiSettingsNotes(config),
    ],
    stages: Object.values(repos).map(stagesOf),
    installation: flattenSettings(installation),
    effective: Object.fromEntries(
      Object.entries(repos).map(([slug, repo]) => [slug, flattenSettings(repo)]),
    ),
  };
}

/**
 * The text `hail config check` prints: problems, warnings and notes, then
 * the stages of each repository, then one block of `path = value` lines for the installation and for each
 * repository. Lines end with `\n` only.
 */
export function formatConfigCheck(check: ConfigCheck): string {
  const lines: string[] = [];
  const list = (title: string, issues: readonly ConfigIssue[]): void => {
    if (issues.length === 0) return;
    lines.push(`${title} (${String(issues.length)}):`, issueLines(issues));
  };
  const verdict = check.startProblems.length > 0 ? "loads" : "is valid";
  lines.push(`configuration ${check.ok ? verdict : "is NOT valid"}`);
  list("problems", check.problems);
  list("hail worker does not start with it", check.startProblems);
  list("warnings", check.warnings);
  list("notes", check.notes);
  const block = (title: string, settings: readonly EffectiveSetting[]): void => {
    lines.push("", `${title}:`);
    for (const setting of settings) lines.push(`  ${setting.path} = ${setting.value}`);
  };
  if (check.ok) lines.push("", "stages:", ...formatStages(check.stages));
  if (check.ok) block("installation", check.installation);
  for (const [slug, settings] of Object.entries(check.effective)) block(`repo ${slug}`, settings);
  return `${lines.join("\n")}\n`;
}
