import { z } from "zod";
import { tryParseDuration } from "../../util/duration.js";
import { isHostProgram } from "../../util/programPath.js";
import { looksLikeSecret } from "../../util/redact.js";
import { isValidForgeId } from "../../util/threadKey.js";

/**
 * Building blocks shared by every configuration section.
 *
 * Two rules hold for all of them. Objects are strict, so an unknown key is an
 * error with its path rather than a silently ignored typo. And nothing here
 * transforms a value: what the schema accepts is what the loader returns, so
 * the exported JSON Schema describes the file exactly.
 */

/** A non-empty string with no surrounding whitespace. */
export const text = z
  .string()
  .min(1)
  .refine((value) => value === value.trim(), "must not start or end with whitespace");

/**
 * A duration such as `90s`, `5m` or `2h`. The form is the one
 * `src/util/duration.ts` parses, so a typo stops loading instead of becoming a
 * different wait.
 */
export const duration = z
  .string()
  .regex(/^[1-9][0-9]*(ms|s|m|h|d)$/u, {
    message: 'must be a duration such as "90s", "5m" or "2h"',
    abort: true,
  })
  .refine((value) => tryParseDuration(value) !== null, "duration is too large");

const SIZE_UNITS: Readonly<Record<string, number>> = {
  B: 1,
  KB: 1024,
  MB: 1024 ** 2,
  GB: 1024 ** 3,
  TB: 1024 ** 4,
};
const SIZE_RE = /^([1-9][0-9]*)(B|KB|MB|GB|TB)$/u;

/**
 * Parses a size such as `512MB` or `20GB` into bytes, or returns `null` when
 * the text is not a size. Units are binary multiples (1 KB = 1024 B). Strict
 * for the same reason durations are: a disk budget must never be guessed.
 */
export function tryParseSize(value: string): number | null {
  const match = SIZE_RE.exec(value);
  if (match === null) return null;
  const unit = SIZE_UNITS[match[2] ?? ""];
  if (unit === undefined) return null;
  const bytes = Number(match[1]) * unit;
  return Number.isSafeInteger(bytes) ? bytes : null;
}

/** A size such as `512MB` or `20GB`; see {@link tryParseSize}. */
export const size = z
  .string()
  .regex(SIZE_RE, { message: 'must be a size such as "512MB" or "20GB"', abort: true })
  .refine((value) => tryParseSize(value) !== null, "size is too large");

/** An id for an agent or a reviewer: lowercase letters, digits and `-`. */
export const id = z
  .string()
  .regex(
    /^[a-z][a-z0-9-]{0,62}$/u,
    "must be lowercase letters, digits and '-', starting with a letter",
  );

/** A forge instance id. It becomes the `@<forgeId>` suffix of thread keys, hence the narrow alphabet. */
export const forgeId = z
  .string()
  .max(63)
  .refine(
    isValidForgeId,
    "must be letters, digits, '.', '_' and '-', starting with a letter or digit",
  );

/** The name of an environment variable. Configuration names variables; it never holds their values. */
export const envName = z
  .string()
  .regex(/^[A-Za-z_][A-Za-z0-9_]*$/u, "must be the name of an environment variable");

const SECRET_REF_RE =
  /^(?:\$\{env:[A-Za-z_][A-Za-z0-9_]*\}|\$\{secret:[A-Za-z][A-Za-z0-9_.-]{0,63}\}|file:.+)$/u;

/**
 * A reference to a secret: `${secret:NAME}` (an entry of the `secrets:`
 * section, the preferred form), `${env:NAME}` or `file:<path>`. A secret is
 * never written into configuration itself, so a config file can be
 * committed, logged and attached to a bug report.
 */
export const secretRef = z
  .string()
  .regex(SECRET_REF_RE, "must be a secret reference: ${secret:NAME}, ${env:NAME} or file:<path>");

/** Where a secret reference points. */
export type SecretRef =
  | { readonly source: "secret"; readonly name: string }
  | { readonly source: "env"; readonly name: string }
  | { readonly source: "file"; readonly path: string };

/**
 * Splits a secret reference into its source and target, or returns `null`
 * for anything else. It only parses: resolving the declared secret, or
 * reading the variable or the file, is the caller's job at the moment the
 * secret is needed.
 */
export function parseSecretRef(value: string): SecretRef | null {
  if (!SECRET_REF_RE.test(value)) return null;
  if (value.startsWith("file:")) return { source: "file", path: value.slice("file:".length) };
  if (value.startsWith("${secret:")) {
    return { source: "secret", name: value.slice("${secret:".length, -1) };
  }
  return { source: "env", name: value.slice("${env:".length, -1) };
}

