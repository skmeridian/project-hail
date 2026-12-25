/**
 * Builds the runner registry from configuration: each configured runner is a
 * bundled adapter by name or an inline adapter spec, plus per-installation
 * settings. Every spec is validated here, at start-up, so a bad adapter stops
 * the process before any job is claimed rather than failing mid-run.
 */
import { BUNDLED_ADAPTERS } from "./adapters/index.js";
import { createCliRunner } from "./spec/runner.js";
import type { CliRunnerOptions } from "./spec/runner.js";
import type { AuthMode, CapabilityProfile, Enforcement, Runner, RunnerRegistry } from "./types.js";

/** One CLI runner as configured. Exactly one of `adapter` and `spec` is set. */
export interface CliRunnerConfig extends CliRunnerOptions {
  /** The name of a bundled adapter. */
  readonly adapter?: string;
  /** An inline adapter spec, for a CLI Hail does not bundle. */
  readonly spec?: unknown;
}

/**
 * Creates the registry.
 *
 * @param cli CLI runners to build from specs.
 * @param other Runners built elsewhere (in-process runners), added as they are.
 * @throws {TypeError} on a duplicate or empty id, an unknown bundled adapter,
 * a runner with both or neither of `adapter` and `spec`, or an invalid spec.
 */
export function createRunnerRegistry(
  cli: readonly CliRunnerConfig[],
  other: readonly Runner[] = [],
): RunnerRegistry {
  const runners = new Map<string, Runner>();
  const add = (runner: Runner): void => {
    if (runner.id === "") throw new TypeError("A runner id must not be empty.");
    if (runners.has(runner.id))
      throw new TypeError(`Runner id "${runner.id}" is configured twice.`);
    runners.set(runner.id, runner);
  };
  for (const config of cli) {
    const { adapter, spec, ...options } = config;
    if ((adapter === undefined) === (spec === undefined)) {
      throw new TypeError(`Runner "${config.id}" needs exactly one of "adapter" and "spec".`);
    }
    let source = spec;
    if (adapter !== undefined) {
      if (!Object.hasOwn(BUNDLED_ADAPTERS, adapter)) {
        const known = Object.keys(BUNDLED_ADAPTERS).join(", ");
        throw new TypeError(
          `Runner "${config.id}" names an unknown adapter "${adapter}". Bundled adapters: ${known}.`,
        );
      }
      source = BUNDLED_ADAPTERS[adapter];
    }
    add(createCliRunner(source, options));
  }
  for (const runner of other) add(runner);
  return {
    get: (id) => runners.get(id),
    ids: () => [...runners.keys()],
  };
}

/**
 * The enforcement each runner offers for a profile, in the shape assignment
 * expects. A runner that does not offer the profile has no entry, which
 * assignment reads as "cannot be used for this role".
 */
export function enforcementTable(
  registry: RunnerRegistry,
  profile: CapabilityProfile,
): Record<string, Enforcement | undefined> {
  const table: Record<string, Enforcement | undefined> = {};
  for (const id of registry.ids()) table[id] = registry.get(id)?.profiles[profile];
  return table;
}

/**
 * Which runners read configuration from the repository checkout with the
 * auth mode they are configured with, in the shape assignment expects.
 * `authModeOf` returns a runner's configured mode. When it is unknown, a
 * runner that has any such mode counts as needing trust: the safe reading.
 */
export function trustedRepoConfigTable(
  registry: RunnerRegistry,
  authModeOf: (runnerId: string) => AuthMode | undefined,
): Record<string, boolean> {
  const table: Record<string, boolean> = {};
  for (const id of registry.ids()) {
    const modes = registry.get(id)?.requiresTrustedRepoConfig ?? [];
    const mode = authModeOf(id);
    table[id] = modes.length > 0 && (mode === undefined || modes.includes(mode));
  }
  return table;
}
