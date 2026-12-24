/**
 * Thread keys identify one pull request (or issue) across the whole system:
 * in the job queue, in log events and in stored state. The format is a stable
 * contract: `owner/name#123`.
 */

/** A parsed thread key. */
export interface ThreadRef {
  /** Repository as `owner/name`. */
  readonly repo: string;
  /** Pull request or issue number; a positive integer. */
  readonly number: number;
}

// One owner segment, one name segment, then a number without sign or leading zero.
// Segments may contain anything except whitespace, `/` and `#`.
const THREAD_KEY = /^([^\s/#]+\/[^\s/#]+)#([1-9][0-9]*)$/u;
const REPO = /^[^\s/#]+\/[^\s/#]+$/u;

/**
 * Formats a thread key such as `owner/name#123`.
 *
 * @throws {TypeError} if `repo` is not exactly `owner/name` or `number` is not
 * a positive safe integer. A malformed key must never reach the queue.
 */
export function formatThreadKey(repo: string, number: number): string {
  if (!REPO.test(repo)) {
    throw new TypeError(`invalid repository ${JSON.stringify(repo)}: expected "owner/name"`);
  }
  if (!Number.isSafeInteger(number) || number <= 0) {
    throw new TypeError(`invalid thread number ${String(number)}: expected a positive integer`);
  }
  return `${repo}#${String(number)}`;
}

/**
 * Parses a thread key. Parsing is strict: exactly one `/` in the repository
 * part, a positive integer without sign or leading zeros, and no whitespace
 * anywhere. Returns `null` for anything else rather than guessing.
 */
export function parseThreadKey(key: string): ThreadRef | null {
  const match = THREAD_KEY.exec(key);
  if (match === null) return null;
  const repo = match[1];
  const digits = match[2];
  if (repo === undefined || digits === undefined) return null;
  const number = Number(digits);
  if (!Number.isSafeInteger(number)) return null;
  return { repo, number };
}
