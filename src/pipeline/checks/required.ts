import { isGlob, matchesAny, matchesGlob } from "./glob.js";
import { byNameOrder, checkIdentity } from "./normalise.js";
import type { ChecksConfig, Read, RequiredSpec } from "./types.js";

/**
 * The checks a merge needs for one head. An entry with no reported result
 * stays in the set, which is what makes it `missing` rather than forgotten.
 */
export interface RequiredSet {
  /**
   * Exact check names, each optionally bound to a producer id, plus any
   * configured glob that matched nothing (kept as written). Sorted, without
   * duplicates.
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
  readonly forgeRequired: Read<readonly RequiredSpec[]> | null;
  /** The checks that reported at the head; globs expand against these. */
  readonly reported: readonly { readonly name: string; readonly sourceId?: string }[];
  readonly config: Pick<ChecksConfig, "required" | "ignore" | "scope">;
}

function entry(name: string, sourceId: string | undefined): RequiredSpec {
  return sourceId === undefined ? { name } : { name, sourceId };
}

/**
 * Resolves the required set: forge-required checks, plus configured names and
 * globs, plus every reported check when the scope is `all`, minus ignored
 * names. A check the forge itself requires is never ignored.
 *
 * Invariants: a failed read of the forge's required checks makes the whole
 * set unreadable (the caller fails closed) instead of quietly shrinking it;
 * a configured name or glob that matches nothing still yields an entry, so a
 * check that never reports is seen as missing; a producer binding is carried
 * onto every name a glob expands to, and a glob bound to a producer expands
 * only over results from that producer; `ignore` removes configured and
 * scope-added entries only. It can never drop a check the forge's branch
 * protection requires: the forge would refuse the merge anyway, and a
 * pattern such as `*` must not be able to turn the repository's own rules off.
 */
export function resolveRequired(input: RequiredInput): Read<RequiredSet> {
  const { forgeRequired, reported, config } = input;
  if (forgeRequired !== null && !forgeRequired.ok) return forgeRequired;

  const entries = new Map<string, RequiredSpec>();
  const add = (spec: RequiredSpec): void => {
    entries.set(checkIdentity(spec), spec);
  };
  // The forge names exact checks: its entries are never read as patterns.
  const fromForge = new Set<string>();
  for (const spec of forgeRequired === null ? [] : forgeRequired.value) {
    const required = entry(spec.name, spec.sourceId);
    fromForge.add(checkIdentity(required));
    add(required);
  }
  for (const spec of config.required) {
    if (!isGlob(spec.name)) {
      add(entry(spec.name, spec.sourceId));
      continue;
    }
    const matched = reported.filter(
      (c) =>
        matchesGlob(spec.name, c.name) &&
        (spec.sourceId === undefined || c.sourceId === spec.sourceId),
    );
    if (matched.length === 0) add(entry(spec.name, spec.sourceId));
    for (const c of matched) add(entry(c.name, spec.sourceId));
  }
  // Each reported check is required from the producer that reported it.
  if (config.scope === "all") for (const c of reported) add(entry(c.name, c.sourceId));

  const ignored = (spec: RequiredSpec): boolean =>
    config.ignore.includes(spec.name) || matchesAny(config.ignore, spec.name);
  const kept = [...entries.values()].filter(
    (spec) => fromForge.has(checkIdentity(spec)) || !ignored(spec),
  );
  return { ok: true, value: { entries: kept.sort(byNameOrder) } };
}
