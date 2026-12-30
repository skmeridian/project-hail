/**
 * The settings that a person may change on the website. Closed: what is not
 * written here can never be changed there, also a setting that is new.
 *
 * Assume that the website is in the hands of a stranger. Each entry must then
 * still be harmless within the limits of the file. So these never belong here:
 * commands, adapters, paths, environment, secrets, sign-ins, code hosts,
 * repositories, lists of people, consent, mode, merge, protected paths,
 * security, website, workspace and notifications. They would run code, give
 * rights, let changes past a person, or silence the alarm.
 */
export type SiteSettingKind =
  | "agents"
  | "model"
  | "effort"
  | "backups"
  | "count"
  | "duration"
  | "choice"
  | "label"
  | "labels"
  | "switch";

export interface SiteSetting {
  /** Below `defaults` or `repos.<slug>`. */
  readonly path: string;
  readonly kind: SiteSettingKind;
  /** All that can be chosen. Of a gate: from what lets most through to what asks a person most. */
  readonly options?: readonly string[];
  /**
   * What keeps it harmless. `cost`: rises only to `website.changes.max`.
   * `gate`: is made looser than the file only when `website.changes.loosen`
   * names it. `staff`: only agents of the file, with models it lists.
   */
  readonly guard: "cost" | "gate" | "staff" | "none";
}

/** What an effort can be; the settings file knows the same words. */
export const EFFORTS = ["low", "medium", "high", "max"] as const;

const role = (name: string): SiteSetting[] => [
  { path: `roles.${name}.agents`, kind: "agents", guard: "staff" },
  { path: `roles.${name}.model`, kind: "model", guard: "staff" },
  {
    ...{ path: `roles.${name}.effort`, kind: "effort", guard: "none" },
    options: EFFORTS,
  },
  { path: `roles.${name}.failover`, kind: "backups", guard: "staff" },
];
const cost = (path: string, kind: "count" | "duration" = "count"): SiteSetting => ({
  ...{ path, kind, guard: "cost" },
});

export const SITE_SETTINGS: readonly SiteSetting[] = [
  ...role("plan"),
  ...role("build"),
  ...role("review"),
  ...role("fix"),
  ...role("resolve"),
  { path: "build.enabled", kind: "switch", guard: "gate" },
  { path: "build.oversized", kind: "choice", guard: "gate", options: ["split", "ask", "propose"] },
  {
    path: "build.plan_approval.mode",
    kind: "choice",
    guard: "gate",
    options: ["never", "labels", "always"],
  },
  { path: "build.plan_approval.labels", kind: "labels", guard: "gate" },
  { path: "build.order.top", kind: "label", guard: "none" },
  { path: "build.order.priorities", kind: "labels", guard: "none" },
  { path: "build.order.bug", kind: "label", guard: "none" },
  cost("build.max_open_prs"),
  cost("build.attempts"),
  cost("build.corrections"),
  cost("build.max_replans"),
  cost("limits.fix.max_rounds_per_head.max"),
  cost("limits.fix.max_rounds_per_pr.max"),
  cost("limits.review.max_rounds_per_head.max"),
  cost("limits.review.max_rounds_per_pr.max"),
  cost("limits.external.max_rounds_per_head.max"),
  cost("limits.external.max_rounds_per_pr.max"),
  cost("limits.update.max_rounds_per_pr.max"),
  cost("limits.max_elapsed.max", "duration"),
];

export const siteSetting = (path: string): SiteSetting | undefined =>
  SITE_SETTINGS.find((setting) => setting.path === path);
