/**
 * Placeholder expansion for adapter specs. A placeholder is `{name}` or
 * `{name:argument}` with a lowercase name; any other brace text (JSON, globs)
 * is literal. Expansion substitutes whole values into single argv elements
 * and never re-scans its own output, so a prompt or a model id that contains
 * braces cannot inject a second placeholder or a second argument.
 */

const PLACEHOLDER = /\{([a-z_]+)(?::([^{}]*))?\}/gu;

/** Placeholders an argument template may use. `profile`, `auth` and `option:<name>` splice in a list and must stand alone. */
export const PLACEHOLDER_NAMES = [
  "model",
  "effort",
  "cwd",
  "scratch",
  "prompt",
  "prompt_file",
  "file",
  "profile",
  "auth",
  "option",
] as const;

/** One placeholder occurrence in a template. */
export interface PlaceholderUse {
  readonly name: string;
  readonly argument: string | undefined;
}

/** Lists the placeholders a template uses, in order. Used to validate a spec before any run. */
export function placeholdersIn(template: string): PlaceholderUse[] {
  return [...template.matchAll(PLACEHOLDER)].map((match) => ({
    name: match[1] ?? "",
    argument: match[2],
  }));
}

/**
 * Resolves one placeholder. Returns `undefined` when the value is not set for
 * this run (no model configured, say), which drops the whole argument group.
 */
export type PlaceholderResolver = (use: PlaceholderUse) => string | undefined;

/**
 * Expands one template. Returns `undefined` when any placeholder in it has no
 * value, so the caller can drop the group instead of passing a half-built flag.
 */
export function expandTemplate(template: string, resolve: PlaceholderResolver): string | undefined {
  let missing = false;
  const text = template.replace(PLACEHOLDER, (_all, name: string, argument?: string) => {
    const value = resolve({ name, argument });
    if (value === undefined) missing = true;
    return value ?? "";
  });
  return missing ? undefined : text;
}

/**
 * True when a scratch-relative path stays inside the scratch directory: not
 * absolute, no drive letter, no `..` segment, no empty or reserved segment.
 * Checked on the spec, before any file is written.
 */
export function isConfinedRelativePath(path: string): boolean {
  if (path === "" || /^[\\/]/u.test(path) || /^[A-Za-z]:/u.test(path)) return false;
  return path.split(/[\\/]/u).every((part) => part !== "" && part !== "." && part !== "..");
}
