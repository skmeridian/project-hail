import { isGlob, matchesAny, matchesGlob } from "./glob.js";
import { byNameOrder, checkIdentity } from "./normalise.js";
import type { ChecksConfig, RawCheck, Read, RequiredSpec } from "./types.js";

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
  readonly reported: readonly Pick<RawCheck, "name" | "sourceId" | "otherWorkflow">[];
  readonly config: Pick<ChecksConfig, "required" | "ignore" | "scope">;
}

/** The key an entry is kept under: a rule of the host and a configured one never replace each other. */
export function requirementKey(spec: RequiredSpec): string {
  return `${spec.byHost === true ? "host" : "config"}:${checkIdentity(spec)}`;
}

/** Whether a result from this producer may satisfy the requirement; see {@link RequiredSpec}. Pure. */
export function acceptsProducer(spec: RequiredSpec, sourceId: string | undefined): boolean {
  // A result with no producer id matches no requirement.
  if (sourceId === undefined) return false;
  if (spec.byHost !== true) return spec.sourceId === sourceId;
  if (spec.sourceId === undefined) return true;
  return sourceId === spec.sourceId || sourceId.startsWith(`${spec.sourceId}:`);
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
    entries.set(requirementKey(spec), spec);
  };
  // The forge names exact checks: an entry is read as a pattern only when the forge says that it is one.
  const fromForge = new Set<string>();
  const addForge = (spec: RequiredSpec): void => {
    fromForge.add(requirementKey(spec));
    add(spec);
  };
  for (const spec of forgeRequired === null ? [] : forgeRequired.value) {
    const { sourceId, byHost } = spec;
    const named = (name: string): RequiredSpec => ({
      ...entry(name, sourceId),
      ...(byHost === true ? { byHost } : {}),
    });
    const matched =
      byHost === true && spec.pattern === true
        ? reported.filter(
            (c) => matchesGlob(spec.name, c.name) && acceptsProducer(spec, c.sourceId),
          )
        : [];
    // A pattern that nothing matches stays as written, so it is seen as missing.
    if (matched.length === 0) addForge(named(spec.name));
    for (const c of matched) addForge(named(c.name));
  }
  for (const spec of config.required) {
    if (!isGlob(spec.name)) {
      add(entry(spec.name, spec.sourceId));
      continue;
    }
    const matching = (sourceOf: (c: (typeof reported)[number]) => string | undefined) =>
      reported.filter(
        (c) =>
          matchesGlob(spec.name, c.name) &&
          (spec.sourceId === undefined || sourceOf(c) === spec.sourceId),
      );
    const counted = matching((c) => c.sourceId);
    // Without a result that counts, the names of withheld ones say what is missing.
    const matched =
      counted.length > 0 ? counted : matching((c) => c.otherWorkflow?.withheldSourceId);
    if (matched.length === 0) add(entry(spec.name, spec.sourceId));
    for (const c of matched) add(entry(c.name, spec.sourceId));
  }
  // Each reported check is required from the producer that reported it.
  if (config.scope === "all") {
    for (const c of reported) add(entry(c.name, c.sourceId ?? c.otherWorkflow?.withheldSourceId));
  }

  const ignored = (spec: RequiredSpec): boolean =>
    config.ignore.includes(spec.name) || matchesAny(config.ignore, spec.name);
  const kept = [...entries.values()].filter(
    (spec) => fromForge.has(requirementKey(spec)) || !ignored(spec),
  );
  return { ok: true, value: { entries: kept.sort(byNameOrder) } };
}
