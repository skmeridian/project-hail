import { tryParseDuration } from "../util/duration.js";
import { findSecrets } from "../util/redact.js";
import { SecretError } from "./types.js";
import type { SecretDeclaration } from "./types.js";

/** A declared secret name: a letter, then letters, digits, `_`, `.` or `-`; at most 64 characters. */
const NAME = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/u;
const SCHEME = /^[a-z][a-z0-9-]*$/u;
const OBJECT_KEYS: readonly string[] = ["source", "ttl", "command", "pass_env", "timeout"];

/** True when `name` may be used as a declared secret name. */
export function isSecretName(name: string): boolean {
  return NAME.test(name);
}

/**
 * Splits a source URI into its scheme and locator at the first `:`.
 * The scheme is lower-cased; the locator is kept exactly as written, because
 * its meaning (a variable name, a path, a vault path) belongs to the provider.
 * Returns null when the text has no valid scheme.
 */
export function parseSource(source: string): { scheme: string; locator: string } | null {
  const at = source.indexOf(":");
  if (at <= 0) return null;
  const scheme = source.slice(0, at).toLowerCase();
  if (!SCHEME.test(scheme)) return null;
  return { scheme, locator: source.slice(at + 1) };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringArray(value: unknown): readonly string[] | null {
  if (!Array.isArray(value)) return null;
  const items: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") return null;
    items.push(item);
  }
  return items;
}

function parseOne(name: string, raw: unknown, problems: string[]): SecretDeclaration | null {
  const fail = (what: string): null => {
    problems.push(`secrets.${name}: ${what}`);
    return null;
  };
  if (!isSecretName(name)) {
    problems.push(
      "secrets: a name must start with a letter and use only letters, digits, '_', '.' and '-' (at most 64 characters)",
    );
    return null;
  }
  const entry: Record<string, unknown> = typeof raw === "string" ? { source: raw } : {};
  if (typeof raw !== "string") {
    if (!isRecord(raw))
      return fail("must be a source such as env:NAME, or a mapping with a source");
    for (const key of Object.keys(raw)) {
      if (!OBJECT_KEYS.includes(key)) return fail(`unknown key '${key}'`);
    }
    Object.assign(entry, raw);
  }
  const source = entry["source"];
  if (typeof source !== "string" || source.trim() === "") return fail("source is required");
  const parsed = parseSource(source.trim());
  if (parsed === null) {
    // The text is not echoed: a value pasted here by mistake must not reach an error message.
    return fail("source must be a URI such as env:NAME or file:/path (it has no valid scheme)");
  }
  if (findSecrets(parsed.locator).length > 0) {
    return fail("source looks like a secret value; write where the secret lives, not the secret");
  }

  let ttlMs: number | undefined;
  if (entry["ttl"] !== undefined) {
    const ttl = typeof entry["ttl"] === "string" ? tryParseDuration(entry["ttl"]) : null;
    if (ttl === null) return fail("ttl must be a duration such as 5m");
    ttlMs = ttl;
  }
  let timeoutMs: number | undefined;
  if (entry["timeout"] !== undefined) {
    const timeout =
      typeof entry["timeout"] === "string" ? tryParseDuration(entry["timeout"]) : null;
    if (timeout === null) return fail("timeout must be a duration such as 10s");
    timeoutMs = timeout;
  }
  let command: readonly string[] | undefined;
  if (entry["command"] !== undefined) {
    const items = stringArray(entry["command"]);
    if (items === null || items.length === 0 || items[0] === "") {
      return fail("command must be a non-empty array of strings (program, then arguments)");
    }
    command = items;
  }
  let passEnv: readonly string[] | undefined;
  if (entry["pass_env"] !== undefined) {
    const items = stringArray(entry["pass_env"]);
    if (items === null || items.some((item) => !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(item))) {
      return fail("pass_env must be an array of environment variable names");
    }
    passEnv = items;
  }

  const isExec = parsed.scheme === "exec";
  if (isExec && command === undefined) return fail("an exec source needs a command array");
  if (!isExec && (command !== undefined || passEnv !== undefined || timeoutMs !== undefined)) {
    return fail("command, pass_env and timeout apply only to an exec source");
  }
  return {
    name,
    source: source.trim(),
    scheme: parsed.scheme,
    locator: parsed.locator,
    ...(ttlMs === undefined ? {} : { ttlMs }),
    ...(command === undefined ? {} : { command }),
    ...(passEnv === undefined ? {} : { passEnv }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  };
}

/**
 * Validates the `secrets:` section of the configuration: a mapping from a
 * name to either a source URI or `{ source, ttl?, command?, pass_env?, timeout? }`.
 *
 * Invariants: unknown keys are rejected; a source that looks like a secret
 * value is rejected; and no error message echoes what was written as a
 * source, so a credential pasted into the wrong place does not travel on
 * into a log. All problems are reported together in one `invalid` error.
 */
export function parseSecretDeclarations(section: unknown): SecretDeclaration[] {
  if (section === undefined || section === null) return [];
  if (!isRecord(section)) {
    throw new SecretError("invalid", "secrets: must be a mapping from a name to a source");
  }
  const problems: string[] = [];
  const declarations: SecretDeclaration[] = [];
  for (const [name, raw] of Object.entries(section)) {
    const declaration = parseOne(name, raw, problems);
    if (declaration !== null) declarations.push(declaration);
  }
  if (problems.length > 0) throw new SecretError("invalid", problems.join("; "));
  return declarations;
}
