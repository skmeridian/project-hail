/**
 * Secret detection and redaction for logs, transcripts and outbound text.
 * Detection is by shape, so it is deliberately generous: redacting something
 * harmless costs little, leaking a credential does not.
 */

/** The shape that identified a secret. `unreadable`: the text could not be searched, so all of it counts as one. */
export type SecretKind =
  | "private-key"
  | "token"
  | "jwt"
  | "authorization"
  | "url-credentials"
  | "assigned-secret"
  | "unreadable";

/** A secret found in a text, as a half-open range of UTF-16 offsets. */
export interface SecretSpan {
  readonly kind: SecretKind;
  /** Offset of the first character of the secret. */
  readonly start: number;
  /** Offset one past the last character of the secret. */
  readonly end: number;
}

interface Pattern {
  readonly kind: SecretKind;
  /** Global regex. With `prefixed`, group 1 is kept context and group 2 the secret. */
  readonly re: RegExp;
  readonly prefixed: boolean;
  /** Group 1 is the start of the secret and lies right before the match. */
  readonly looksBack?: true;
}

/*
 * Every repeat that can start at many places of one long run has an upper
 * bound. Without it a hostile text (a comment, a build log) costs time that
 * grows with the square of its length and stalls the worker.
 */
const PATTERNS: readonly Pattern[] = [
  {
    kind: "private-key",
    re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/gu,
    prefixed: false,
  },
  {
    // Well-known prefixes of code-host, cloud and model-vendor credentials.
    kind: "token",
    re: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|gl(?:pat|dt|rt|cbt|ptt|soat)-[A-Za-z0-9_.-]{20,}|sk-[A-Za-z0-9_-]{20,}|xox[abeprs]-[A-Za-z0-9-]{10,}|A(?:KIA|SIA)[0-9A-Z]{16}|ATATT[A-Za-z0-9_=-]{20,}|ATBB[A-Za-z0-9_=-]{20,}|AIza[0-9A-Za-z_-]{30,}|npm_[A-Za-z0-9]{30,})/gu,
    prefixed: false,
  },
  {
    // The header may be long (a certificate chain), so its length has no limit. What keeps this
    // linear: it starts at the first dot and reads the one run before it backwards. That repeat
    // stays lazy: a greedy one makes the regex engine throw on a run of millions of characters.
    kind: "jwt",
    re: /\.(?<=\b(eyJ[A-Za-z0-9_-]{8,}?)\.)[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/gu,
    prefixed: false,
    looksBack: true,
  },
  {
    kind: "authorization",
    re: /(\bauthorization["']?\s*[:=]\s*["']?(?:bearer|basic|token)\s+)([A-Za-z0-9._~+/=-]{8,})/giu,
    prefixed: true,
  },
  {
    kind: "url-credentials",
    re: /(\b[a-z][a-z0-9+.-]{0,30}:\/\/[^\s/:@]*:)([^\s/@]+)(?=@)/giu,
    prefixed: true,
  },
  {
    // A long opaque value assigned to a name that says it is a credential.
    kind: "assigned-secret",
    re: /((?:key|secret|token|password|passwd|pwd|credential)[A-Za-z0-9_]{0,64}["']?\s*[:=]\s*["']?)([A-Za-z0-9+/_=-]{20,})/giu,
    prefixed: true,
  },
];

const PLACEHOLDER_START = "[REDACTED:";

/** True for a value with enough variety to be a random credential, not a word. */
function looksOpaque(value: string): boolean {
  return /[0-9]/u.test(value) && /[A-Za-z]/u.test(value);
}

/**
 * Finds secret-shaped substrings: private key blocks, tokens with well-known
 * prefixes, JWTs, `Authorization` header values, passwords embedded in URLs,
 * and long opaque values assigned to names such as `token` or `password`.
 *
 * Spans are sorted, do not overlap, and never cover an existing
 * `[REDACTED:...]` placeholder, which keeps {@link redact} idempotent.
 *
 * Never throws: the regex engine gives up on a match of several million
 * characters, and such a text is one `unreadable` span as a whole.
 */
export function findSecrets(text: string): SecretSpan[] {
  try {
    return search(text);
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return [{ kind: "unreadable", start: 0, end: text.length }];
  }
}

function search(text: string): SecretSpan[] {
  const spans: SecretSpan[] = [];
  for (const pattern of PATTERNS) {
    for (const match of text.matchAll(pattern.re)) {
      const prefix = pattern.prefixed ? (match[1] ?? "") : "";
      const secret = pattern.prefixed ? (match[2] ?? "") : match[0];
      if (secret === "" || secret.startsWith(PLACEHOLDER_START)) continue;
      if (pattern.kind === "assigned-secret" && !looksOpaque(secret)) continue;
      const start = match.index + prefix.length;
      const before = pattern.looksBack === true ? (match[1] ?? "").length : 0;
      spans.push({ kind: pattern.kind, start: start - before, end: start + secret.length });
    }
  }
  spans.sort((a, b) => a.start - b.start || b.end - a.end);
  const merged: SecretSpan[] = [];
  for (const span of spans) {
    const last = merged.at(-1);
    if (last === undefined || span.start >= last.end) {
      merged.push(span);
    } else if (span.end > last.end) {
      merged[merged.length - 1] = { kind: last.kind, start: last.start, end: span.end };
    }
  }
  return merged;
}

/**
 * Replaces every secret found by {@link findSecrets} with
 * `[REDACTED:<kind>]`. Surrounding context (the header name, the URL host,
 * the setting name) is kept so the line stays useful.
 *
 * Invariant: `redact(redact(text)) === redact(text)`.
 */
export function redact(text: string): string {
  const spans = findSecrets(text);
  if (spans.length === 0) return text;
  let out = "";
  let at = 0;
  for (const span of spans) {
    out += `${text.slice(at, span.start)}${PLACEHOLDER_START}${span.kind}]`;
    at = span.end;
  }
  return out + text.slice(at);
}

/**
 * True when a single value looks like an inline credential: it contains a
 * known secret shape, or it is one unbroken run of at least 32 base64/URL-safe
 * characters mixing digits, lower-case and upper-case letters.
 *
 * Used to refuse secrets written directly into configuration, where only a
 * reference (an environment variable name or a file path) is allowed. A plain
 * lower-case hex digest such as a commit SHA is not flagged.
 */
export function looksLikeSecret(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed === "") return false;
  if (findSecrets(trimmed).length > 0) return true;
  return (
    /^[A-Za-z0-9+/_=-]{32,}$/u.test(trimmed) &&
    /[0-9]/u.test(trimmed) &&
    /[a-z]/u.test(trimmed) &&
    /[A-Z]/u.test(trimmed)
  );
}
