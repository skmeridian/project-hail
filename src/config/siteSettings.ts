import { tryParseDuration } from "../util/duration.js";
import { checkConfig } from "./check.js";
import { formatPath } from "./errors.js";
import type { ConfigIssue } from "./errors.js";
import { isPlainObject } from "./merge.js";
import { parseConfig } from "./parse.js";
import type { FailoverEntry } from "./seats.js";
import { SITE_SETTINGS, siteSetting } from "./siteSettingList.js";
import type { SiteSettingKind } from "./siteSettingList.js";
import type { HailConfig, RepoConfig } from "./types.js";

/** One value that a person set on the website. It lies on top of the file. */
export interface SiteChange {
  /** The repository as the file writes it, or null: for all, under `defaults`. */
  readonly repo: string | null;
  readonly path: string;
  readonly value: unknown;
  /** Account id of the person. */
  readonly by: string;
  readonly at: Date;
  readonly until: Date | null;
}

export type SiteProblemCode =
  /** The file alone is not valid, or does not allow changes. */
  | "file"
  | "off"
  /** The change is not one that can be made. */
  | "path"
  | "repository"
  | "twice"
  | "value"
  /** The file does not let the website go this far. */
  | "limit"
  | "loosens"
  | "model"
  /** With the changes, the configuration is not valid any more. */
  | "conflict";

export interface SiteProblem {
  readonly code: SiteProblemCode;
  readonly sentence: string;
  /** The change it belongs to. Absent: the file, or the changes together. */
  readonly change?: SiteChange;
}

export type SiteJudgement =
  | { readonly ok: true; readonly config: HailConfig }
  | { readonly ok: false; readonly problems: readonly SiteProblem[] };

const SENTENCES: Readonly<Record<SiteProblemCode, string>> = {
  file: "The configuration file itself is not valid.",
  off: "The configuration file does not allow changes on the website.",
  path: "This setting cannot be changed on the website.",
  repository: "The configuration file does not name this repository.",
  twice: "The same setting is changed twice.",
  value: "The value does not fit this setting.",
  limit: "The value is above what website.changes.max and the file allow.",
  loosens: "This takes a question to a person away, and website.changes.loosen does not name it.",
  model: "An agent would get a model that website.changes.models does not list for it.",
  conflict: "The configuration would not be valid with this change.",
};
const problem = (code: SiteProblemCode, change?: SiteChange): SiteProblem => ({
  ...{ code, sentence: SENTENCES[code] },
  ...(change === undefined ? {} : { change }),
});

const inForce = (changes: readonly SiteChange[], now: Date): SiteChange[] =>
  changes.filter(({ until }) => until === null || until > now);

/** The value at a path, looking at own keys only. */
function at(root: unknown, parts: readonly string[]): unknown {
  return parts.reduce<unknown>(
    (node, part) => (isPlainObject(node) && Object.hasOwn(node, part) ? node[part] : undefined),
    root,
  );
}

function put(root: unknown, parts: readonly string[], value: unknown): unknown {
  const [first, ...rest] = parts;
  if (first === undefined) return structuredClone(value);
  const node = isPlainObject(root) ? root : {};
  const below = Object.hasOwn(node, first) ? node[first] : undefined;
  return { ...node, [first]: put(below, rest, value) };
}

/**
 * The raw file with the changes on top. The input stays as it is. Only paths of
 * the closed list and repositories of the file are written, so no text of a
 * change ever becomes a key.
 */
export function overlay(raw: unknown, changes: readonly SiteChange[], now: Date): unknown {
  return inForce(changes, now)
    .filter(({ repo, path }) => siteSetting(path) !== undefined && knows(raw, repo))
    .reduce(
      (root, { repo, path, value }) =>
        put(withSeat(root, repo, path), [...home(repo), ...path.split(".")], value),
      raw,
    );
}

/** A role of a repository must name its agents, so one that names none gets those of the defaults written out. */
function withSeat(root: unknown, repo: string | null, path: string): unknown {
  const [section, role] = path.split(".");
  if (repo === null || section !== "roles" || role === undefined) return root;
  const seat = ["roles", role, "agents"];
  const agents = at(root, ["defaults", ...seat]);
  if (agents === undefined || at(root, [...home(repo), ...seat]) !== undefined) return root;
  return put(root, [...home(repo), ...seat], agents);
}

const home = (repo: string | null): string[] => (repo === null ? ["defaults"] : ["repos", repo]);

