import type { HailConfig } from "../../config/types.js";
import { sha256Hex } from "../../core/artifacts.js";
import type { Queryable } from "../../core/db.js";
import { sharedWithOther } from "../../core/ownershipPg.js";
import type { JsonValue, Logger, RuntimeConfigStore } from "../../core/types.js";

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
 * Says at the start of a worker when its file differs from that of the worker
 * of the same instance that started last, in a setting all of them must share.
 *
 * It compares with that one worker only, so a third one with an older file is not noticed.
 *
 * Invariants:
 * - Only while another worker of the instance serves something: one that starts
 *   alone with a changed file is an ordinary change.
 * - Only names are logged, and only hashes are stored.
 * - It is a warning and decides nothing, so a failure is logged and no more.
 */
export async function compareSharedSettings(
  deps: {
    readonly db: Queryable;
    readonly store: Pick<RuntimeConfigStore, "get" | "set">;
    readonly log: Logger;
  },
  config: HailConfig,
  worker: { readonly instanceId: string; readonly workerId: string },
): Promise<void> {
  const { db, store, log } = deps;
  const { instanceId, workerId } = worker;
  const key = `worker.shared_settings:${instanceId}`;
  try {
    const own = sharedSettingsOf(config);
    const stored = await store.get(key);
    if (stored !== null && hashOf(stored) === hashOf(own)) return;
    const { rows } = await db.query(
      `SELECT 1 FROM repo_ownership
        WHERE instance_id = $1 AND expires_at > now() AND ${sharedWithOther("$2::text")} LIMIT 1`,
      [instanceId, workerId],
    );
    const settings = rows.length > 0 ? differingSettings(stored, own) : [];
    if (settings.length > 0) {
      log.event("worker.settings.differ.warn", {
        settings,
        todo: "Give every worker of this instance the same configuration, and restart those that still have the old one.",
      });
    }
    await store.set(
      key,
      { general: { ...own.general }, repos: { ...own.repos } },
      `worker ${workerId}`,
    );
  } catch (error) {
    log.event("worker.settings.error", { error: error instanceof Error ? error.name : "unknown" });
  }
}
