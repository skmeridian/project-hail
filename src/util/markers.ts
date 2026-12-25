/**
 * Hidden markers: single-line HTML comments of the form
 * `<!-- <ns>: <kind> k=v k=v -->` that the host writes into text it posts.
 *
 * Markers are a human-visible mirror and a recovery source, never the state
 * store. Parsing is strict and values are escaped, so text supplied by anyone
 * else cannot terminate a marker early or forge a second one.
 */

/** One parsed marker. */
export interface Marker {
  /** Marker kind, for example `verdict`. */
  readonly kind: string;
  /** Decoded field values by key. Keys are unique within a marker. */
  readonly fields: Readonly<Record<string, string>>;
}

const NAME = String.raw`[a-z][a-z0-9._-]*`;
const NAME_RE = new RegExp(`^${NAME}$`, "u");
// An encoded value: unreserved characters, a few readable delimiters, and
// percent escapes. No whitespace, no quotes, no `<`, `>` or `=`.
const VALUE = String.raw`[A-Za-z0-9._~/:@,%-]*`;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/gu;

function isValidName(name: string): boolean {
  // `--` is not allowed inside an HTML comment, so names may not contain it.
  return NAME_RE.test(name) && !name.includes("--");
}

function assertName(what: string, name: string): void {
  if (!isValidName(name)) {
    throw new TypeError(`invalid marker ${what} ${JSON.stringify(name)}`);
  }
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`);
}

/**
 * Encodes a field value so that it contains no whitespace, quote, `<`, `>`,
 * `=` or `--`. Everything outside a small safe alphabet is percent-encoded as
 * UTF-8, and the second hyphen of any pair is encoded too.
 */
function encodeValue(value: string): string {
  const wellFormed = value.replace(LONE_SURROGATE, "\uFFFD");
  return encodeURIComponent(wellFormed)
    .replace(/[!*'()]/gu, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
    .replace(/%2F/gu, "/")
    .replace(/%3A/gu, ":")
    .replace(/%40/gu, "@")
    .replace(/%2C/gu, ",")
    .replace(/--+/gu, (run) => `-${"%2D".repeat(run.length - 1)}`);
}

function decodeValue(encoded: string): string | null {
  if (encoded.includes("--")) return null;
  try {
    return decodeURIComponent(encoded);
  } catch {
    return null;
  }
}

/**
 * Formats a hidden marker `<!-- <ns>: <kind> k=v ... -->` on one line.
 *
 * Invariant: whatever the field values contain (`-->`, `--`, newlines,
 * quotes, `>`), the result is exactly one marker and {@link parseMarkers}
 * returns the original values.
 *
 * @throws {TypeError} if the namespace, kind or a key does not match
 * `[a-z][a-z0-9._-]*` or contains `--`.
 */
export function formatMarker(
  ns: string,
  kind: string,
  fields: Readonly<Record<string, string>> = {},
): string {
  assertName("namespace", ns);
  assertName("kind", kind);
  const parts = [`<!-- ${ns}: ${kind}`];
  for (const [key, value] of Object.entries(fields)) {
    assertName("key", key);
    parts.push(`${key}=${encodeValue(value)}`);
  }
  parts.push("-->");
  return parts.join(" ");
}

/**
 * Returns every well-formed marker of namespace `ns` in `text`, in order.
 *
 * Parsing is strict: a marker sits on one line, has valid names, unique keys
 * and validly escaped values. Anything else is not a marker and is skipped,
 * never repaired. Accepts both `\n` and `\r\n` text.
 *
 * @throws {TypeError} if `ns` is not a valid namespace.
 */
export function parseMarkers(text: string, ns: string): Marker[] {
  assertName("namespace", ns);
  const marker = new RegExp(
    `<!--[ \\t]*${escapeRegExp(ns)}:[ \\t]+(${NAME})((?:[ \\t]+${NAME}=${VALUE})*)[ \\t]*-->`,
    "gu",
  );
  const pair = new RegExp(`(${NAME})=(${VALUE})`, "gu");
  const found: Marker[] = [];
  for (const match of text.matchAll(marker)) {
    const kind = match[1];
    const rest = match[2] ?? "";
    if (kind === undefined || !isValidName(kind)) continue;
    const fields: Record<string, string> = {};
    let valid = true;
    for (const field of rest.matchAll(pair)) {
      const key = field[1];
      const value = decodeValue(field[2] ?? "");
      if (key === undefined || value === null || !isValidName(key) || Object.hasOwn(fields, key)) {
        valid = false;
        break;
      }
      fields[key] = value;
    }
    if (valid) found.push({ kind, fields });
  }
  return found;
}

/**
 * Returns the first well-formed marker of the given namespace and kind, or
 * `null`. Absence is a value: callers decide what a missing marker means.
 */
export function findMarker(text: string, ns: string, kind: string): Marker | null {
  return parseMarkers(text, ns).find((marker) => marker.kind === kind) ?? null;
}

/**
 * Neutralises HTML comment delimiters in untrusted or model-written text
 * before the host posts it, so the text can never be read back as a marker
 * of any namespace. `<!--` becomes `&lt;!--`, and `-->` and `--!>`, which a
 * browser takes for the same, become `--&gt;` and `--!&gt;`. They render as the
 * original characters.
 */
export function defangMarkers(text: string): string {
  return text.replace(/<!--/gu, "&lt;!--").replace(/--(!?)>/gu, "--$1&gt;");
}
