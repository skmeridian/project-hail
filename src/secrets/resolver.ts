import { SecretError } from "./types.js";
import type {
  ProvidedSecret,
  SecretDeclaration,
  SecretErrorCode,
  SecretProvider,
  SecretStatus,
} from "./types.js";
import type { Secret } from "./secret.js";

/** How long a value is served from memory when neither the declaration nor the provider says. */
export const DEFAULT_SECRET_TTL_MS = 300_000;

/** What a {@link SecretResolver} is built from. Everything it touches is injected. */
export interface SecretResolverOptions {
  /** The validated `secrets:` section. */
  readonly declarations: readonly SecretDeclaration[];
  /** One provider per scheme. */
  readonly providers: readonly SecretProvider[];
  /** The time source. */
  readonly now: () => Date;
  /** Default time a value is served from memory; {@link DEFAULT_SECRET_TTL_MS} when absent. */
  readonly defaultTtlMs?: number;
  /**
   * Called with every value a provider returns, before the value is handed to
   * any caller. Wire this to the redactor so the value can never appear in a
   * log, a transcript, a notice or pull request text.
   */
  readonly onResolved?: (value: string) => void;
}

interface CacheEntry {
  readonly secret: Secret;
  readonly resolvedAt: Date;
  readonly staleAt: number;
}

interface Failure {
  readonly code: SecretErrorCode;
  readonly message: string;
}

/**
 * The single way any part of Hail obtains a credential.
 *
 * Invariants:
 * - A name that is not declared is refused; nothing is looked up by guesswork.
 * - Every value is passed to `onResolved` before a caller sees it.
 * - Values live only in this object's memory, for at most their TTL; nothing
 *   is written to disk and nothing is logged.
 * - Concurrent requests for one name share one provider call.
 * - A failed lookup is never cached and never answered with an older value:
 *   a secret that was revoked at the source stops working here within its TTL.
 * - Errors are {@link SecretError} and contain names, never values.
 */
export class SecretResolver {
  private readonly declarations = new Map<string, SecretDeclaration>();
  private readonly providers = new Map<string, SecretProvider>();
  private readonly cache = new Map<string, CacheEntry>();
  private readonly failures = new Map<string, Failure>();
  private readonly inFlight = new Map<string, Promise<Secret>>();
  private readonly now: () => Date;
  private readonly defaultTtlMs: number;
  private readonly onResolved: ((value: string) => void) | undefined;

  constructor(options: SecretResolverOptions) {
    for (const provider of options.providers) {
      if (this.providers.has(provider.scheme)) {
        throw new SecretError(
          "invalid",
          `two secret providers claim the scheme '${provider.scheme}'`,
        );
      }
      this.providers.set(provider.scheme, provider);
    }
    for (const declaration of options.declarations) {
      if (this.declarations.has(declaration.name)) {
        throw new SecretError("invalid", `secret '${declaration.name}' is declared twice`);
      }
      this.declarations.set(declaration.name, declaration);
    }
    this.now = options.now;
    this.defaultTtlMs = options.defaultTtlMs ?? DEFAULT_SECRET_TTL_MS;
    this.onResolved = options.onResolved;
  }

  /** The declared names, in declaration order. */
  names(): string[] {
    return [...this.declarations.keys()];
  }

  /**
   * Returns the secret, from memory while it is fresh, otherwise from its
   * provider.
   *
   * @throws {SecretError} `not-declared`, `unknown-scheme`, or whatever the provider reported.
   */
  async get(name: string, signal?: AbortSignal): Promise<Secret> {
    const cached = this.cache.get(name);
    if (cached !== undefined && this.now().getTime() < cached.staleAt) return cached.secret;
    return this.load(name, signal);
  }

  /**
   * Drops the cached value and asks the provider again. Used after the
   * consumer of a secret reported that it was rejected.
   */
  async refresh(name: string, signal?: AbortSignal): Promise<Secret> {
    this.cache.delete(name);
    return this.load(name, signal);
  }

  /** Forgets a cached value without resolving it again; the next `get` asks the provider. */
  invalidate(name: string): void {
    this.cache.delete(name);
  }

