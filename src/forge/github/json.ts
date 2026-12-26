import { HostError } from "../types.js";

/**
 * Narrowing helpers for JSON that arrived from outside the process (a webhook
 * body, an API response). Nothing here trusts a shape: a value is either the
 * type that was asked for or a `HostError("validation")`, so a surprising
 * payload stops the caller instead of flowing on as `undefined`.
 */

/** A JSON object whose members have not been inspected yet. */
export type JsonRecord = Readonly<Record<string, unknown>>;

/** True for a non-null, non-array object. */
export function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Follows a dotted path such as `pull_request.head.sha`. Returns `undefined`
 * as soon as a step is missing or is not an object; never throws.
 */
export function at(value: unknown, path: string): unknown {
  let current: unknown = value;
  for (const key of path.split(".")) {
    if (!isRecord(current)) return undefined;
    current = current[key];
  }
  return current;
}

function fail(what: string, path: string, expected: string): never {
  // The offending value is deliberately not echoed: it is untrusted text.
  throw new HostError("validation", `${what}: expected ${expected} at "${path}"`);
}

/** The string at `path`, or a validation error naming the path (never the value). */
export function reqString(value: unknown, path: string, what: string): string {
  const found = at(value, path);
  return typeof found === "string" ? found : fail(what, path, "a string");
}

/** The string at `path`; `undefined` when it is absent or null; an error for any other type. */
export function optString(value: unknown, path: string, what: string): string | undefined {
  const found = at(value, path);
  if (found === undefined || found === null) return undefined;
  return typeof found === "string" ? found : fail(what, path, "a string or null");
}

/** The safe integer at `path`. Ids and numbers from a forge are never fractional. */
export function reqInt(value: unknown, path: string, what: string): number {
  const found = at(value, path);
  return typeof found === "number" && Number.isSafeInteger(found)
    ? found
    : fail(what, path, "an integer");
}

/** The safe integer at `path`; `undefined` when absent or null. */
export function optInt(value: unknown, path: string, what: string): number | undefined {
  const found = at(value, path);
  if (found === undefined || found === null) return undefined;
  return typeof found === "number" && Number.isSafeInteger(found)
    ? found
    : fail(what, path, "an integer or null");
}

/** The boolean at `path`. */
export function reqBool(value: unknown, path: string, what: string): boolean {
  const found = at(value, path);
  return typeof found === "boolean" ? found : fail(what, path, "a boolean");
}

/** The boolean at `path`; `undefined` when absent or null. */
export function optBool(value: unknown, path: string, what: string): boolean | undefined {
  const found = at(value, path);
  if (found === undefined || found === null) return undefined;
  return typeof found === "boolean" ? found : fail(what, path, "a boolean or null");
}

/** The array at `path`. An absent list is an error, not an empty list. */
export function reqArray(value: unknown, path: string, what: string): readonly unknown[] {
  const found = path === "" ? value : at(value, path);
  return Array.isArray(found) ? (found as readonly unknown[]) : fail(what, path, "an array");
}

/** The object at `path`. */
export function reqRecord(value: unknown, path: string, what: string): JsonRecord {
  const found = path === "" ? value : at(value, path);
  return isRecord(found) ? found : fail(what, path, "an object");
}

const SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;

/** Whether a text is a full commit id, as opposed to an abbreviation or the name of a branch. */
export const isFullSha = (text: string): boolean => SHA_RE.test(text);

/**
 * The commit id at `path`, lower-cased. Only a full SHA-1 or SHA-256 hex id is
 * accepted: commit ids become parts of dedupe keys and expected-head guards,
 * so an abbreviated or decorated value must never pass.
 */
export function reqSha(value: unknown, path: string, what: string): string {
  const found = reqString(value, path, what).toLowerCase();
  return SHA_RE.test(found) ? found : fail(what, path, "a full commit id");
}

/** The commit id at `path`, or `undefined` when absent or null. */
export function optSha(value: unknown, path: string, what: string): string | undefined {
  const found = at(value, path);
  if (found === undefined || found === null) return undefined;
  return reqSha(value, path, what);
}

/**
 * Returns the object without the members whose value is `undefined`, so an
 * optional field is absent rather than present-and-undefined (the compiler
 * runs with `exactOptionalPropertyTypes`).
 */
export function withoutUndefined<T extends object>(fields: {
  [K in keyof T]: T[K] | undefined;
}): T {
  return Object.fromEntries(Object.entries(fields).filter((entry) => entry[1] !== undefined)) as T;
}
