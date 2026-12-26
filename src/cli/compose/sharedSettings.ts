import type { HailConfig } from "../../config/types.js";
import { sha256Hex } from "../../core/artifacts.js";
import type { JsonValue, Logger } from "../../core/types.js";
import type { WorkerPresenceStore, WorkerSelf } from "../../core/workerPresence.js";

/** The settings of a repository that every worker of an instance must share. */
const OF_A_REPO = ["mode", "consent", "commands"] as const;

/** Hashes of the settings the workers of one instance must share: by setting, and by repository and setting. */
export interface SharedSettings {
  readonly general: Readonly<Record<string, string>>;
  readonly repos: Readonly<Record<string, Readonly<Record<string, string>>>>;
}

/** The value with the keys of every object in order: the order in a file means nothing. */
function ordered(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(ordered);
  if (typeof value !== "object" || value === null) return value;
  const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1));
  return entries.map(([key, inner]) => [key, ordered(inner)]);
}

const hashOf = (value: unknown): string =>
  sha256Hex(Buffer.from(JSON.stringify([ordered(value)]), "utf8")).slice(0, 16);

/** The hashes of a configuration. Pure. What belongs to a host, such as a path, is not in them. */
export function sharedSettingsOf(config: HailConfig): SharedSettings {
  return {
    general: { default_forge: hashOf(config.default_forge), budgets: hashOf(config.budgets) },
    repos: Object.fromEntries(
      Object.entries(config.repos).map(([slug, repo]) => [
        slug,
        Object.fromEntries(OF_A_REPO.map((name) => [name, hashOf(repo[name])])),
      ]),
    ),
  };
}

function objectOf(value: unknown): Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : {};
}

/**
 * The names of the settings that differ from what another worker stored, never
 * a value. Pure. A setting the stored value does not have is not compared: it
 * may come from a worker of another version.
 */
export function differingSettings(stored: JsonValue | null, own: SharedSettings): string[] {
  const { general, repos } = objectOf(stored);
  if (general === undefined || repos === undefined) return [];
  const differs = (theirs: unknown, mine: Readonly<Record<string, string>>): string[] =>
    Object.keys(mine).filter((name) => {
      const other = objectOf(theirs)[name];
      return other !== undefined && other !== mine[name];
    });
  const [theirs, mine] = [Object.keys(objectOf(repos)).sort(), Object.keys(own.repos).sort()];
  const names = new Set(theirs.join("\n") === mine.join("\n") ? [] : ["repos"]);
  for (const name of differs(general, own.general)) names.add(name);
  for (const [slug, settings] of Object.entries(own.repos)) {
    for (const name of differs(objectOf(repos)[slug], settings)) names.add(name);
  }
  return [...names].sort();
}

/**
 * Names every other running worker of the instance whose file differs from
 * this one's in a setting all of them must share. Asked once, after this
 * worker has signed in: of two that start together, at least one sees the other.
 *
 * Invariants:
 * - Each worker's hashes stand in its own row and go with it, so neither a
 *   restart nor a third worker hides a difference that is still there.
 * - Only workers that are alive count: one that starts alone with a changed
 *   file is an ordinary change.
 * - Only names are logged, and only hashes are stored.
 * - It is a warning and decides nothing, so a failure is logged and no more.
 */
export async function compareSharedSettings(
  deps: { readonly presence: Pick<WorkerPresenceStore, "list">; readonly log: Logger },
  own: SharedSettings,
  { instanceId, workerId }: Pick<WorkerSelf, "instanceId" | "workerId">,
): Promise<void> {
  const { presence, log } = deps;
  try {
    for (const other of await presence.list()) {
      if (!other.alive || other.instanceId !== instanceId || other.workerId === workerId) continue;
      const settings = differingSettings(other.settings ?? null, own);
      if (settings.length === 0) continue;
      log.event("worker.settings.differ.warn", {
        ...{ settings, other_worker: other.workerId },
        todo: "Give every worker of this instance the same configuration, and restart those that still have the old one.",
      });
    }
  } catch (error) {
    log.event("worker.settings.error", { error: error instanceof Error ? error.name : "unknown" });
  }
}
