/**
 * Thread keys identify one pull request (or issue) across the whole system:
 * in the job queue, in log events and in stored state. The format is a stable
 * contract:
 *
 * - `<slug>#<n>` for the installation's default forge, for example
 *   `owner/name#123`;
 * - `<slug>#<n>@<forgeId>` for any other configured forge.
 *
 * A slug is the forge's own repository path and may have more than two
 * segments (`group/sub/project`, `org/project/repo`).
 *
 * Case: a key is compared byte for byte, so the slug in it must be in one
 * canonical spelling. On a forge that compares repository paths without
 * regard to case (every forge supported today), the canonical spelling is
 * lower case: fold with {@link foldRepoSlug} before formatting a key. The
 * forge id and the number are never folded; forge ids are configuration keys
 * and are case-sensitive.
 *
 * Renames: the slug changes when a repository is renamed or transferred. The
 * key then changes too. Continuity is the thread store's job, through the
 * forge's immutable repository id, not something the key can express.
 */

/** How a forge compares repository paths: without regard to case, or exactly. */
export type SlugCase = "insensitive" | "sensitive";

/**
 * Returns the canonical spelling of a slug under a forge's case rule: lower
 * case for `insensitive`, unchanged for `sensitive`.
 *
 * Invariant: two slugs the forge treats as the same repository fold to the
 * same string, so they cannot become two threads with separate verdicts.
 * Folding uses the locale-independent lower-casing, so the result does not
 * depend on the host's locale.
 */
export function foldRepoSlug(slug: string, rule: SlugCase): string {
  return rule === "insensitive" ? slug.toLowerCase() : slug;
}

/** True when two slugs name the same repository under a forge's case rule. */
export function sameRepoSlug(a: string, b: string, rule: SlugCase): boolean {
  return foldRepoSlug(a, rule) === foldRepoSlug(b, rule);
}

/** A parsed thread key. */
export interface ThreadRef {
  /** Repository slug as the forge spells it, for example `owner/name`. */
  readonly repo: string;
  /** Pull request or issue number; a positive integer. */
  readonly number: number;
  /**
   * Forge instance id. Absent means the installation's default forge, so a
   * default-forge key never carries a suffix and stays in its legacy form.
   */
  readonly forgeId?: string;
}

/** An issue key is namespaced separately and follows the immutable repo id. */
export interface IssueThreadRef {
  readonly forgeId: string;
  readonly repoId: string;
  readonly number: number;
}

