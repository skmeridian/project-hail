/**
 * What a database error says about the statement that raised it.
 *
 * - `unreachable`: the server was never reached, so the statement did not run.
 *   Sending it again is always safe.
 * - `ambiguous`: the connection broke at a point where the statement may or
 *   may not have been applied. Sending it again is safe only when a replay
 *   cannot apply the change twice.
 * - `other`: not a connection problem (a constraint, a syntax error, a bug).
 *   Never retried.
 */
export type DbErrorClass = "unreachable" | "ambiguous" | "other";

/** Network and SQLSTATE codes that mean the server never received the statement. */
const UNREACHABLE_CODES: ReadonlySet<string> = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "08001", // the client could not establish the connection
  "08004", // the server rejected the connection
  "53300", // too many connections
  "57P03", // the server is starting up or shutting down
]);

/** Codes raised when an established connection dies; the statement's fate is unknown. */
const AMBIGUOUS_CODES: ReadonlySet<string> = new Set([
  "ECONNRESET",
  "EPIPE",
  "ETIMEDOUT",
  "08000",
  "08003",
  "08006",
  "08007",
  "57P01", // the server closed the session on an administrator's command
  "57P02", // the server crashed
]);

/**
 * Messages of driver errors that carry no code. Matching text is the last
 * resort, used only for these known driver messages after the typed checks.
 */
const UNREACHABLE_MESSAGES: readonly string[] = ["timeout exceeded when trying to connect"];
const AMBIGUOUS_MESSAGES: readonly string[] = [
  "connection terminated",
  "client has encountered a connection error",
  "connection ended unexpectedly",
];

function codeOf(err: object): string | undefined {
  const code = (err as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

/**
 * Classifies a thrown value from the database driver. The decision is made
 * from the error's code first; message text is consulted only for the few
 * driver errors that have no code. Anything unrecognised is `other`, so an
 * unknown failure is never retried by accident.
 */
export function classifyDbError(err: unknown): DbErrorClass {
  if (typeof err !== "object" || err === null) return "other";

  const code = codeOf(err);
  if (code !== undefined) {
    if (UNREACHABLE_CODES.has(code)) return "unreachable";
    if (AMBIGUOUS_CODES.has(code)) return "ambiguous";
  }

  // A failed connect to a host with several addresses arrives as one
  // AggregateError; it is as bad as its worst member.
  const nested = (err as { errors?: unknown }).errors;
  if (Array.isArray(nested) && nested.length > 0) {
    const classes = nested.map((inner) => classifyDbError(inner));
    if (classes.includes("ambiguous")) return "ambiguous";
    if (classes.every((inner) => inner === "unreachable")) return "unreachable";
    return "other";
  }

  if (code !== undefined) return "other";

  const message = (err as { message?: unknown }).message;
  if (typeof message !== "string") return "other";
  const text = message.toLowerCase();
  if (UNREACHABLE_MESSAGES.some((needle) => text.includes(needle))) return "unreachable";
  if (AMBIGUOUS_MESSAGES.some((needle) => text.includes(needle))) return "ambiguous";
  return "other";
}

/**
 * True for a unique-constraint violation (SQLSTATE 23505), optionally only
 * for one named index. The queue relies on this to tell "another claimer won
 * the thread" and "a queued twin holds the key" apart from real failures.
 */
export function isUniqueViolation(err: unknown, constraint?: string): boolean {
  if (typeof err !== "object" || err === null) return false;
  if (codeOf(err) !== "23505") return false;
  if (constraint === undefined) return true;
  return (err as { constraint?: unknown }).constraint === constraint;
}
