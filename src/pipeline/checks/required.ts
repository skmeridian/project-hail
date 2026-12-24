import { isGlob, matchesAny, matchesGlob } from "./glob.js";
import { byNameOrder, checkIdentity } from "./normalise.js";
import type { ChecksConfig, Readable, RequiredSpec } from "./types.js";

/**
 * The checks a merge needs for one head. An entry with no reported result
 * stays in the set, which is what makes it `missing` rather than forgotten.
 */
export interface RequiredSet {
  /**
   * Exact check names, each optionally bound to a source, plus any configured
   * glob that matched nothing (kept as written). Sorted, without duplicates.
   */
  readonly entries: readonly RequiredSpec[];
}

/** What the required set is resolved from. */
export interface RequiredInput {
  /**
   * The checks the forge's branch protection requires. `null` means the forge
   * cannot report them (no such capability); an unreadable value means it can
   * and the read failed.
   */
  readonly forgeRequired: Readable<readonly RequiredSpec[]> | null;
  /** The checks that reported at the head; globs expand against these. */
  readonly reported: readonly { readonly name: string; readonly source?: string }[];
  readonly config: Pick<ChecksConfig, "required" | "ignore" | "scope">;
}

function entry(name: string, source: string | undefined): RequiredSpec {
  return source === undefined ? { name } : { name, source };
}

/**
 * Resolves the required set: forge-required checks, plus configured names and
 * globs, plus every reported check when the scope is `all`, minus ignored
 * names.
 *
 * Invariants: a failed read of the forge's required checks makes the whole
 * set unreadable (the caller fails closed) instead of quietly shrinking it;
 * a configured name or glob that matches nothing still yields an entry, so a
 * check that never reports is seen as missing; a source binding is carried
 * onto every name a glob expands to, and a glob bound to a source expands
 * only over results from that source.
 */
export function resolveRequired(input: RequiredInput): Readable<RequiredSet> {
  const { forgeRequired, reported, config } = input;
  if (forgeRequired !== null && !forgeRequired.ok) return forgeRequired;

  const entries = new Map<string, RequiredSpec>();
  const add = (spec: RequiredSpec): void => {
    entries.set(checkIdentity(spec), spec);
  };
  // The forge names exact checks: its entries are never read as patterns.
  for (const spec of forgeRequired === null ? [] : forgeRequired.value) {
    add(entry(spec.name, spec.source));
  }
  for (const spec of config.required) {
    if (!isGlob(spec.name)) {
      add(entry(spec.name, spec.source));
      continue;
    }
    const matched = reported.filter(
      (c) =>
        matchesGlob(spec.name, c.name) && (spec.source === undefined || c.source === spec.source),
    );
    if (matched.length === 0) add(entry(spec.name, spec.source));
    for (const c of matched) add(entry(c.name, spec.source));
  }
  if (config.scope === "all") for (const c of reported) add(entry(c.name, undefined));

  const kept = [...entries.values()].filter(
    (spec) => !config.ignore.includes(spec.name) && !matchesAny(config.ignore, spec.name),
  );
  return { ok: true, value: { entries: kept.sort(byNameOrder) } };
}