/** Format the sole issue key representation used by webhook and poll intake. */
export function formatIssueThreadKey(forgeId: string, repoId: string, number: number): string {
  if (!isValidForgeId(forgeId) || repoId.trim() === "" || /[\s#:@]/u.test(repoId)) {
    throw new TypeError("invalid immutable repository id for issue key");
  }
  if (!Number.isSafeInteger(number) || number <= 0) {
    throw new TypeError("invalid issue number");
  }
  return `issue:${forgeId}@${repoId}#${String(number)}`;
}

/** Parse an issue key created by {@link formatIssueThreadKey}. */
export function parseIssueThreadKey(key: string): IssueThreadRef | null {
  const match = /^issue:([A-Za-z0-9][A-Za-z0-9._-]*)@([^\s#:@]+)#([1-9][0-9]*)$/u.exec(key);
  if (match?.[1] === undefined || match[2] === undefined || match[3] === undefined) return null;
  const number = Number(match[3]);
  return Number.isSafeInteger(number) ? { forgeId: match[1], repoId: match[2], number } : null;
}

// Two or more non-empty segments joined by single slashes. A segment may hold
// anything except whitespace, `/`, `#`, `:` and `@`: those characters delimit
// thread keys and dedupe keys.
const SEGMENT = String.raw`[^\s/#:@]+`;
const SLUG = String.raw`${SEGMENT}(?:/${SEGMENT})+`;
const FORGE_ID = String.raw`[A-Za-z0-9][A-Za-z0-9._-]*`;

const SLUG_RE = new RegExp(`^${SLUG}$`, "u");
const FORGE_ID_RE = new RegExp(`^${FORGE_ID}$`, "u");
// A number without sign or leading zero, then an optional forge suffix.
const THREAD_KEY_RE = new RegExp(`^(${SLUG})#([1-9][0-9]*)(?:@(${FORGE_ID}))?$`, "u");

/**
 * True when `slug` is a well-formed repository slug: at least two non-empty
 * segments separated by single `/`, with no whitespace, `#`, `:` or `@`.
 * Those characters are key delimiters, so a slug containing one could forge
 * another thread's key.
 */
export function isValidRepoSlug(slug: string): boolean {
  return SLUG_RE.test(slug);
}

/**
 * True when `id` is a well-formed forge id: ASCII letters, digits, `.`, `_`
 * and `-`, starting with a letter or digit. The narrow alphabet keeps the
 * `@<forgeId>` suffix unambiguous.
 */
export function isValidForgeId(id: string): boolean {
  return FORGE_ID_RE.test(id);
}

/**
 * Formats a thread key such as `owner/name#123` or, when `forgeId` is given,
 * `group/sub/project#7@gitlab-main`. Pass no `forgeId` for the default forge.
 *
 * @throws {TypeError} if the slug, number or forge id is malformed. A
 * malformed key must never reach the queue.
 */
export function formatThreadKey(repo: string, number: number, forgeId?: string): string {
  if (!isValidRepoSlug(repo)) {
    throw new TypeError(
      `invalid repository ${JSON.stringify(repo)}: expected a slug such as "owner/name"`,
    );
  }
  if (!Number.isSafeInteger(number) || number <= 0) {
    throw new TypeError(`invalid thread number ${String(number)}: expected a positive integer`);
  }
  if (forgeId === undefined) return `${repo}#${String(number)}`;
  if (!isValidForgeId(forgeId)) {
    throw new TypeError(`invalid forge id ${JSON.stringify(forgeId)}`);
  }
  return `${repo}#${String(number)}@${forgeId}`;
}

/**
 * Parses a thread key. Parsing is strict: a valid slug, a positive integer
 * without sign or leading zeros, an optional `@<forgeId>` suffix, and no
 * whitespace anywhere. Returns `null` for anything else rather than guessing.
 * `forgeId` is absent from the result for a default-forge key.
 */
export function parseThreadKey(key: string): ThreadRef | null {
  const match = THREAD_KEY_RE.exec(key);
  if (match === null) return null;
  const repo = match[1];
  const digits = match[2];
  const forgeId = match[3];
  if (repo === undefined || digits === undefined) return null;
  const number = Number(digits);
  if (!Number.isSafeInteger(number)) return null;
  return forgeId === undefined ? { repo, number } : { repo, number, forgeId };
}

/**
 * Formats a job dedupe key: `<threadKey>:<kind>[:<discriminator>]`.
 *
 * The thread key part must not contain `:`, so the first `:` always ends it.
 * There is deliberately no inverse function: the concurrency key of a job is
 * its stored thread-key column, and code must never re-derive it by splitting
 * a dedupe key.
 *
 * @param threadKey A thread key, or a repository slug for jobs with no thread.
 * @param kind The job kind, for example `run.fixer`.
 * @param discriminator Event id for discrete events. For state-shaped events
 * pass no event id, so the newest one wins: omit it for a pull request's
 * head, and pass the ref for a push (the newest push to that ref wins).
 * @throws {TypeError} if a part is empty, contains whitespace, or the thread
 * key or kind contains `:`.
 */
export function formatDedupeKey(threadKey: string, kind: string, discriminator?: string): string {
  if (threadKey === "" || (/[\s:]/u.test(threadKey) && parseIssueThreadKey(threadKey) === null)) {
    throw new TypeError(`invalid thread key ${JSON.stringify(threadKey)} for a dedupe key`);
  }
  if (kind === "" || /[\s:]/u.test(kind)) {
    throw new TypeError(`invalid job kind ${JSON.stringify(kind)} for a dedupe key`);
  }
  if (discriminator === undefined) return `${threadKey}:${kind}`;
  if (discriminator === "" || /\s/u.test(discriminator)) {
    throw new TypeError(`invalid dedupe discriminator ${JSON.stringify(discriminator)}`);
  }
  return `${threadKey}:${kind}:${discriminator}`;
}
