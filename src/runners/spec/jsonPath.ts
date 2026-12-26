/**
 * The small path language adapter specs use to read fields out of a CLI's
 * JSON events. A path is dotted keys and array indexes (`message.usage.input_tokens`,
 * `content.0.text`); `a|b` tries alternatives left to right; a leading `!`
 * negates a boolean (an absent field negates to true); `a=text` says whether
 * the field has that value, and an absent field says nothing. Lookups only read own properties, so a hostile event
 * cannot reach a prototype.
 */

/** A JSON scalar a rule can compare an event field against. */
export type Scalar = string | number | boolean | null;

function step(value: unknown, key: string): unknown {
  if (Array.isArray(value)) {
    return /^(?:0|[1-9][0-9]*)$/u.test(key) ? (value as unknown[])[Number(key)] : undefined;
  }
  if (typeof value !== "object" || value === null) return undefined;
  return Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined;
}

function readOne(root: unknown, path: string): unknown {
  if (path === "" || path === ".") return root;
  let value = root;
  for (const key of path.split(".")) {
    value = step(value, key);
    if (value === undefined) return undefined;
  }
  return value;
}

/**
 * Reads a path from a parsed JSON value. Returns `undefined` when nothing is
 * there; a present `null` counts as absent for alternatives, so `a|b` falls
 * through to `b`.
 */
export function readPath(root: unknown, path: string): unknown {
  for (const alternative of path.split("|")) {
    const equals = alternative.indexOf("=");
    if (equals > 0) {
      const actual = readOne(root, alternative.slice(0, equals)) ?? null;
      if (actual === null) continue;
      return actual === alternative.slice(equals + 1);
    }
    const negate = alternative.startsWith("!");
    const value = readOne(root, negate ? alternative.slice(1) : alternative);
    if (negate) return value !== true;
    if (value === undefined || value === null) continue;
    return value;
  }
  return undefined;
}

/**
 * Reads a path, or several separated by commas as one object: `item.server,
 * item.tool` gives `{ server, tool }`, without those that are absent.
 */
export function readFields(root: unknown, paths: string): unknown {
  const parts = paths.split(",").map((part) => part.trim());
  if (parts.length === 1) return readPath(root, paths);
  const found = parts
    .map((part) => [part.slice(part.lastIndexOf(".") + 1), readPath(root, part)] as const)
    .filter(([, value]) => value !== undefined);
  return found.length === 0 ? undefined : Object.fromEntries(found);
}

/**
 * True when every condition holds: the field at each path equals the expected
 * scalar, or one of the expected scalars. An empty condition set matches.
 */
export function matchesConditions(
  root: unknown,
  conditions: Readonly<Record<string, Scalar | readonly Scalar[]>>,
): boolean {
  return Object.entries(conditions).every(([path, expected]) => {
    const actual = readPath(root, path) ?? null;
    return Array.isArray(expected)
      ? (expected as readonly Scalar[]).includes(actual as Scalar)
      : actual === expected;
  });
}

/** Renders a field as text: strings as they are, other JSON compactly. Never throws. */
export function asText(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value);
  } catch {
    return undefined;
  }
}

/**
 * Reads a count. `a + b` adds several paths up, for a CLI that reports the
 * parts of one figure (uncached and cached input, say) on their own. A part
 * that is absent adds nothing; `undefined` when every part is.
 */
export function readCount(root: unknown, path: string): number | undefined {
  const parts = path
    .split("+")
    .map((part) => asCount(readPath(root, part.trim())))
    .filter((part) => part !== undefined);
  return parts.length === 0 ? undefined : parts.reduce((sum, part) => sum + part, 0);
}

/** A finite, non-negative number, or `undefined`. Usage figures are never guessed from other types. */
export function asCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}
