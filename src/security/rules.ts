import { isPlaceholder, shannonEntropy } from "./entropy.js";

/**
 * One secret-detection rule. The id is a stable contract: it appears in
 * findings, notices and allow-lists, so it is never renamed casually.
 */
export interface SecretRule {
  /** Stable lowercase id, such as `private-key`. */
  readonly id: string;
  /** What the rule detects, in words. Never includes matched text. */
  readonly description: string;
  /**
   * Global regex. It is run on whole lines of any length, so it must take time
   * in proportion to the length on every text: no part of any length may be
   * read again for each place at which a match could start.
   */
  readonly pattern: RegExp;
  /** Capture groups that may hold the secret, first defined wins. Empty means the whole match. */
  readonly groups: readonly number[];
  /** Extra test on the captured value; a rule without one accepts every match. */
  readonly accept?: (value: string, match: RegExpMatchArray) => boolean;
}

/** Id of the path-based rule that reports environment files. It has no pattern, so it is not in {@link SECRET_RULES}. */
export const ENV_FILE_RULE_ID = "env-file";

const hasDigit = (value: string): boolean => /[0-9]/u.test(value);
const hasLetter = (value: string): boolean => /[A-Za-z]/u.test(value);

/** Random-looking: mixes letters and digits and has at least `bits` of entropy per character. */
function opaque(bits: number): (value: string) => boolean {
  return (value) =>
    !isPlaceholder(value) && hasDigit(value) && hasLetter(value) && shannonEntropy(value) >= bits;
}

/**
 * A quoted literal is taken as written. An unquoted value (group 3) could be
 * an identifier or an expression, so it must also contain a digit or a hyphen.
 */
function passwordLike(value: string, match: RegExpMatchArray): boolean {
  if (isPlaceholder(value) || shannonEntropy(value) < 2.5) return false;
  return match[3] === undefined || /[0-9-]/u.test(value);
}

const PASSWORD_NAME = String.raw`(?:password|passwd|passphrase|pwd)[A-Za-z0-9_-]{0,40}["']?\s*`;
const UNQUOTED = String.raw`[^\s"'\x60;,.(){}[\]<>$]`;
const UNQUOTED_ASSIGNMENT = String.raw`${PASSWORD_NAME}(?:=>|:=|=|:(?!=))\s*`;

/**
 * A quoted value, or an unquoted one at the end of the line. The second is
 * looked for once, from the end backwards: a search from each name would read
 * the rest of the line every time. The first look back only asks whether there
 * is a name at all, with a repeat (`*?`) that needs no stack: the engine gives
 * up on the second one in a run of millions of characters, and such a run
 * without a name is ordinary data.
 */
const PASSWORD = new RegExp(
  [
    String.raw`${PASSWORD_NAME}(?:=>|:=|[:=])\s*(["'\x60])([^"'\x60\s]{8,})\1`,
    String.raw`$(?<=${UNQUOTED_ASSIGNMENT}${UNQUOTED}*?${UNQUOTED}{8}\s*)(?<=${UNQUOTED_ASSIGNMENT}(${UNQUOTED}{8,})\s*)`,
  ].join("|"),
  "giu",
);

/**
 * The rule table. Token rules match documented provider formats and need no
 * entropy test; the generic rules at the end match by context (a secret-like
 * name, a URL with credentials) and are filtered by entropy and placeholders.
 */
