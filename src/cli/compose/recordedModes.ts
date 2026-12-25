import type { HailConfig } from "../../config/types.js";
import type { RuntimeConfigStore } from "../../core/types.js";
import type { RepoRef } from "../../forge/types.js";
import type { WriteMode } from "../../forge/writeGuard.js";
import { writeModeFor } from "./forges.js";

const MODES: readonly WriteMode[] = ["live", "shadow", "off"];

/** Encoded, so that no instance id can be the beginning of another one's keys. */
const prefixOf = (instanceId: string): string => `write-mode:${encodeURIComponent(instanceId)}:`;

/** The runtime configuration key that holds the recorded write mode of a repository, per instance. */
export function writeModeKey(instanceId: string, repo: RepoRef): string {
  return `${prefixOf(instanceId)}${encodeURIComponent(repo.forgeId)}:${repo.slug.toLowerCase()}`;
}

/**
 * Records the write mode of every repository in `config`, and `off` for a
 * repository this instance recorded earlier and that is no longer listed.
 * Only a changed mode is written, so the audit trail shows switches and not
 * starts.
 *
 * Invariant: runs before the process claims its first job. An older process
 * of the same instance then stops sending to a repository that became
 * stricter ({@link recordedMode}), however long it keeps running. The record
 * is that of the process that started last, whichever configuration it had.
 *
 * @throws when the store cannot be read or written; the process must not start.
 */
export async function recordWriteModes(
  store: Pick<RuntimeConfigStore, "getAll" | "set">,
  config: HailConfig,
  instanceId: string,
): Promise<void> {
  const known = await store.getAll();
  const modeOf = writeModeFor(config);
  const wanted = new Map<string, WriteMode>();
  for (const key of Object.keys(known)) {
    if (key.startsWith(prefixOf(instanceId))) wanted.set(key, "off");
  }
  for (const { forge, slug } of Object.values(config.repos)) {
    const repo = { forgeId: forge, slug };
    wanted.set(writeModeKey(instanceId, repo), modeOf(repo));
  }
  for (const [key, mode] of wanted) {
    if (known[key] !== mode) await store.set(key, mode, `worker:${instanceId}`);
  }
}

/**
 * Reads the recorded write mode of a repository, always from the store.
 *
 * @throws when it cannot be read, is missing or is not a mode. The write
 * guard refuses a real write on any of these.
 */
export async function recordedMode(
  store: Pick<RuntimeConfigStore, "get">,
  instanceId: string,
  repo: RepoRef,
): Promise<WriteMode> {
  const value = await store.get(writeModeKey(instanceId, repo));
  const mode = MODES.find((known) => known === value);
  if (mode === undefined) throw new Error("no write mode is recorded for the repository");
  return mode;
}
