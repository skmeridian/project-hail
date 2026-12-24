import type { AccessToken, ForgeIdentity, TokenProvider } from "../types.js";

/** The access tokens of one instance, already resolved from the environment or a secrets file by composition code. */
export interface GiteaTokens {
  /** Token of the bot account. */
  readonly bot: string;
  /** Token of a human account, only where an operator identity is configured. */
  readonly operator?: string;
}

/**
 * Supplies the configured access tokens. Both products document
 * `Authorization: token <value>`, so that is the scheme. Tokens here are
 * long-lived and static: there is nothing to refresh, and `invalidate` cannot
 * conjure a new one, so a rejected token keeps failing until an operator
 * replaces it. The values are held in a closure and never appear in an error.
 *
 * @throws {TypeError} when the bot token is empty.
 */
export function createGiteaTokenProvider(tokens: GiteaTokens): TokenProvider {
  const bot = tokens.bot.trim();
  const operator = tokens.operator?.trim();
  if (bot === "") throw new TypeError("the bot access token is empty");
  return {
    token(request: { identity?: ForgeIdentity }): Promise<AccessToken> {
      if (request.identity === "operator") {
        if (operator === undefined || operator === "") {
          return Promise.reject(new TypeError("no operator access token is configured"));
        }
        return Promise.resolve({ value: operator, scheme: "token" });
      }
      return Promise.resolve({ value: bot, scheme: "token" });
    },
    invalidate(): void {
      // Static tokens: nothing is cached, so there is nothing to drop.
    },
  };
}