export const SECRET_RULES: readonly SecretRule[] = [
  {
    id: "private-key",
    description: "private key block",
    pattern: /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----/gu,
    groups: [],
  },
  {
    id: "github-token",
    description: "GitHub token",
    pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})/gu,
    groups: [],
  },
  {
    id: "gitlab-token",
    description: "GitLab token",
    pattern: /\bgl(?:pat|dt|rt|cbt|ptt|soat)-[A-Za-z0-9_.-]{20,}/gu,
    groups: [],
  },
  {
    id: "atlassian-token",
    description: "Atlassian or Bitbucket token",
    pattern: /\b(?:ATATT|ATBB|ATCTT)[A-Za-z0-9_=-]{20,}/gu,
    groups: [],
  },
  {
    id: "aws-access-key-id",
    description: "AWS access key id",
    pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/gu,
    groups: [],
  },
  {
    id: "storage-account-key",
    description: "cloud storage or messaging account key in a connection string",
    pattern: /\b(?:AccountKey|SharedAccessKey)=([A-Za-z0-9+/]{40,}={0,2})/gu,
    groups: [1],
  },
  {
    id: "google-api-key",
    description: "Google API key",
    pattern: /\bAIza[0-9A-Za-z_-]{35}/gu,
    groups: [],
  },
  {
    id: "slack-token",
    description: "Slack token",
    pattern: /\bxox[abeprs]-[A-Za-z0-9-]{10,}/gu,
    groups: [],
  },
  {
    id: "npm-token",
    description: "npm access token",
    pattern: /\bnpm_[A-Za-z0-9]{36}/gu,
    groups: [],
  },
  {
    id: "payment-key",
    description: "live payment-provider key",
    pattern: /\b[sr]k_live_[A-Za-z0-9]{20,}/gu,
    groups: [],
  },
  {
    id: "model-api-key",
    description: "model-provider API key",
    pattern: /\bsk-[A-Za-z0-9_-]{20,}/gu,
    groups: [],
    accept: opaque(3),
  },
  {
    id: "jwt",
    description: "JSON Web Token",
    // Starts at the first dot and looks back at the header, so that each run is read once.
    pattern:
      /\.(?<=\beyJ[A-Za-z0-9_-]*?[A-Za-z0-9_-]{8}\.)eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8}/gu,
    groups: [],
  },
  {
    id: "authorization-header",
    description: "credential in an Authorization header",
    pattern:
      /\bauthorization["']?\s*[:=]\s*["']?(?:bearer|basic|token)\s+([A-Za-z0-9._~+/=-]{16,})/giu,
    groups: [1],
    accept: (value) => !isPlaceholder(value) && shannonEntropy(value) >= 3,
  },
  {
    id: "connection-string",
    description: "password embedded in a URL or connection string",
    pattern: /\b[a-z][a-z0-9+.-]{1,30}:\/\/[^\s/:@'"`]{0,80}:([^\s/@'"`]{3,})@/giu,
    groups: [1],
    accept: (value) => !isPlaceholder(value),
  },
  {
    id: "assigned-secret",
    description: "high-entropy value assigned to a secret-like name",
    pattern:
      /(?:secret|token|api[_-]?key|access[_-]?key|private[_-]?key|auth[_-]?key|credential)[A-Za-z0-9_-]{0,40}["']?\s*(?:=>|:=|[:=])\s*["'`]?([A-Za-z0-9+/_=.~-]{16,})/giu,
    groups: [1],
    accept: opaque(3.5),
  },
  {
    id: "assigned-password",
    description: "literal value assigned to a password-like name",
    pattern: PASSWORD,
    groups: [2, 3],
    accept: passwordLike,
  },
];

/** Id of the path-based rule that reports files the configuration forbids, such as `*.pem`. */
export const FORBIDDEN_FILE_RULE_ID = "forbidden-file";

/** Id of the finding for a line that cannot be scanned. It has no pattern, so it is not in {@link SECRET_RULES}. */
export const UNSCANNED_LINE_RULE_ID = "unscanned-line";

/** Every rule id, including those without a pattern. Allow-lists naming any other id are rejected. */
export const SECRET_RULE_IDS: readonly string[] = [
  ...SECRET_RULES.map((rule) => rule.id),
  ENV_FILE_RULE_ID,
  FORBIDDEN_FILE_RULE_ID,
  UNSCANNED_LINE_RULE_ID,
];
