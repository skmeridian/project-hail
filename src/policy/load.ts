import { isAbsolute, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { policyApi, validatePolicy } from "./define.js";
import type { LoadedPolicy, PolicyDefinition } from "./types.js";

/**
 * Imports a module by specifier. The one IO boundary of the policy module;
 * tests pass an in-memory importer.
 */
export type ModuleImporter = (specifier: string) => Promise<unknown>;

/** The real importer: an ESM dynamic import. */
export const importModule: ModuleImporter = (specifier) => import(specifier);

/** Thrown when any configured plugin cannot be loaded. Hail must not start with part of its policy missing. */
export class PolicyLoadError extends Error {
  override readonly name = "PolicyLoadError";
  constructor(readonly problems: readonly string[]) {
    super(`policy plugins could not be loaded: ${problems.join("; ")}`);
  }
}

/** Where plugins are resolved from and how they are imported. */
export interface LoadOptions {
  /** Directory relative plugin paths are resolved against: the configuration file's directory. */
  readonly baseDir: string;
  readonly importer?: ModuleImporter;
}

/**
 * Turns a configured plugin entry into an import specifier. Anything that
 * starts with `.` or is an absolute path is a file and becomes a `file:` URL
 * (required for absolute Windows paths); anything else is a package name
 * and is left alone.
 */
export function toSpecifier(entry: string, baseDir: string): string {
  const isPath = entry.startsWith(".") || isAbsolute(entry);
  return isPath ? pathToFileURL(resolve(baseDir, entry)).href : entry;
}

function describe(error: unknown): string {
  return error instanceof Error
    ? `${error.name}: ${error.message}`
    : "a non-error value was thrown";
}

async function loadOne(
  entry: string,
  options: LoadOptions,
): Promise<{ definition: PolicyDefinition } | { problems: string[] }> {
  let exported: unknown;
  try {
    const module = await (options.importer ?? importModule)(toSpecifier(entry, options.baseDir));
    const exports = module as { policy?: unknown; default?: unknown } | null;
    exported = exports?.policy ?? exports?.default;
    if (exported === undefined) return { problems: ['no "policy" export'] };
    if (typeof exported === "function") {
      exported = (exported as (api: typeof policyApi) => unknown)(policyApi);
    }
  } catch (error) {
    return { problems: [describe(error)] };
  }
  const problems = validatePolicy(exported);
  return problems.length > 0 ? { problems } : { definition: exported as PolicyDefinition };
}

/**
 * Loads every configured plugin, in configuration order, and validates it.
 * All-or-nothing: if any plugin fails to import, has no `policy` export,
 * fails validation or reuses another plugin's name, this throws a
 * `PolicyLoadError` listing every problem and nothing is loaded, because
 * running with a missing policy would be running with weaker rules than the
 * operator configured. The order of the result is the configured order, so
 * evaluation is deterministic.
 */
export async function loadPolicies(
  entries: readonly string[],
  options: LoadOptions,
): Promise<LoadedPolicy[]> {
  const loaded: LoadedPolicy[] = [];
  const problems: string[] = [];
  const sources = new Map<string, string>();
  for (const entry of entries) {
    const result = await loadOne(entry, options);
    if ("problems" in result) {
      problems.push(...result.problems.map((problem) => `${entry}: ${problem}`));
      continue;
    }
    const { name } = result.definition;
    const earlier = sources.get(name);
    if (earlier !== undefined) {
      problems.push(`${entry}: policy name "${name}" is already used by ${earlier}`);
      continue;
    }
    sources.set(name, entry);
    loaded.push({ name, source: entry, definition: result.definition });
  }
  if (problems.length > 0) throw new PolicyLoadError(problems);
  return loaded;
}
