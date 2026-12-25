import { isDeepStrictEqual } from "node:util";
import { errorText } from "./retry.js";
import type {
  ClaimLimits,
  JsonValue,
  Logger,
  RepoClaimLimits,
  RuntimeConfigStore,
} from "./types.js";

/**
 * Runtime-configuration key: the claim limits in force for every worker of
 * the database. Written by workers when they start, from their configuration.
 */
export const RUNTIME_KEY_CLAIM_LIMITS = "queue.limits";

/** The claim limits as a worker gets them: its own configuration, and the place all workers share. */
export interface SharedClaimLimits {
  readonly configured: ClaimLimits;
  readonly store: Pick<RuntimeConfigStore, "get" | "set">;
}

type JsonObject = Readonly<Record<string, JsonValue>>;

function objectOf(value: JsonValue | undefined): JsonObject | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as JsonObject)
    : null;
}

function countOf(value: JsonValue | undefined): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null;
}

function repoLimitsOf(value: JsonValue | undefined): RepoClaimLimits | null {
  const object = objectOf(value);
  const agent = countOf(object?.["agent"]);
  const sync = countOf(object?.["sync"]);
  return agent === null || sync === null ? null : { agent, sync };
}

/** The limits a stored value holds, or null when any part of it is missing or malformed. Pure. */
export function parseClaimLimits(value: JsonValue | null): ClaimLimits | null {
  const object = objectOf(value ?? undefined);
  const agentTotal = countOf(object?.["agentTotal"]);
  const defaultRepo = repoLimitsOf(object?.["defaultRepo"]);
  const repos = objectOf(object?.["perRepo"]);
  if (agentTotal === null || defaultRepo === null || repos === null) return null;
  const perRepo: [string, RepoClaimLimits][] = [];
  for (const [repo, entry] of Object.entries(repos)) {
    const limits = repoLimitsOf(entry);
    if (limits === null) return null;
    perRepo.push([repo, limits]);
  }
  return { agentTotal, defaultRepo, perRepo: Object.fromEntries(perRepo) };
}

/** True when `configured` changes a value that is already stored, not when it only adds repositories. */
function replaces(before: ClaimLimits, configured: ClaimLimits): boolean {
  return (
    before.agentTotal !== configured.agentTotal ||
    !isDeepStrictEqual(before.defaultRepo, configured.defaultRepo) ||
    Object.entries(configured.perRepo).some(([repo, limits]) => {
      const stored = before.perRepo[repo];
      return stored !== undefined && !isDeepStrictEqual(stored, limits);
    })
  );
}

/**
 * Stores this worker's configured limits as the ones in force and returns
 * the function that reads them before every claim.
 *
 * Invariant: every worker claims under the limits stored in the database, so
 * workers whose files differ still apply one set: for every value both name,
 * that of the worker started last. Replacing a value another worker stored
 * is logged as `worker.limits.replaced.warn`.
 *
 * Instances that serve different repositories share the queue, so the
 * stored limits are the union: a repository this worker does not list keeps
 * what is stored for it. If two workers start at the same moment and one
 * loses its entries, it still uses its own for the repositories it lists.
 *
 * A read that fails keeps the last limits read; before the first one, the
 * worker's own apply. A failed write is logged and the stored ones stand.
 */
export async function shareClaimLimits(
  shared: SharedClaimLimits,
  workerId: string,
  log: Logger,
): Promise<() => Promise<ClaimLimits>> {
  const { configured, store } = shared;
  let last = configured;
  const read = async (): Promise<ClaimLimits | null> =>
    parseClaimLimits(await store.get(RUNTIME_KEY_CLAIM_LIMITS));
  try {
    const before = await read();
    const perRepo = { ...before?.perRepo, ...configured.perRepo };
    if (!isDeepStrictEqual(before, { ...configured, perRepo })) {
      const value = {
        agentTotal: configured.agentTotal,
        defaultRepo: { ...configured.defaultRepo },
        perRepo: Object.fromEntries(
          Object.entries(perRepo).map(([repo, limits]) => [repo, { ...limits }]),
        ),
      };
      await store.set(RUNTIME_KEY_CLAIM_LIMITS, value, `worker ${workerId}`);
      if (before !== null && replaces(before, configured)) {
        log.event("worker.limits.replaced.warn");
      }
    }
  } catch (err) {
    log.event("worker.limits.error", { error: errorText(err) });
  }
  return async () => {
    try {
      const stored = await read();
      if (stored !== null) {
        last = { ...stored, perRepo: { ...configured.perRepo, ...stored.perRepo } };
      }
    } catch (err) {
      log.event("worker.limits.error", { error: errorText(err) });
    }
    return last;
  };
}
