import { isSecretName } from "./declarations.js";
import { Secret } from "./secret.js";
import { SecretError } from "./types.js";

/** `${secret:NAME}` anywhere in a configuration string. */
const REFERENCE = /\$\{secret:([^}]*)\}/gu;

/** A use of a declared secret found in the configuration. */
export interface SecretReference {
  /** The referenced name. */
  readonly name: string;
  /** Where it is used, as a dotted configuration path such as `forges.main.token`. */
  readonly path: string;
}

/** A string value found in the configuration, with its dotted path. */
export interface ConfigString {
  readonly path: string;
  readonly value: string;
}

/** The names referenced by `${secret:NAME}` in one string, in order, with repeats. Malformed names are returned as written. */
export function referencedNames(text: string): string[] {
  return [...text.matchAll(REFERENCE)].map((match) => (match[1] ?? "").trim());
}

/** True when the string contains at least one `${secret:...}` reference. */
export function hasSecretReference(text: string): boolean {
  return referencedNames(text).length > 0;
}

/** Removes every reference from a string, leaving only what was written literally. */
export function stripSecretReferences(text: string): string {
  return text.replace(REFERENCE, "");
}

function joinPath(parent: string, key: string): string {
  return parent === "" ? key : `${parent}.${key}`;
}

/**
 * Lists every string value in a parsed configuration with its dotted path.
 * Arrays use the index as a path segment. Pure: the configuration is data.
 */
export function collectConfigStrings(config: unknown, path = ""): ConfigString[] {
  if (typeof config === "string") return [{ path, value: config }];
  if (Array.isArray(config)) {
    return config.flatMap((item, index) =>
      collectConfigStrings(item, joinPath(path, String(index))),
    );
  }
  if (typeof config === "object" && config !== null) {
    return Object.entries(config).flatMap(([key, value]) =>
      collectConfigStrings(value, joinPath(path, key)),
    );
  }
  return [];
}

/** Lists every `${secret:NAME}` reference in a set of configuration strings. */
export function collectSecretReferences(strings: readonly ConfigString[]): SecretReference[] {
  return strings.flatMap(({ path, value }) =>
    referencedNames(value).map((name) => ({ name, path })),
  );
}

/**
 * Replaces each `${secret:NAME}` in a configuration string with the resolved
 * value and returns the whole result as a {@link Secret}: a string that
 * contains a secret is a secret (a database URL with a password in it).
 *
 * Invariant: the expanded text exists only inside the returned `Secret`.
 * The `lookup` is normally `(name) => resolver.get(name)`.
 *
 * @throws {SecretError} `invalid` when a reference has a malformed name; whatever `lookup` throws otherwise.
 */
export async function expandSecretReferences(
  text: string,
  lookup: (name: string) => Promise<Secret>,
): Promise<Secret> {
  const values = new Map<string, string>();
  for (const name of new Set(referencedNames(text))) {
    if (!isSecretName(name)) {
      throw new SecretError("invalid", "a ${secret:NAME} reference has a malformed name");
    }
    values.set(name, (await lookup(name)).reveal());
  }
  return new Secret(text.replace(REFERENCE, (_whole, raw: string) => values.get(raw.trim()) ?? ""));
}
