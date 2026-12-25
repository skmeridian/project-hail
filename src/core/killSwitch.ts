import type { RuntimeConfigStore } from "./types.js";

/** Runtime-configuration key: `true` stops every merge by every instance on this database. */
export const RUNTIME_KEY_KILL_SWITCH = "merge.kill_switch";

/**
 * Whether an operator has stopped all merging.
 *
 * Invariants (fail closed):
 * - It reads through on every call and caches nothing, so a stop reaches the
 *   next merge decision on every host.
 * - Only an unset key and `false` mean "not stopped". Any other value, also
 *   one this build does not understand, means stopped.
 * - A failed read rejects. The caller must not merge then, and must not say
 *   that an operator stopped it, because nobody knows that.
 */
export async function killSwitchOn(config: Pick<RuntimeConfigStore, "get">): Promise<boolean> {
  const value = await config.get(RUNTIME_KEY_KILL_SWITCH);
  return value !== null && value !== false;
}