function knows(raw: unknown, repo: string | null): boolean {
  if (repo === null) return true;
  const repos = at(raw, ["repos"]);
  return isPlainObject(repos) && Object.hasOwn(repos, repo);
}

const isText = (value: unknown): value is string => typeof value === "string" && value !== "";
const isCount = (value: unknown): value is number => Number.isSafeInteger(value);
const isTexts = (value: unknown): value is string[] => Array.isArray(value) && value.every(isText);
const isBackup = (value: unknown): value is FailoverEntry =>
  isText(value) ||
  (isPlainObject(value) &&
    isText(value["agent"]) &&
    Object.keys(value).every((key) => ["agent", "model", "effort"].includes(key)) &&
    Object.values(value).every(isText));

/** The shape only. Which words and numbers are valid is for the schema to say. */
const FITS: Readonly<Record<SiteSettingKind, (value: unknown) => boolean>> = {
  agents: isTexts,
  backups: (value) => Array.isArray(value) && value.every(isBackup),
  ...{ model: isText, effort: isText, choice: isText, label: isText, labels: isTexts },
  count: isCount,
  duration: (value) => isText(value) && tryParseDuration(value) !== null,
  switch: (value) => typeof value === "boolean",
};

/**
 * Whether the changes may lie on top of this file, and the configuration that
 * results. The file decides alone; who made a change is checked when it is
 * applied, so that a person who leaves the list does not take back old values.
 *
 * Invariant: what counts is what is in force before and after, for every
 * repository, with every default filled in. So a change for all is judged for
 * each repository it reaches, and a limit that the file does not write still
 * holds.
 */
export function judgeChanges(
  raw: unknown,
  changes: readonly SiteChange[],
  now: Date,
): SiteJudgement {
  const alone = checkConfig(raw);
  if (!alone.ok) return { ok: false, problems: [problem("file")] };
  const file = parseConfig(raw);
  const live = inForce(changes, now);
  if (live.length === 0) return { ok: true, config: file };
  if (file.website?.changes?.enabled !== true)
    return { ok: false, problems: live.map((change) => problem("off", change)) };

  const seen = new Set<string>();
  const shapes = live.flatMap((change): SiteProblem[] => {
    const setting = siteSetting(change.path);
    if (setting === undefined) return [problem("path", change)];
    if (!knows(raw, change.repo)) return [problem("repository", change)];
    const key = JSON.stringify([change.repo, change.path]);
    if (seen.has(key)) return [problem("twice", change)];
    seen.add(key);
    return FITS[setting.kind](change.value) ? [] : [problem("value", change)];
  });
  if (shapes.length > 0) return { ok: false, problems: shapes };

  const merged = overlay(raw, live, now);
  const checked = checkConfig(merged);
  const old = new Set(alone.startProblems.map(keyOf));
  const broken = [
    ...checked.problems,
    ...checked.startProblems.filter((issue) => !old.has(keyOf(issue))),
  ];
  if (!checked.ok || broken.length > 0) {
    const problems = broken.map((issue) =>
      problem(
        "conflict",
        live.find(({ repo, path }) =>
          issue.path.startsWith(formatPath([...home(repo), ...path.split(".")])),
        ),
      ),
    );
    return { ok: false, problems: problems.length > 0 ? problems : [problem("conflict")] };
  }
  const config = parseConfig(merged);
  const beyond = Object.keys(config.repos).flatMap((slug) => {
    const [before, after] = [file.repos[slug], config.repos[slug]];
    return before === undefined || after === undefined
      ? []
      : tooFar(file, before, after).map(({ code, path }) =>
          problem(
            code,
            live.find((change) => change.path === path && change.repo === slug) ??
              live.find((change) => change.path === path && change.repo === null) ??
              live.find((change) => change.path.startsWith(path)),
          ),
        );
  });
  return beyond.length > 0 ? { ok: false, problems: beyond } : { ok: true, config };
}

const keyOf = ({ path, message }: ConfigIssue): string => JSON.stringify([path, message]);

interface TooFar {
  readonly code: "limit" | "loosens" | "model";
  readonly path: string;
}

