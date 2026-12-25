import { Secret } from "../secret.js";
import { SecretError } from "../types.js";
import type { ProvidedSecret, SecretProvider, SecretRequest } from "../types.js";

/** A snapshot or live view of environment variables. The composition root passes the process environment. */
export type EnvSource = Readonly<Record<string, string | undefined>>;

const VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u;

/**
 * Reads a variable from an environment, matching the name exactly first and
 * then without regard to case, because Windows environment names are
 * case-insensitive while a plain object copy of them is not.
 */
export function readEnv(env: EnvSource, name: string): string | undefined {
  const exact = env[name];
  if (exact !== undefined) return exact;
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && key.toLowerCase() === wanted) return value;
  }
  return undefined;
}

/**
 * `env:NAME` — a secret held in an environment variable.
 *
 * Invariant: this is the only place a secret is read from the environment,
 * and the environment is injected, so no other module needs to touch it. An
 * unset or empty variable is `not-found`; the value is never echoed.
 */
export function createEnvProvider(env: EnvSource): SecretProvider {
  return {
    scheme: "env",
    experimental: false,
    resolve(request: SecretRequest): Promise<ProvidedSecret> {
      const { name, locator } = request.declaration;
      if (!VARIABLE_NAME.test(locator)) {
        return Promise.reject(
          new SecretError(
            "invalid",
            `secret '${name}': an env source must name one environment variable, as in env:NAME`,
            name,
          ),
        );
      }
      const value = readEnv(env, locator);
      if (value === undefined || value === "") {
        return Promise.reject(
          new SecretError(
            "not-found",
            `secret '${name}': environment variable ${locator} is not set`,
            name,
          ),
        );
      }
      return Promise.resolve({ secret: new Secret(value) });
    },
  };
}
