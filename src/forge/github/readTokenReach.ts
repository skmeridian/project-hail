import type { HttpResponse } from "../types.js";

/** What an answer shows about the token it was asked with. */
export type TokenReach =
  /** It can write. `because` completes the sentence "the token ...". */
  | { readonly kind: "writes"; readonly because: string }
  /** A classic token whose scopes only read. */
  | { readonly kind: "reads-only" }
  /** Nothing shows that it can write, and nothing proves that it cannot. */
  | { readonly kind: "unproven" };

/**
 * Whether a token is a classic personal one, by the prefix GitHub gives them.
 * Only its scopes say all it may do. A fine-grained token, one of an App and
 * one of an older or unknown shape are not. The text goes nowhere else.
 */
export function isClassicToken(token: string): boolean {
  return token.trim().startsWith("ghp_");
}

/** Scopes that change nothing. A scope that is not known here counts as one that writes. */
const READING_SCOPE = /^(?:read:[a-z_]+|user:email)$/u;
/** The merge settings of a repository, which GitHub shows only to who has "Contents: write". */
const MERGE_SETTINGS = ["allow_merge_commit", "allow_squash_merge", "allow_rebase_merge"];

/**
 * Whether an answer to `GET /repos/{owner}/{repo}` holds the merge settings,
 * so that its credential may write contents there. Not seeing them proves
 * nothing. Pure.
 */
export function seesMergeSettings(answer: unknown): boolean {
  return (
    typeof answer === "object" &&
    answer !== null &&
    MERGE_SETTINGS.some((setting) => Object.hasOwn(answer, setting))
  );
}

/**
 * What the answer to `GET /repos/{owner}/{repo}` shows about its token.
 * Pure. It never needs an attempt to write.
 *
 * - A classic token names its scopes in every answer (`X-OAuth-Scopes`).
 *   They speak for a token of any kind that names one that writes, but only
 *   for a classic one do they prove that it cannot: another kind may send the
 *   header empty and still write.
 * - No call tells what a fine-grained token may do. But GitHub documents that
 *   the merge settings in this answer need the permissions `contents:read`
 *   and `contents:write`, so a token that sees them can push. Not seeing them
 *   is no proof of the contrary.
 *
 * https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/scopes-for-oauth-apps
 * https://docs.github.com/en/rest/repos/repos#get-a-repository
 */
export function readTokenReach(
  answer: Pick<HttpResponse, "headers" | "json">,
  { classic }: { readonly classic: boolean },
): TokenReach {
  const header = answer.headers["x-oauth-scopes"];
  const scopes = header?.split(",").flatMap((scope) => scope.trim() || []) ?? [];
  const writing = scopes.filter((scope) => !READING_SCOPE.test(scope));
  if (writing.length > 0) {
    // Only names that look like a scope are repeated in a message.
    const named = writing.filter((scope) => /^[a-z_:]{1,40}$/u.test(scope)).join(", ");
    return { kind: "writes", because: `has scopes that can write (${named || "unknown"})` };
  }
  if (seesMergeSettings(answer.json)) {
    return {
      kind: "writes",
      because: "is shown the merge settings, which needs the permission Contents: write",
    };
  }
  return { kind: classic && header !== undefined ? "reads-only" : "unproven" };
}
