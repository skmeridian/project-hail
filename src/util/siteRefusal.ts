/** Why a set of changes does not fit the configuration file. */
export const SITE_PROBLEMS = [
  // The file alone is not valid, or does not allow changes.
  ...(["file", "off"] as const),
  // The change is not one that can be made.
  ...(["path", "repository", "twice", "value"] as const),
  // The file does not let the website go this far.
  ...(["limit", "loosens", "model"] as const),
  // With the changes, the configuration is not valid any more.
  "conflict",
] as const;

/** Why a message of the website is not followed. A closed list; the website has the words for it. */
export const SITE_REFUSALS = [
  ...SITE_PROBLEMS,
  // The message itself.
  ...(["signature", "shape", "site", "too-old", "from-the-future"] as const),
  ...(["not-allowed", "unreadable", "changed-meanwhile", "no-rights", "nothing"] as const),
  // An issue or pull request that was to be moved.
  ...(["not-found", "finished"] as const),
] as const;
export type SiteRefusal = (typeof SITE_REFUSALS)[number];
export const isSiteRefusal = (text: string | null): text is SiteRefusal =>
  SITE_REFUSALS.some((reason) => reason === text);
