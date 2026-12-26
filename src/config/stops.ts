import { isPlainObject } from "./merge.js";
import { readYaml } from "./parse.js";
import type { HailConfig, RepoConfig } from "./types.js";

/** The repositories that a text stops, by the names that the configuration in use has for them. */
export interface Stops {
  /** Set to `off`, or not named any more. */
  readonly off: readonly string[];
  /** Taken down from `live` to `shadow`. */
  readonly shadow: readonly string[];
}

/**
 * What a text that is not a valid configuration still says clearly: which
 * repositories of `config` are to stop. A person who writes `off` and makes a
 * mistake elsewhere in the file believes that Hail stopped.
 *
 * Invariants:
 * - Only stops are read. Nothing in such a text can start or loosen anything.
 * - A text that is not YAML, or has no `repos`, stops nothing: it may be half
 *   written. A mode in another word than `shadow` or `off` is no stop either.
 */
export function stopsIn(text: string, config: HailConfig): Stops {
  const off: string[] = [];
  const shadow: string[] = [];
  const entries = entriesOf(text);
  if (entries === null) return { off, shadow };
  for (const [slug, { mode }] of Object.entries(config.repos)) {
    if (mode === "off") continue;
    const key = slug.toLowerCase();
    const entry = entries.get(key);
    const said = isPlainObject(entry) ? entry : {};
    if (!entries.has(key) || said["mode"] === "off" || said["enabled"] === false) off.push(slug);
    else if (said["mode"] === "shadow" && mode === "live") shadow.push(slug);
  }
  return { off, shadow };
}

/** The entries under `repos`, by slug in lower case, or null when the text has no such section. */
function entriesOf(text: string): ReadonlyMap<string, unknown> | null {
  let raw: unknown;
  try {
    raw = readYaml(text);
  } catch {
    return null;
  }
  if (!isPlainObject(raw) || !Object.hasOwn(raw, "repos")) return null;
  // `repos:` with nothing under it is what is left when the only entry was deleted.
  const repos = raw["repos"] ?? {};
  if (!isPlainObject(repos)) return null;
  return new Map(Object.entries(repos).map(([slug, entry]) => [slug.toLowerCase(), entry]));
}

/** The configuration with these stops, and everything else as it was. */
export function withStops(config: HailConfig, { off, shadow }: Stops): HailConfig {
  const repos = Object.entries(config.repos).map(([slug, repo]): [string, RepoConfig] => {
    if (off.includes(slug)) return [slug, { ...repo, enabled: false, mode: "off" }];
    return [slug, shadow.includes(slug) ? { ...repo, mode: "shadow" } : repo];
  });
  return { ...config, repos: Object.fromEntries(repos) };
}