const ACCOUNT_ID_RE =
  /^(?:[0-9]{1,20}|\{?[0-9a-fA-F]{8}-(?:[0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}\}?)$/u;
const ACCOUNT_ID_HELP =
  "must be the account's stable id as a quoted string (digits or a UUID), not a login: a login can be renamed or registered again by someone else. Find the id with the forge's user API or in the sender of a webhook delivery; see docs/authorization.md";

/** The forge's immutable id of an account: digits, or a UUID with or without braces. */
export const accountId = z.string(ACCOUNT_ID_HELP).regex(ACCOUNT_ID_RE, ACCOUNT_ID_HELP);

/**
 * An account that holds trust: its stable id, or `{ id, login }`. The id is
 * what every decision compares. The login is for people reading the file and
 * the logs; it grants nothing, is never resolved to an id, and a login alone
 * is refused.
 */
export const account = z.union(
  [accountId, z.strictObject({ id: accountId, login: text.optional() })],
  {
    error: ACCOUNT_ID_HELP,
  },
);

/** An account entry after resolution: always an id, with the login when one was written. */
export interface AccountEntry {
  readonly id: string;
  readonly login?: string;
}

/** An account entry as written: the id, or the id with an optional login. */
export type AccountInput = string | { readonly id: string; readonly login?: string | undefined };

/** Normalises an account entry as written into `{ id, login? }`. The login is carried, never interpreted. */
export function accountOf(entry: AccountInput): AccountEntry {
  if (typeof entry === "string") return { id: entry };
  return entry.login === undefined ? { id: entry.id } : { id: entry.id, login: entry.login };
}

/** Merges account lists, keeping the first entry per id. Ids compare exactly. */
export function uniqueAccounts(...lists: readonly (readonly AccountInput[])[]): AccountEntry[] {
  const byId = new Map<string, AccountEntry>();
  for (const entry of lists.flat().map(accountOf)) {
    if (!byId.has(entry.id)) byId.set(entry.id, entry);
  }
  return [...byId.values()];
}

/** A path or name pattern (glob). Matching is done by the module that uses it. */
export const glob = text;

/** A list of globs. */
export const globs = z.array(glob);

/** A command as an argument array. It is never joined into a shell command line. */
export const argv = z.array(z.string().min(1)).min(1);

/**
 * A program Hail starts in a checkout without meaning one of the checkout's
 * own files. A full path of either kind of system is accepted here, because a
 * file is not always checked on the machine that uses it.
 */
export const hostProgram = text.refine(
  (value) => isHostProgram(value, "linux") || isHostProgram(value, "win32"),
  "must be a program name on PATH or a full path, not a relative one",
);

/** A command tag such as `bot:fix`: one word, because a tag must open a line of prose. */
export const tag = z.string().regex(/^[^\s`<>]+$/u, "must be one word without whitespace");

/** Query parameter names that carry a credential: `token`, `access_token`, `api-key`, `sig`, `X-Amz-Signature` and the like. */
const CREDENTIAL_PARAM =
  /token|secret|passw|pwd|signature|credential|auth(?!or)|api[-_.]?key|(?:^|[-_.])(?:key|sig|code)(?:$|[-_.])/iu;

/**
 * True when the text is an http(s) URL that carries no credential: no user
 * or password, no query parameter named like a credential, and no query
 * value or fragment shaped like one. A URL in configuration is printed and
 * logged, so a secret must go by reference (a header from `${secret:NAME}`).
 */
export function isCredentialFreeHttpUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return false;
  if (url.username !== "" || url.password !== "") return false;
  for (const [name, parameter] of url.searchParams) {
    if (CREDENTIAL_PARAM.test(name) || looksLikeSecret(parameter)) return false;
  }
  return !looksLikeSecret(url.hash.slice(1));
}

/** An http(s) URL without embedded credentials; see {@link isCredentialFreeHttpUrl}. */
export const httpUrl = z
  .string()
  .refine(
    isCredentialFreeHttpUrl,
    "must be an http(s) URL without credentials: no user or password, and no token, key or signature in the query string; pass a secret by reference instead",
  );

/** A regular expression source, compiled with the `u` flag by its user. */
export const pattern = z
  .string()
  .min(1)
  .refine((value) => {
    try {
      new RegExp(value, "u");
      return true;
    } catch {
      return false;
    }
  }, "must be a valid regular expression");

/** A count of one or more. */
export const positiveInt = z.int().min(1);

/** A count of zero or more. */
export const count = z.int().min(0);

/** A host-run command with a name for logs and notices. */
export const namedCommand = z.strictObject({
  name: text,
  run: argv,
  timeout: duration.default("15m"),
});
