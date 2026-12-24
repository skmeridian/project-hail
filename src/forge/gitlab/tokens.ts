import { HostError } from "../types.js";
import type { TokenProvider } from "../types.js";

/**
 * A `TokenProvider` for GitLab access tokens (personal, project or group) and
 * OAuth access tokens. All are sent as `Authorization: Bearer`.
 *
 * The provider is given functions, not values, so the secret is read from its
 * source at the moment of use and never stored here, logged or put in an
 * error message. A missing token is `forbidden`: the call does not go out
 * anonymously.
 */
export function createGitLabTokenProvider(source: {
  readonly bot: () => string | undefined;
  readonly operator?: () => string | undefined;
}): TokenProvider {
  return {
    token: (request) => {
      const identity = request.identity ?? "bot";
      const value = identity === "bot" ? source.bot() : source.operator?.();
      if (value === undefined || value.trim() === "") {
        return Promise.reject(
          new HostError("forbidden", `no GitLab access token is configured for ${identity}`),
        );
      }
      return Promise.resolve({ value: value.trim(), scheme: "bearer" });
    },
    // Access tokens are static: there is no cache to drop.
    invalidate: () => undefined,
  };
}
