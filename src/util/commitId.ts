/**
 * What a git commit id looks like. The one place that decides it: a
 * repository uses SHA-1 (40 digits) or SHA-256 (64 digits), and a rule for one
 * length alone silently ignores every commit of the other kind.
 *
 * All of it is for lower case; an id is folded before it is compared or stored.
 */

/** Regular expression source of a full id, without anchors. Put it in a group of its own. */
export const FULL_COMMIT_ID = "(?:[0-9a-f]{64}|[0-9a-f]{40})";

/** Regular expression source of an id that may be shortened, to no less than 7 digits. No anchors. */
export const COMMIT_ID = "[0-9a-f]{7,64}";

const FULL = new RegExp(`^${FULL_COMMIT_ID}$`, "u");
const ANY = new RegExp(`^${COMMIT_ID}$`, "u");

/** True for a full lower-case commit id: 40 or 64 hexadecimal digits, nothing between. Pure. */
export function isFullCommitId(text: string): boolean {
  return FULL.test(text);
}

/** True for a lower-case commit id of 7 to 64 hexadecimal digits. It may name no commit, or several. Pure. */
export function isCommitId(text: string): boolean {
  return ANY.test(text);
}
