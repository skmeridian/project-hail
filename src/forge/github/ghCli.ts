import { HostError } from "../types.js";
import type { AccessToken, TokenProvider } from "../types.js";

/**
 * The GitHub command-line client as an OPTIONAL source of the operator
 * credential (`gh auth token`). It is a credential source only: every API
 * call still goes through the adapter's own HTTP transport.
 */

/** Runs one command with an argument array and no shell. The process host implements it. */
export interface CommandRunner {
  run(
    file: string,
    args: readonly string[],
    options: { readonly timeoutMs: number },
  ): Promise<{ readonly exitCode: number | null; readonly stdout: string }>;
}

/** Configuration of {@link createGhCliTokenSource}. */
export interface GhCliTokenOptions {
  readonly runner: CommandRunner;
  /** Host name for a self-hosted instance (`--hostname`). Default: the client's default host. */
  readonly hostname?: string;
  /** Account to read the token of (`--user`). Default: the client's active account. */
  readonly user?: string;
  /** How long a token is reused before the client is asked again. Default five minutes. */
  readonly ttlMs?: number;
  readonly now?: () => Date;
  /** The executable. Default `gh`, resolved by the runner (which handles Windows shims). */
  readonly executable?: string;
}

/**
 * Builds a function that returns the token the command-line client holds.
 *
 * The token goes from the child's standard output straight into the returned
 * value. It is never logged and never placed in an error message; a failure
 * reports only that the client did not produce a token.
 */
export function createGhCliTokenSource(options: GhCliTokenOptions): () => Promise<AccessToken> {
  const now = options.now ?? (() => new Date());
  const ttl = options.ttlMs ?? 300_000;
  let cached: { token: AccessToken; until: number } | undefined;

  return async () => {
    if (cached !== undefined && now().getTime() < cached.until) return cached.token;
    const args = [
      "auth",
      "token",
      ...(options.hostname === undefined ? [] : ["--hostname", options.hostname]),
      ...(options.user === undefined ? [] : ["--user", options.user]),
    ];
    let value = "";
    let exitCode: number | null = null;
    try {
      const result = await options.runner.run(options.executable ?? "gh", args, {
        timeoutMs: 15_000,
      });
      exitCode = result.exitCode;
      // Tolerates a trailing `\n` or `\r\n`.
      value = result.stdout.trim();
    } catch (err) {
      throw new HostError(
        "forbidden",
        "the GitHub command-line client could not be run",
        undefined,
        {
          cause: err,
        },
      );
    }
    if (exitCode !== 0 || value === "" || /\s/u.test(value)) {
      throw new HostError("forbidden", "the GitHub command-line client did not provide a token");
    }
    const token: AccessToken = { value, scheme: "bearer" };
    cached = { token, until: now().getTime() + ttl };
    return token;
  };
}

/**
 * Wraps a token provider so the `operator` identity is served by the
 * command-line client and everything else by the wrapped provider. The bot
 * identity never uses a person's token.
 */
export function withGhCliOperator(
  base: TokenProvider,
  operatorToken: () => Promise<AccessToken>,
): TokenProvider {
  return {
    token: (request) => (request.identity === "operator" ? operatorToken() : base.token(request)),
    invalidate: (request) => {
      if (request.identity !== "operator") base.invalidate(request);
    },
  };
}