  /**
   * Runs `use` with the secret and, if it fails with what `isAuthFailure`
   * recognises as a rejected credential, re-resolves the secret and runs
   * `use` exactly once more. This is how a rotated credential is picked up
   * without a restart.
   *
   * Invariants: at most one retry; no retry when the provider still returns
   * the same value (repeating a rejected credential cannot succeed, and
   * repeated bad logins can lock an account); the second failure propagates
   * unchanged.
   */
  async withAuthRetry<T>(
    name: string,
    use: (secret: Secret) => Promise<T>,
    isAuthFailure: (error: unknown) => boolean,
    signal?: AbortSignal,
  ): Promise<T> {
    const first = await this.get(name, signal);
    try {
      return await use(first);
    } catch (error) {
      if (!isAuthFailure(error)) throw error;
      const second = await this.refresh(name, signal);
      if (second.equals(first)) throw error;
      return use(second);
    }
  }

  /**
   * The state of every declared secret, without resolving anything: names,
   * sources and ages, never values.
   */
  status(): SecretStatus[] {
    return [...this.declarations.values()].map((declaration) => this.statusOf(declaration));
  }

  /**
   * Resolves every declared secret afresh and reports the outcome of each.
   * Never throws for a secret that does not resolve: that is the report.
   */
  async check(signal?: AbortSignal): Promise<SecretStatus[]> {
    await Promise.all(
      this.names().map(async (name) => {
        try {
          await this.refresh(name, signal);
        } catch {
          // Recorded in `failures` by `load`; reported through `status`.
        }
      }),
    );
    return this.status();
  }

  private statusOf(declaration: SecretDeclaration): SecretStatus {
    const provider = this.providers.get(declaration.scheme);
    const cached = this.cache.get(declaration.name);
    const failure = this.failures.get(declaration.name);
    const base = {
      name: declaration.name,
      source: provider?.describe?.(declaration) ?? declaration.source,
      scheme: declaration.scheme,
      experimental: provider?.experimental ?? false,
    };
    if (provider === undefined) {
      return {
        ...base,
        state: "unknown-scheme",
        error: `no secret provider is configured for the scheme '${declaration.scheme}'`,
      };
    }
    if (failure !== undefined) return { ...base, state: failure.code, error: failure.message };
    if (cached !== undefined) return { ...base, state: "ok", resolvedAt: cached.resolvedAt };
    return { ...base, state: "unresolved" };
  }

  private load(name: string, signal: AbortSignal | undefined): Promise<Secret> {
    const running = this.inFlight.get(name);
    if (running !== undefined) return running;
    const started = this.fetch(name, signal).finally(() => {
      this.inFlight.delete(name);
    });
    this.inFlight.set(name, started);
    return started;
  }

  private async fetch(name: string, signal: AbortSignal | undefined): Promise<Secret> {
    const declaration = this.declarations.get(name);
    if (declaration === undefined) {
      throw new SecretError(
        "not-declared",
        `secret '${name}' is not declared in the secrets section`,
        name,
      );
    }
    const provider = this.providers.get(declaration.scheme);
    if (provider === undefined) {
      throw new SecretError(
        "unknown-scheme",
        `secret '${name}': no secret provider is configured for the scheme '${declaration.scheme}'`,
        name,
      );
    }
    let provided: ProvidedSecret;
    try {
      provided = await provider.resolve(
        signal === undefined ? { declaration } : { declaration, signal },
      );
      if (provided.secret.isEmpty) {
        throw new SecretError("not-found", `secret '${name}' resolved to an empty value`, name);
      }
    } catch (error) {
      // A provider must throw SecretError. Anything else is reported by type
      // only: an arbitrary error's message could quote a response or a value.
      const failure =
        error instanceof SecretError
          ? error
          : new SecretError(
              "unavailable",
              `secret '${name}': the ${declaration.scheme} provider failed unexpectedly`,
              name,
            );
      this.cache.delete(name);
      this.failures.set(name, { code: failure.code, message: failure.message });
      throw failure;
    }
    this.onResolved?.(provided.secret.reveal());
    const resolvedAt = this.now();
    const ttlMs = declaration.ttlMs ?? this.defaultTtlMs;
    const byTtl = resolvedAt.getTime() + ttlMs;
    const staleAt =
      provided.expiresAt === undefined ? byTtl : Math.min(byTtl, provided.expiresAt.getTime());
    this.cache.set(name, { secret: provided.secret, resolvedAt, staleAt });
    this.failures.delete(name);
    return provided.secret;
  }
}
