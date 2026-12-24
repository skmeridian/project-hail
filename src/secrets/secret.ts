import { createHash, timingSafeEqual } from "node:crypto";

/** What a {@link Secret} shows instead of its value, wherever it is printed. */
export const SECRET_PLACEHOLDER = "[REDACTED:secret]";

/** The well-known symbol `util.inspect` and `console.log` look up for a custom rendering. */
const INSPECT = Symbol.for("nodejs.util.inspect.custom");

/**
 * A credential held in memory.
 *
 * Invariant: the value leaves only through {@link Secret.reveal}. String
 * conversion, template strings, concatenation, `JSON.stringify`,
 * `util.inspect`, `console.log` and error messages built from a `Secret` all
 * produce {@link SECRET_PLACEHOLDER}. The value sits in a private field, so it
 * is not an enumerable property, is not copied by spreading, and is not shown
 * by a debugger-style dump of the object's own keys.
 *
 * Call `reveal()` only at the point of use (building one request header,
 * computing one signature) and do not keep the result.
 */
export class Secret {
  readonly #value: string;

  constructor(value: string) {
    this.#value = value;
    Object.freeze(this);
  }

  /** Returns the raw value. The only way out; keep the result out of logs, errors and long-lived state. */
  reveal(): string {
    return this.#value;
  }

  /** True when the value is the empty string. Providers reject empty values, so this is false for a resolved secret. */
  get isEmpty(): boolean {
    return this.#value === "";
  }

  /**
   * Compares two secrets without revealing either and without a timing side
   * channel: both values are hashed first, so the comparison time does not
   * depend on where they differ or on their lengths.
   */
  equals(other: Secret): boolean {
    const a = createHash("sha256").update(this.#value, "utf8").digest();
    const b = createHash("sha256").update(other.#value, "utf8").digest();
    return timingSafeEqual(a, b);
  }

  /** Always the placeholder, so `String(secret)` and template strings cannot leak. */
  toString(): string {
    return SECRET_PLACEHOLDER;
  }

  /** Always the placeholder, so `JSON.stringify` cannot leak. */
  toJSON(): string {
    return SECRET_PLACEHOLDER;
  }

  /** Always the placeholder, so `secret + ""` and other implicit conversions cannot leak. */
  [Symbol.toPrimitive](): string {
    return SECRET_PLACEHOLDER;
  }

  /** Always the placeholder, so `util.inspect` and `console.log` cannot leak. */
  [INSPECT](): string {
    return SECRET_PLACEHOLDER;
  }
}
