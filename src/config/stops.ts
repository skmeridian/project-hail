import { isPlainObject } from "./merge.js";
import { readYaml } from "./parse.js";
import type { HailConfig, RepoConfig } from "./types.js";

/** The repositories that a text stops, by the names that the configuration in use has for them. */
export interface Stops {
  /** Set to `off`, or not named any more. */
  readonly off: readonly string[];
  /** Taken down from `live` to `shadow`. */
  readonly shadow: readonly string[];
  /** Not in `routing.owned_repos` any more: another instance serves it from now on. */
  readonly handedOver: readonly string[];
}

/**
 * What a text that is not a valid configuration still says clearly: which
 * repositories of `config` are to stop. A person who writes `off` and makes a
 * mistake elsewhere in the file believes that Hail stopped.
 *
 * Invariants:
 * - Only stops are read. Nothing in such a text can start or loosen anything.
 * - A text that is not YAML, or has no `repos`, stops nothing: it may be half
 *   written. A mode in another word than `shadow` or `off` is no stop either,
 *   nor is an `owned_repos` that is not a list of names.
 */
export function stopsIn(text: string, config: HailConfig): Stops {
  const off: string[] = [];
  const shadow: string[] = [];
  const handedOver: string[] = [];
  const raw = rootOf(text);
  const entries = entriesOf(raw);
  if (entries === null) return { off, shadow, handedOver };
  const ours = ownedIn(raw);
  for (const [slug, { mode, owned }] of Object.entries(config.repos)) {
    if (mode === "off" || !owned) continue;
    const key = slug.toLowerCase();
    const entry = entries.get(key);
    const said = isPlainObject(entry) ? entry : {};
    if (!entries.has(key)) off.push(slug);
    else if (ours?.has(key) === false) handedOver.push(slug);
    else if (said["mode"] === "off" || said["enabled"] === false) off.push(slug);
    else if (said["mode"] === "shadow" && mode === "live") shadow.push(slug);
  }
  return { off, shadow, handedOver };
}

/** The top level of a text that is YAML; empty for any other text. */
function rootOf(text: string): Readonly<Record<string, unknown>> {
  try {
    const raw = readYaml(text);
    return isPlainObject(raw) ? raw : {};
  } catch {
    return {};
  }
}

/** The names in `routing.owned_repos`, in lower case, or null when the text has no such list. */
function ownedIn(raw: Readonly<Record<string, unknown>>): ReadonlySet<string> | null {
  const routing = raw["routing"];
  const list: unknown = isPlainObject(routing) ? routing["owned_repos"] : undefined;
  if (!Array.isArray(list)) return null;
  const names = list.filter((name): name is string => typeof name === "string");
  return names.length === list.length ? new Set(names.map((name) => name.toLowerCase())) : null;
}

/** The entries under `repos`, by slug in lower case, or null when the text has no such section. */
function entriesOf(raw: Readonly<Record<string, unknown>>): ReadonlyMap<string, unknown> | null {
  if (!Object.hasOwn(raw, "repos")) return null;
  // `repos:` with nothing under it is what is left when the only entry was deleted.
  const repos = raw["repos"] ?? {};
  if (!isPlainObject(repos)) return null;
  return new Map(Object.entries(repos).map(([slug, entry]) => [slug.toLowerCase(), entry]));
}

/** The configuration with these stops, and everything else as it was. */
export function withStops(config: HailConfig, { off, shadow, handedOver }: Stops): HailConfig {
  const repos = Object.entries(config.repos).map(([slug, repo]): [string, RepoConfig] => {
    if (off.includes(slug)) return [slug, { ...repo, enabled: false, mode: "off" }];
    if (handedOver.includes(slug)) return [slug, { ...repo, owned: false }];
    return [slug, shadow.includes(slug) ? { ...repo, mode: "shadow" } : repo];
  });
  return { ...config, repos: Object.fromEntries(repos) };
}
