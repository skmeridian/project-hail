import type { HailConfig } from "../../config/types.js";
import type { SqlParam } from "../../core/db.js";
import { forgetHost } from "../../core/goneHost.js";
import type { GoneHostResult } from "../../core/goneHost.js";
import { hostSilentMs } from "../../core/janitorTypes.js";
import { composeStore } from "./base.js";
import { toJanitorPolicy } from "./host.js";
import { ComposeError } from "./runtime.js";
import type { HostRuntime } from "./runtime.js";

/** What `hail gc --host-gone` did. */
export interface GoneHostReport {
  readonly host: string;
  readonly gone: string;
  readonly dryRun: boolean;
  readonly result: Exclude<GoneHostResult, { kind: "refused" }>;
}

/**
 * `hail gc --host-gone <name>`: an operator says that a host is gone for good
 * ({@link forgetHost}). It cleans nothing itself, on this host or another.
 *
 * @throws {ComposeError} when that host is this one or still shows signs of life.
 */
export async function runHostGone(
  config: HailConfig,
  runtime: HostRuntime,
  options: { readonly gone: string; readonly dryRun: boolean; readonly schema?: string },
): Promise<GoneHostReport> {
  const { gone, dryRun } = options;
  const { hostname: host, clock } = runtime;
  const { db, log } = await composeStore(config, runtime, options);
  try {
    const result = await db.transaction((tx) =>
      forgetHost(
        { query: (text, values = []) => tx.query(text, values as readonly SqlParam[]) },
        { host, gone },
        { now: clock.now(), silentMs: hostSilentMs(toJanitorPolicy(config)), dryRun },
      ),
    );
    if (result.kind === "refused") throw new ComposeError(`${result.why}. Nothing was changed`);
    const counts = { rows: result.rows.length, kept: result.kept.length };
    log.event("gc.host-forgotten", { host: gone, by: host, dryRun, ...counts });
    return { host, gone, dryRun, result };
  } finally {
    await db.close().catch(() => undefined);
  }
}

/** The report as text, ending in a line break. */
export function formatGoneHost({ host, gone, dryRun, result }: GoneHostReport): string {
  const { rows, kept, lastSeenAt } = result;
  const seen = lastSeenAt === null ? "never seen" : `last seen ${lastSeenAt.toISOString()}`;
  const lines = [
    `hail gc --host-gone ${gone}${dryRun ? " (dry run: nothing was changed)" : ""} on ${host}`,
    ...rows.map(
      ({ kind, locator }) => `  ${dryRun ? "would forget" : "forgot"}: ${kind} ${locator}`,
    ),
    ...kept.map(({ kind, locator }) => `  kept: ${kind} ${locator} (a live job or run uses it)`),
    `total: ${String(rows.length)} entries of ${gone} (${seen}) ${dryRun ? "would be forgotten" : "forgotten"}, ${String(kept.length)} kept`,
  ];
  if (rows.length > 0) {
    lines.push(
      "No file was removed. What lies on a volume of this installation goes with the next cleaning pass there, once nothing was written to it for cleanup.orphan_grace.",
    );
  }
  return `${lines.join("\n")}\n`;
}
