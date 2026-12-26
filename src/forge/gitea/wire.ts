import { HostError } from "../types.js";
import { isFullCommitId } from "../../util/commitId.js";

/** A JSON object as it arrives from the forge: nothing about it is trusted yet. */
export type Wire = Readonly<Record<string, unknown>>;

/**
 * The error for a response that is not what the API reference describes.
 * Reads throw it rather than fill a gap with a default, so a caller that does
 * not handle it fails closed.
 */
export function unexpected(what: string): HostError {
  return new HostError("validation", `unexpected response from the forge: ${what}`);
}

/** True for a non-null, non-array object. */
export function isWire(value: unknown): value is Wire {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The value as an object, or a `validation` error naming what was expected. */
export function asWire(value: unknown, what: string): Wire {
  if (!isWire(value)) throw unexpected(`${what} is not an object`);
  return value;
}

/** A required string field. */
export function str(wire: Wire, key: string, what: string): string {
  const value = wire[key];
  if (typeof value !== "string") throw unexpected(`${what}.${key} is not a string`);
  return value;
}

/** An optional string field; null, absent and non-string all read as undefined. */
export function optStr(wire: Wire, key: string): string | undefined {
  const value = wire[key];
  return typeof value === "string" ? value : undefined;
}

/** A text field where the forge sends null or omits the key for "empty". */
export function text(wire: Wire, key: string): string {
  return optStr(wire, key) ?? "";
}

/** A required integer field. */
export function int(wire: Wire, key: string, what: string): number {
  const value = wire[key];
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw unexpected(`${what}.${key} is not an integer`);
  }
  return value;
}

/** An optional integer field. */
export function optInt(wire: Wire, key: string): number | undefined {
  const value = wire[key];
  return typeof value === "number" && Number.isSafeInteger(value) ? value : undefined;
}

/** An optional boolean field; anything but a real boolean reads as undefined. */
export function optBool(wire: Wire, key: string): boolean | undefined {
  const value = wire[key];
  return typeof value === "boolean" ? value : undefined;
}

/** An optional nested object. */
export function optWire(wire: Wire, key: string): Wire | undefined {
  const value = wire[key];
  return isWire(value) ? value : undefined;
}

/** A required nested object. */
export function child(wire: Wire, key: string, what: string): Wire {
  return asWire(wire[key], `${what}.${key}`);
}

/** An array field; null and absent read as empty, anything else is an error. */
export function list(wire: Wire, key: string, what: string): readonly unknown[] {
  const value = wire[key];
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw unexpected(`${what}.${key} is not an array`);
  return value as readonly unknown[];
}

/** A full commit id in lower case, or a `validation` error: a verdict must never bind to something that is not one. */
export function sha(value: unknown, what: string): string {
  if (typeof value !== "string" || !isFullCommitId(value.toLowerCase())) {
    throw unexpected(`${what} is not a commit id`);
  }
  return value.toLowerCase();
}

/** A commit id when the value is one, otherwise undefined. */
export function optSha(value: unknown): string | undefined {
  return typeof value === "string" && isFullCommitId(value.toLowerCase())
    ? value.toLowerCase()
    : undefined;
}
