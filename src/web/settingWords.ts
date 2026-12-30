/** The settings of the website in plain words. Pure. */
import { html } from "../util/html.js";
import type { Markup } from "../util/html.js";
import type { SiteSetting } from "../util/siteSettingList.js";
import { moment } from "./pageParts.js";
import type { SiteFacts } from "./wire.js";

/** In the order of the page. */
export const SETTING_GROUPS = [
  ...(["Planning", "Building", "Reviewing", "Fixing", "Merge conflicts"] as const),
  ...(["Which issues come first", "Limits"] as const),
] as const;
export type SettingGroup = (typeof SETTING_GROUPS)[number];
export interface SettingWords {
  readonly group: SettingGroup;
  readonly name: string;
}

/** A setting without words here is missing on the page; a test compares the two lists. */
export const SETTING_WORDS: Readonly<Record<string, SettingWords>> = {
  "roles.plan.agents": { group: "Planning", name: "Which AI" },
  "roles.plan.model": { group: "Planning", name: "Model" },
  "roles.plan.effort": { group: "Planning", name: "Effort" },
  "roles.plan.failover": { group: "Planning", name: "Backups" },
  "roles.build.agents": { group: "Building", name: "Which AI" },
  "roles.build.model": { group: "Building", name: "Model" },
  "roles.build.effort": { group: "Building", name: "Effort" },
  "roles.build.failover": { group: "Building", name: "Backups" },
  "roles.review.agents": { group: "Reviewing", name: "Which AI" },
  "roles.review.model": { group: "Reviewing", name: "Model" },
  "roles.review.effort": { group: "Reviewing", name: "Effort" },
  "roles.review.failover": { group: "Reviewing", name: "Backups" },
  "roles.fix.agents": { group: "Fixing", name: "Which AI" },
  "roles.fix.model": { group: "Fixing", name: "Model" },
  "roles.fix.effort": { group: "Fixing", name: "Effort" },
  "roles.fix.failover": { group: "Fixing", name: "Backups" },
  "roles.resolve.agents": { group: "Merge conflicts", name: "Which AI" },
  "roles.resolve.model": { group: "Merge conflicts", name: "Model" },
  "roles.resolve.effort": { group: "Merge conflicts", name: "Effort" },
  "roles.resolve.failover": { group: "Merge conflicts", name: "Backups" },
  "build.enabled": { group: "Building", name: "Build pull requests from issues" },
  "build.oversized": { group: "Building", name: "When an issue is too big for one pull request" },
  "build.plan_approval.mode": { group: "Building", name: "When a person approves a plan" },
  "build.plan_approval.labels": { group: "Building", name: "Labels that need approval" },
  "build.order.top": { group: "Which issues come first", name: "Top label" },
  "build.order.priorities": { group: "Which issues come first", name: "Priority labels" },
  "build.order.bug": { group: "Which issues come first", name: "Bug label" },
  "build.max_open_prs": { group: "Limits", name: "Open pull requests at the same time" },
  "build.attempts": { group: "Limits", name: "Tries for each issue" },
  "build.corrections": { group: "Limits", name: "Corrections in each try" },
  "build.max_replans": { group: "Limits", name: "New plans when the issue changes" },
  "limits.fix.max_rounds_per_head.max": { group: "Limits", name: "Fix rounds per version" },
  "limits.fix.max_rounds_per_pr.max": { group: "Limits", name: "Fix rounds per pull request" },
  "limits.review.max_rounds_per_head.max": { group: "Limits", name: "Review rounds per version" },
  "limits.review.max_rounds_per_pr.max": {
    group: "Limits",
    name: "Review rounds per pull request",
  },
  "limits.external.max_rounds_per_head.max": {
    group: "Limits",
    name: "External review rounds per version",
  },
  "limits.external.max_rounds_per_pr.max": {
    group: "Limits",
    name: "External review rounds per pull request",
  },
  "limits.update.max_rounds_per_pr.max": {
    group: "Limits",
    name: "Times a branch is brought up to date",
  },
  "limits.max_elapsed.max": { group: "Limits", name: "Working time for each pull request" },
};

const UNKNOWN = "a value this page cannot show";
const OPTIONS: Readonly<Record<string, string>> = {
  split: "split and build all parts",
  ask: "split, then wait for an approval",
  propose: "only post a proposal",
  never: "never",
  labels: "for issues with certain labels",
  always: "always",
};
export const optionWords = (option: string): string => OPTIONS[option] ?? UNKNOWN;

const isTexts = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

function backupWords(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (typeof value !== "object" || value === null) return null;
  const { agent, model, effort } = value as Readonly<Record<string, unknown>>;
  if (typeof agent !== "string") return null;
  const withModel = typeof model === "string" ? ` with ${model}` : "";
  return `${agent}${withModel}${typeof effort === "string" ? `, ${effort} effort` : ""}`;
}

/** A value for a person. What does not fit its setting is never shown as it is. */
export function valueWords({ kind }: SiteSetting, value: unknown): string {
  if (value === null)
    return kind === "model" || kind === "effort" ? "the AI's own choice" : "not set";
  switch (kind) {
    case "switch":
      return typeof value === "boolean" ? (value ? "on" : "off") : UNKNOWN;
    case "count":
      return typeof value === "number" ? String(value) : UNKNOWN;
    case "agents":
    case "labels":
      if (!isTexts(value)) return UNKNOWN;
      return value.join(kind === "agents" ? ", then " : ", ") || "none";
    case "backups": {
      const each = Array.isArray(value) ? value.map(backupWords) : [null];
      return each.includes(null) ? UNKNOWN : each.join("; ") || "none";
    }
    case "choice":
      return typeof value === "string" ? optionWords(value) : UNKNOWN;
    default:
      return typeof value === "string" ? value : UNKNOWN;
  }
}

/** Whole sentences: where a value comes from, and how long it counts. */
export function sourceWords(fact: SiteFacts["settings"][number], now: Date): Markup {
  const { source, by, at, until } = fact;
  if (source === "file") return html`From the settings file.`;
  if (source === "default") return html`Nobody has set it.`;
  return html`Changed
  here${by === null ? null : ` by account ${by}`}${at === null ? null : html`, ${moment(at, now)}`}.${until === null ? null : html` It ends ${moment(until, now)}.`}`;
}
