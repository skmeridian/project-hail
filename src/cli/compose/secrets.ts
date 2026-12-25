import { readSecret } from "../../config/load.js";
import type { ConfigEnv, ConfigFiles } from "../../config/load.js";
import { parseSecretRef } from "../../config/schema/primitives.js";
import type { HailConfig } from "../../config/types.js";
import {
  SecretResolver,
  SecretValueRegistry,
  createEnvProvider,
  createExecProvider,
  createFileProvider,
  nodeSecretExecRunner,
  nodeSecretFileReader,
} from "../../secrets/index.js";
import { toSecretDeclarations } from "./host.js";

/** The one way composition code obtains a credential, and the registry that keeps it out of every log line. */
export interface ComposedSecrets {
  readonly resolver: SecretResolver;
  readonly registry: SecretValueRegistry;
  /**
   * The value a setting stands for: a `${secret:NAME}` reference goes through
   * the resolver, a `${env:NAME}` or `file:` reference is read directly, and
   * anything else is the literal text of the setting.
   *
   * Invariant: every value that came from a reference is registered for
   * redaction before it is returned. Errors name the setting's source, never
   * a value.
   */
  read(setting: string | number): Promise<string>;
  /** Registers a credential that arrived by another route (the database URL), so it is redacted too. */
  protect(value: string): void;
}

/**
 * Builds the secret resolver from the `secrets` section with the providers
 * that need no network: `env:`, `file:` and `exec:`. A declaration that uses
 * another scheme (a vault or a cloud secret store) fails when it is first
 * read, naming the scheme; those providers are not composed yet.
 */
export function composeSecrets(
  config: HailConfig,
  runtime: { readonly env: ConfigEnv; readonly files: ConfigFiles; readonly now: () => Date },
): ComposedSecrets {
  const registry = new SecretValueRegistry();
  const resolver = new SecretResolver({
    declarations: toSecretDeclarations(config),
    providers: [
      createEnvProvider(runtime.env),
      createFileProvider(nodeSecretFileReader),
      createExecProvider(nodeSecretExecRunner, runtime.env),
    ],
    now: runtime.now,
    onResolved: registry.register,
  });
  return {
    resolver,
    registry,
    protect: registry.register,
    async read(setting) {
      if (typeof setting === "number") return String(setting);
      const ref = parseSecretRef(setting);
      if (ref === null) return setting;
      if (ref.source === "secret") return (await resolver.get(ref.name)).reveal();
      const value = await readSecret(setting, runtime);
      registry.register(value);
      return value;
    },
  };
}
