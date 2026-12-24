import { HostError } from "../types.js";

/** A JSON object whose members are not yet checked. */
export type Wire = Readonly<Record<string, unknown>>;

function bad(what: string): HostError {
  return new HostError("validation", `unexpected GitLab response: ${what}`);
}

/**
 * Narrowing helpers for API and webhook JSON. Each throws
 * `HostError("validation")` when the value is not the documented shape, so a
 * surprising answer stops the caller instead of becoming a default.
 */
export function asObject(value: unknown, what: string): Wire {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw bad(`${what} is not an object`);
  }
  return value as Wire;
}

/** The value as an array, or a `validation` error. */
export function asArray(value: unknown, what: string): readonly unknown[] {
  if (!Array.isArray(value)) throw bad(`${what} is not a list`);
  return value as readonly unknown[];
}

/** A required string member. */
export function str(obj: Wire, key: string, what: string): string {
  const value = obj[key];
  if (typeof value !== "string") throw bad(`${what}.${key} is not a string`);
  return value;
}

/** An optional string member; null and absent both read as undefined. */
export function optStr(obj: Wire, key: string): string | undefined {
  const value = obj[key];
  return typeof value === "string" ? value : undefined;
}

/** A required integer member. */
export function int(obj: Wire, key: string, what: string): number {
  const value = obj[key];
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw bad(`${what}.${key} is not an integer`);
  }
  return value;
}

/** An optional integer member. */
export function optInt(obj: Wire, key: string): number | undefined {
  const value = obj[key];
  return typeof value === "number" && Number.isSafeInteger(value) ? value : undefined;
}

/** An optional boolean member. */
export function optBool(obj: Wire, key: string): boolean | undefined {
  const value = obj[key];
  return typeof value === "boolean" ? value : undefined;
}

/** An optional object member; null and absent both read as undefined. */
export function optObject(obj: Wire, key: string): Wire | undefined {
  const value = obj[key];
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Wire)
    : undefined;
}

/** An optional list member; absent reads as an empty list. */
export function list(obj: Wire, key: string): readonly unknown[] {
  const value = obj[key];
  return Array.isArray(value) ? (value as readonly unknown[]) : [];
}
