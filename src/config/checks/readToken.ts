import { formatPath, type ConfigIssue } from "../errors.js";
import type { HailConfig } from "../types.js";

/**
 * One note per GitHub forge with an `auth.read_token`: what a worker asks of
 * it at its start, or that the operator accepted it without a proof. The
 * check asks no code host, so it cannot say how the token itself will do.
 */
export function readTokenNotes(config: HailConfig): ConfigIssue[] {
  return Object.entries(config.forges).flatMap(([id, { kind, auth }]) => {
    if (kind !== "github" || auth.type !== "token" || auth.read_token === undefined) return [];
    return [
      auth.accept_unproven_read_token
        ? {
            path: formatPath(["forges", id, "auth", "accept_unproven_read_token"]),
            message:
              "is true: a worker clones with read_token even though nothing proves that the token " +
              "cannot write. One that GitHub shows to be able to write is refused all the same",
          }
        : {
            path: formatPath(["forges", id, "auth", "read_token"]),
            message:
              "has to prove that it cannot write, or a worker that runs agent jobs does not start. " +
              "GitHub shows that for a classic token only. With a fine-grained token, check its " +
              "permissions yourself and set accept_unproven_read_token, or use a GitHub App",
          },
    ];
  });
}
