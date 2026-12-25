import type { HttpResponse } from "../types.js";

/** What an answer shows about the token it was asked with. */
export type TokenReach =
  /** It can write. `because` completes the sentence "the token ...". */
  | { readonly kind: "writes"; readonly because: string }
  /** A classic token whose scopes only read. */
  | { readonly kind: "reads-only" }
  /** Nothing shows that it can write, and nothing proves that it cannot. */
  | { readonly kind: "unproven" };

/** Whether a token is a fine-grained one, by the prefix GitHub gives them. Its text goes nowhere else. */
export function isFineGrainedToken(token: string): boolean {
  return token.trim().startsWith("github_pat_");
}

/** Scopes that change nothing. A scope that is not known here counts as one that writes. */
const READING_SCOPE = /^(?:read:[a-z_]+|user:email)$/u;
/** The merge settings of a repository, which GitHub shows only to who has "Contents: write". */
const MERGE_SETTINGS = ["allow_merge_commit", "allow_squash_merge", "allow_rebase_merge"];

/**
 * What the answer to `GET /repos/{owner}/{repo}` shows about its token.
 * Pure. It never needs an attempt to write.
 *
 * - A classic token names its scopes in every answer (`X-OAuth-Scopes`).
 * - No call tells what a fine-grained token may do. But GitHub documents that
 *   the merge settings in this answer need the permissions `contents:read`
 *   and `contents:write`, so a token that sees them can push. Not seeing them
 *   is no proof of the contrary, and neither is an empty list of scopes:
 *   whether GitHub ever sends one for such a token is not documented.
 *
 * https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/scopes-for-oauth-apps
 * https://docs.github.com/en/rest/repos/repos#get-a-repository
 */
export function readTokenReach(
  answer: Pick<HttpResponse, "headers" | "json">,
  { fineGrained }: { readonly fineGrained: boolean },
): TokenReach {
  const header = answer.headers["x-oauth-scopes"];
  const scopes = header?.split(",").flatMap((scope) => scope.trim() || []) ?? [];
  const writing = scopes.filter((scope) => !READING_SCOPE.test(scope));
  if (writing.length > 0) {
    // Only names that look like a scope are repeated in a message.
    const named = writing.filter((scope) => /^[a-z_:]{1,40}$/u.test(scope)).join(", ");
    return { kind: "writes", because: `has scopes that can write (${named || "unknown"})` };
  }
  const { json } = answer;
  if (typeof json === "object" && json !== null) {
    if (MERGE_SETTINGS.some((setting) => Object.hasOwn(json, setting))) {
      return {
        kind: "writes",
        because: "is shown the merge settings, which needs the permission Contents: write",
      };
    }
  }
  return { kind: header === undefined || fineGrained ? "unproven" : "reads-only" };
}
