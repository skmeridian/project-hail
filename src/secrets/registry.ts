import { SECRET_PLACEHOLDER } from "./secret.js";

/** Values shorter than this are not registered: replacing every `ab` in a log would destroy the log, not protect it. */
export const MIN_REGISTERED_LENGTH = 6;

/** A line of a multi-line value (a PEM body line) is registered on its own from this length. */
const MIN_LINE_LENGTH = 20;

/**
 * Remembers resolved secret values and removes them from text.
 *
 * Pattern-based redaction (`src/util/redact`) catches credentials by shape.
 * This catches them by identity: whatever a provider returned is removed from
 * logs, transcripts and outbound text even when it has no recognisable shape.
 *
 * Invariants: values are held in memory only; `scrub` output never contains a
 * registered value, its base64 or base64url form, or its URL-encoded form;
 * `scrub(scrub(x)) === scrub(x)`.
 */
export class SecretValueRegistry {
  /** Longest first, so a value that contains another is replaced whole. */
  private needles: string[] = [];
  private readonly known = new Set<string>();

  /**
   * Registers one resolved value, with the encodings it is commonly sent in.
   * Pass this method (bound) as the resolver's `onResolved` callback.
   */
  register = (value: string): void => {
    const candidates = new Set<string>();
    const add = (text: string, min: number): void => {
      if (text.length >= min) candidates.add(text);
    };
    add(value, MIN_REGISTERED_LENGTH);
    const trimmed = value.trim();
    add(trimmed, MIN_REGISTERED_LENGTH);
    if (trimmed.length >= MIN_REGISTERED_LENGTH) {
      const bytes = Buffer.from(trimmed, "utf8");
      add(bytes.toString("base64"), MIN_REGISTERED_LENGTH);
      add(bytes.toString("base64").replace(/=+$/u, ""), MIN_REGISTERED_LENGTH);
      add(bytes.toString("base64url"), MIN_REGISTERED_LENGTH);
      add(encodeURIComponent(trimmed), MIN_REGISTERED_LENGTH);
    }
    const lines = trimmed.split(/\r?\n/u);
    if (lines.length > 1) {
      for (const line of lines) {
        // A PEM boundary line is public text; hiding it would only hide what kind of thing was redacted.
        if (!line.startsWith("-----")) add(line.trim(), MIN_LINE_LENGTH);
      }
    }
    let changed = false;
    for (const candidate of candidates) {
      if (candidate === SECRET_PLACEHOLDER || this.known.has(candidate)) continue;
      this.known.add(candidate);
      changed = true;
    }
    if (changed) this.needles = [...this.known].sort((a, b) => b.length - a.length);
  };

  /** How many distinct strings are being removed. Exposed for tests and diagnostics; never the strings. */
  get size(): number {
    return this.needles.length;
  }

  /** Replaces every registered value in `text` with the secret placeholder. */
  scrub(text: string): string {
    let out = text;
    for (const needle of this.needles) {
      if (out.includes(needle)) out = out.split(needle).join(SECRET_PLACEHOLDER);
    }
    return out;
  }
}
