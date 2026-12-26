/** The manifest behind `npm`, `pnpm`, `yarn` and `bun` in the root of a repository. */
export const ROOT_MANIFEST = "package.json";

/**
 * The fields that say nothing about what CI runs. A changed dependency is the
 * matter of the rules about dependencies.
 */
const SAYS_NOTHING = new Set([
  ...["dependencies", "devDependencies", "optionalDependencies"],
  ...["peerDependencies", "peerDependenciesMeta"],
  ...["name", "version", "description", "keywords", "homepage", "bugs", "repository"],
  ...["license", "author", "contributors", "maintainers", "funding"],
]);

function parsed(text: string | null): Readonly<Record<string, unknown>> | null {
  try {
    const value: unknown = JSON.parse(text ?? "");
    const isObject = typeof value === "object" && value !== null && !Array.isArray(value);
    return isObject ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * Whether a change of a `package.json` can change what CI runs. Pure.
 *
 * Invariant: yes, unless only fields differ that are known to say nothing
 * about it. So `scripts`, `packageManager`, `config`, `overrides`, the own
 * section of a package manager and every unknown field count, and so does a
 * file that is new, gone or cannot be parsed.
 */
export function manifestChangesCi(before: string | null, after: string | null): boolean {
  const [one, other] = [parsed(before), parsed(after)];
  if (one === null || other === null) return true;
  return [...new Set([...Object.keys(one), ...Object.keys(other)])].some(
    (field) =>
      !SAYS_NOTHING.has(field) && JSON.stringify(one[field]) !== JSON.stringify(other[field]),
  );
}