/** What the changes do to one repository that the file does not let them do. */
function tooFar(file: HailConfig, before: RepoConfig, after: RepoConfig): TooFar[] {
  const changeSettings = file.website?.changes;
  const max = changeSettings?.max ?? {};
  const loosen = changeSettings?.loosen ?? [];
  const models = changeSettings?.models ?? {};
  const found: TooFar[] = [];
  for (const { path, guard } of SITE_SETTINGS) {
    const [old, now] = [before, after].map((repo) => at(repo, path.split(".")));
    if (guard === "cost") {
      const most = Math.max(amount(old) ?? 0, amount(max[path]) ?? 0);
      if ((amount(now) ?? Infinity) > most) found.push({ code: "limit", path });
    }
    if (guard === "gate" && !loosen.includes(path) && isLooser(path, before, after))
      found.push({ code: "loosens", path });
  }
  for (const role of ["plan", "build", "review", "fix", "resolve"] as const) {
    const had = new Set(pairsOf(before.roles[role]).map((pair) => JSON.stringify(pair)));
    const added = pairsOf(after.roles[role]).filter((pair) => !had.has(JSON.stringify(pair)));
    if (added.some(([agent, model]) => !(models[agent] ?? []).includes(model)))
      found.push({ code: "model", path: `roles.${role}.` });
  }
  return found;
}

function amount(value: unknown): number | null {
  if (typeof value === "number") return value;
  return typeof value === "string" ? tryParseDuration(value) : null;
}

/** Each from what lets most through to what asks a person most. */
const APPROVAL = ["never", "labels", "always"];
const OVERSIZED = ["split", "ask", "propose"];

function isLooser(path: string, { build: old }: RepoConfig, { build: now }: RepoConfig): boolean {
  switch (path) {
    case "build.enabled":
      return now.enabled && !old.enabled;
    case "build.oversized":
      return OVERSIZED.indexOf(now.oversized) < OVERSIZED.indexOf(old.oversized);
    case "build.plan_approval.mode":
      return APPROVAL.indexOf(now.plan_approval.mode) < APPROVAL.indexOf(old.plan_approval.mode);
    case "build.plan_approval.labels":
      return (
        now.plan_approval.mode === "labels" &&
        old.plan_approval.labels.some((label) => !now.plan_approval.labels.includes(label))
      );
    default:
      // A new gate without a rule here is looser whatever it says.
      return true;
  }
}

/** Every agent and model that a role may bring together, by its rules and its backups too. */
function pairsOf(role: RepoConfig["roles"]["plan"]): (readonly [agent: string, model: string])[] {
  if (role === undefined) return [];
  const pairs: (readonly [string, string])[] = [];
  const add = (agents: readonly string[], model: string | undefined): void => {
    if (model !== undefined) pairs.push(...agents.map((agent) => [agent, model] as const));
  };
  const backups = (entries: readonly FailoverEntry[] = []): void => {
    for (const entry of entries) if (typeof entry !== "string") add([entry.agent], entry.model);
  };
  const seat = [...role.agents, ...(role.pinned === undefined ? [] : [role.pinned])];
  add(seat, role.model);
  backups(role.failover);
  for (const rule of role.when) {
    add(rule.agents ?? seat, rule.model);
    backups(rule.failover);
  }
  return pairs;
}

/** Where the value of one setting comes from, for one repository or for all. */
export interface SettingSource {
  readonly repo: string | null;
  readonly path: string;
  readonly source: "file" | "default" | "website";
  readonly change: SiteChange | null;
  /** A value of the website hides another one that the file writes. */
  readonly covers: boolean;
  /** A value of the website for all has no effect here, because the file writes one for this repository. */
  readonly beaten: boolean;
}

/** Every setting of the list, for all and for each repository of the file. */
export function sourcesOf(
  raw: unknown,
  changes: readonly SiteChange[],
  now: Date,
): SettingSource[] {
  const live = inForce(changes, now);
  const repos = at(raw, ["repos"]);
  const places = [null, ...(isPlainObject(repos) ? Object.keys(repos) : [])];
  return SITE_SETTINGS.flatMap(({ path }) =>
    places.map((repo): SettingSource => {
      const written = (where: string | null) => at(raw, [...home(where), ...path.split(".")]);
      const own = repo === null ? undefined : written(repo);
      const file = own ?? written(null);
      const here = live.find((change) => change.path === path && change.repo === repo);
      const forAll = live.find((change) => change.path === path && change.repo === null);
      const change = here ?? (own === undefined ? forAll : undefined) ?? null;
      return {
        ...{ repo, path, change },
        source: change !== null ? "website" : file === undefined ? "default" : "file",
        covers:
          change !== null &&
          file !== undefined &&
          JSON.stringify(change.value) !== JSON.stringify(file),
        beaten: change === null && forAll !== undefined,
      };
    }),
  );
}
