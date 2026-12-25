/**
 * How a runner pays for model calls.
 *
 * - `subscription`: the vendor CLI's own signed-in session. Its configuration
 *   home is passed through and every API-key variable is stripped from the
 *   child environment, so the CLI cannot silently bill an API account.
 * - `api-key`: named environment variables are passed through, and the CLI
 *   gets an isolated, throwaway configuration home where it supports one.
 *   With no variables named, the runner gets no credential at all, which is
 *   the normal case for a local model endpoint.
 */
export type AuthMode = "subscription" | "api-key";

/**
 * A runner's resolved authentication settings. Only names of environment
 * variables appear here, never their values.
 */
export interface RunnerAuth {
  readonly mode: AuthMode;
  /** Variables holding API keys. Passed through in `api-key` mode, stripped in `subscription` mode. */
  readonly apiKeyEnv?: readonly string[];
  /** The variable that points the CLI at its configuration home, when it has one. */
  readonly configHomeEnv?: string;
  /** Other variables the child may inherit (proxy settings, a base URL). Never credentials for a code host. */
  readonly passthroughEnv?: readonly string[];
}

/**
 * The environment an agent child process starts with. It is built from an
 * allowlist; nothing is inherited implicitly, and no code-host credential is
 * ever included.
 */
export interface ChildEnvPlan {
  /** Names copied from the host environment when present. */
  readonly inherit: readonly string[];
  /** Fixed values set for the child. */
  readonly set: Readonly<Record<string, string>>;
  /** Names removed even if another rule would have allowed them. Strip wins over inherit. */
  readonly strip: readonly string[];
  /** The variable that holds the CLI's own sign-in token, when its adapter declares one. */
  readonly tokenEnv?: string;
}
