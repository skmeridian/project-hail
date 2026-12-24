import { HostError } from "../types.js";
import type { AccessToken, ForgeIdentity, GitCredentials, TokenProvider } from "../types.js";

/**
 * One Bitbucket Cloud credential.
 *
 * - `access-token`: a repository, project or workspace access token, sent as
 *   `Authorization: Bearer`. It belongs to the repository, project or
 *   workspace, not to a person, and is the recommended bot identity.
 * - `api-token`: a user's scoped API token, sent as HTTP basic with the
 *   account e-mail address as the user name.
 */
export type BitbucketCredential =
  | { readonly type: "access-token"; readonly token: string }
  | { readonly type: "api-token"; readonly email: string; readonly token: string };

/** The credentials of one Bitbucket instance. `operator` is optional and used only where a call asks for it. */
export interface BitbucketCredentials {
  readonly bot: BitbucketCredential;
  readonly operator?: BitbucketCredential;
}

/** The static user name Bitbucket documents for git over HTTPS with an access token or an API token. */
export const BITBUCKET_GIT_USERNAME = "x-token-auth";

function pick(credentials: BitbucketCredentials, identity: ForgeIdentity): BitbucketCredential {
  const credential = identity === "operator" ? credentials.operator : credentials.bot;
  if (credential === undefined || credential.token === "") {
    // Names the missing setting, never a value.
    throw new HostError("forbidden", `bitbucket: no ${identity} credential is configured`);
  }
  return credential;
}

/**
 * Supplies the configured credential for each request. The tokens are static
 * (Bitbucket access tokens do not expire on a schedule the API reports), so
 * there is nothing to cache or refresh and `invalidate` has nothing to drop.
 * A token is only ever returned to the transport: never logged, never placed
 * in an error, never handed to an agent.
 */
export function createBitbucketTokenProvider(credentials: BitbucketCredentials): TokenProvider {
  return {
    token(request): Promise<AccessToken> {
      try {
        const credential = pick(credentials, request.identity ?? "bot");
        return Promise.resolve(
          credential.type === "access-token"
            ? { value: credential.token, scheme: "bearer" }
            : { value: credential.token, scheme: "basic", username: credential.email },
        );
      } catch (err) {
        return Promise.reject(err instanceof Error ? err : new Error("bitbucket: no credential"));
      }
    },
    invalidate(): void {
      // Static tokens: a rejected one stays rejected until configuration changes.
    },
  };
}

/**
 * Credentials for `git` over HTTPS. The host passes them to its own `git`
 * child through the environment or an askpass helper; they are never written
 * into a remote URL and never reach an agent.
 */
export function bitbucketGitCredentials(
  credentials: BitbucketCredentials,
  identity: ForgeIdentity = "bot",
): GitCredentials {
  return { username: BITBUCKET_GIT_USERNAME, password: pick(credentials, identity).token };
}
