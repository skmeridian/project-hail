import type { Secret } from "./secret.js";

/**
 * Why a secret could not be produced.
 *
 * - `not-declared`: the name is not in the `secrets:` section.
 * - `unknown-scheme`: no provider is registered for the source's scheme.
 * - `invalid`: the declaration or the source is malformed, or the provider's answer was not usable.
 * - `not-found`: the provider has no such secret (unset variable, missing file, 404).
 * - `access-denied`: the provider refused (file permissions, 401/403).
 * - `unavailable`: the provider could not be reached or answered with a server error. Worth retrying.
 */
export type SecretErrorCode =
  "not-declared" | "unknown-scheme" | "invalid" | "not-found" | "access-denied" | "unavailable";

/**
 * The one error type this module throws.
 *
 * Invariant: neither the message nor any field ever contains a secret value,
 * a provider's response body or a child process's output. It carries the
 * secret's name and a description of what went wrong, nothing else.
 *
 * `retryClass` lets the worker classify it structurally: `unavailable` is
 * transient, everything else is fatal (a missing or refused secret does not
 * fix itself by retrying).
 */
export class SecretError extends Error {
  readonly code: SecretErrorCode;
  /** The declared name of the secret, when the failure concerns one. */
  readonly secretName: string | undefined;
  readonly retryClass: "transient" | "fatal";

  constructor(code: SecretErrorCode, message: string, secretName?: string) {
    super(message);
    this.name = "SecretError";
    this.code = code;
    this.secretName = secretName;
    this.retryClass = code === "unavailable" ? "transient" : "fatal";
  }
}

/** One entry of the `secrets:` section after validation. */
export interface SecretDeclaration {
  /** The declared name, used in `${secret:NAME}` references. */
  readonly name: string;
  /** The source URI as written, for example `env:HAIL_FORGE_TOKEN`. */
  readonly source: string;
  /** The URI scheme in lower case; selects the provider. */
  readonly scheme: string;
  /** Everything after the first `:`; each provider parses its own locator. */
  readonly locator: string;
  /** How long a resolved value is served from memory. Undefined uses the resolver's default. */
  readonly ttlMs?: number;
  /** `exec` only: the program and its arguments, as an array. Never a shell command line. */
  readonly command?: readonly string[];
  /** `exec` only: names of host environment variables the command may inherit, beyond the minimal defaults. */
  readonly passEnv?: readonly string[];
  /** `exec` only: how long the command may run. */
  readonly timeoutMs?: number;
}

/** What a provider is asked for. */
export interface SecretRequest {
  readonly declaration: SecretDeclaration;
  /** Aborted when the caller gives up. */
  readonly signal?: AbortSignal;
}

/** What a provider returns. */
export interface ProvidedSecret {
  readonly secret: Secret;
  /**
   * When the provider knows the value stops being valid (a lease, a rotation
   * time). The resolver serves it from memory no later than this.
   */
  readonly expiresAt?: Date;
}

/**
 * A place secrets come from, chosen by URI scheme.
 *
 * Invariants for every implementation: it performs IO only through what was
 * injected into it; it throws only {@link SecretError}; it never logs, never
 * writes a value to disk, and never returns an empty value (that is
 * `not-found`).
 */
export interface SecretProvider {
  /** The scheme this provider answers, lower case, for example `env`. */
  readonly scheme: string;
  /** True for providers not yet verified against a live service. */
  readonly experimental: boolean;
  /**
   * What `hail secrets check` prints as the source. Must not contain anything
   * sensitive; defaults to the source URI when absent.
   */
  describe?(declaration: SecretDeclaration): string;
  resolve(request: SecretRequest): Promise<ProvidedSecret>;
}

/** One line of `hail secrets check`: names and sources only, never a value. */
export interface SecretStatus {
  readonly name: string;
  /** The provider's description of the source. */
  readonly source: string;
  readonly scheme: string;
  readonly experimental: boolean;
  /** `ok` once resolved, `unresolved` when never tried, otherwise the last failure. */
  readonly state: "ok" | "unresolved" | SecretErrorCode;
  /** When the cached value was obtained; undefined when there is none. */
  readonly resolvedAt?: Date;
  /** The last failure's message (which never contains a value). */
  readonly error?: string;
}
