/** True for a plain mapping (not an array, not null). */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Layers a repository's overrides over the defaults.
 *
 * Mappings merge key by key, recursively. Everything else (scalars and
 * lists) is replaced whole: a list in an override is the complete list, never
 * an addition. A key in `replaceWhole` is also replaced whole even when it is
 * a mapping, which is what a tagged union such as `consent` needs: fields of
 * one mode must not leak into another.
 *
 * Pure; neither input is modified. Keys that could reach an object's
 * prototype are dropped.
 */
export function mergeOverrides(
  base: unknown,
  override: unknown,
  replaceWhole: ReadonlySet<string> = new Set(),
): unknown {
  if (override === undefined) return base;
  if (!isPlainObject(base) || !isPlainObject(override)) return override;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(base)) {
    if (!isUnsafeKey(key)) out[key] = value;
  }
  for (const [key, value] of Object.entries(override)) {
    if (isUnsafeKey(key)) continue;
    out[key] = replaceWhole.has(key) ? value : mergeOverrides(out[key], value);
  }
  return out;
}

function isUnsafeKey(key: string): boolean {
  return key === "__proto__" || key === "constructor" || key === "prototype";
}

/** True when `value` has something (even `null`) at `path`. Used to say which file section a problem came from. */
export function hasPath(value: unknown, path: readonly PropertyKey[]): boolean {
  let at: unknown = value;
  for (const part of path) {
    if (Array.isArray(at) && typeof part === "number") {
      if (part >= at.length) return false;
      at = at[part];
    } else if (isPlainObject(at) && typeof part === "string") {
      if (!Object.hasOwn(at, part)) return false;
      at = at[part];
    } else {
      return false;
    }
  }
  return true;
}

/** Freezes a value and everything it contains, so a loaded configuration cannot be changed by its users. */
export function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}
