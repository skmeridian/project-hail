/**
 * Validation of names that end up as `git` arguments. Branch names and commit
 * ids come from the code host and are untrusted: a name that starts with `-`
 * would be read as an option, and a name with `..`, `:` or `^` would be read
 * as a revision expression. Everything here is pure.
 */

import { isFullCommitId } from "../util/commitId.js";

/** True for a full lower-case hex commit id (SHA-1 or SHA-256). Abbreviations are never accepted. */
export function isFullSha(value: string): boolean {
  return isFullCommitId(value);
}

/**
 * True when `name` is safe to use as a branch name in an argument array:
 * the rules of `git check-ref-format`, plus no leading `-`. A name that
 * fails is rejected before any process starts.
 */
export function isSafeBranchName(name: string): boolean {
  if (name.length === 0 || name.length > 255) return false;
  if (name.startsWith("-") || name.startsWith("/") || name.endsWith("/")) return false;
  if (name.endsWith(".") || name.endsWith(".lock") || name === "@") return false;
  if (name.includes("..") || name.includes("//") || name.includes("@{")) return false;
  // The characters git forbids or treats as syntax.
  if (/[ ~^:?*[\\]/u.test(name)) return false;
  // Control characters and space.
  for (let i = 0; i < name.length; i += 1) {
    const code = name.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return false;
  }
  return name.split("/").every((part) => !part.startsWith(".") && !part.endsWith(".lock"));
}

/**
 * True when `refspec` is a fetchable source ref a forge may hand out for a
 * pull request head, such as `refs/pull/7/head`. Only a plain ref under
 * `refs/` is accepted: no `+`, no `:` and no wildcard, so the destination is
 * always chosen by the host.
 */
export function isSafeSourceRef(refspec: string): boolean {
  return refspec.startsWith("refs/") && isSafeBranchName(refspec.slice("refs/".length));
}

/** Throws unless `value` is a full commit id. */
export function assertFullSha(value: string, what: string): void {
  if (!isFullSha(value)) throw new TypeError(`${what} is not a full commit id`);
}

/** Throws unless `name` is a safe branch name. The name itself is not echoed: it is untrusted. */
export function assertSafeBranchName(name: string, what: string): void {
  if (!isSafeBranchName(name)) throw new TypeError(`${what} is not a safe branch name`);
}
