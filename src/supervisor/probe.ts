import type { Clock } from "../core/types.js";
import type { ProcessExit } from "../runners/types.js";
import { formatDuration } from "../util/duration.js";
import { failedChecks, isHealthy } from "./health.js";
import type { GenerationStore } from "./store.js";
import { pause } from "./wait.js";

/** The generation being probed. */
export interface ProbeTarget {
  readonly generationId: string;
  /** Settles when the generation's process ends. */
  readonly exited: Promise<ProcessExit>;
  /** Aborted when the supervisor is stopping. */
  readonly signal?: AbortSignal;
}

/** The outcome of a probe. A failure carries a reason safe to show an operator. */
export type ProbeResult = { readonly ok: true } | { readonly ok: false; readonly reason: string };

/**
 * Decides whether a new generation may become live. Implementations must
 * fail closed: only positive evidence of health is a pass, and they return a
 * failure rather than throw.
 */
export interface HealthProbe {
  probe(target: ProbeTarget): Promise<ProbeResult>;
}

/** Dependencies and limits of {@link storeHealthProbe}. */
export interface StoreHealthProbeOptions {
  readonly generations: Pick<GenerationStore, "get">;
  readonly clock: Clock;
  /** How often to look for the report. */
  readonly pollMs: number;
  /** How long the worker has to report before the probe fails. */
  readonly timeoutMs: number;
}

/**
 * The standard probe: waits for the health report the new worker writes to
 * its generation row. It passes only on a report in which every check passed.
 * A process that ended, a missing row, a failed check and a deadline with no
 * report are all failures; a store that cannot be read is retried until the
 * deadline and then fails.
 */
export function storeHealthProbe(options: StoreHealthProbeOptions): HealthProbe {
  return {
    async probe(target: ProbeTarget): Promise<ProbeResult> {
      const ended: { exit: ProcessExit | null } = { exit: null };
      const exited = target.exited.then((exit) => {
        ended.exit = exit;
      });
      const deadline = options.clock.now().getTime() + options.timeoutMs;
      for (;;) {
        if (target.signal?.aborted === true) return fail("the supervisor is stopping");
        if (ended.exit !== null) {
          const code = ended.exit.exitCode;
          return fail(
            ended.exit.launchError !== undefined
              ? "the worker could not be started"
              : `the worker exited during the health probe (exit code ${code === null ? "none" : String(code)})`,
          );
        }
        const record = await options.generations.get(target.generationId).catch(() => undefined);
        if (record === null) return fail("the generation record is missing");
        if (record !== undefined && record.health !== null) {
          return isHealthy(record.health)
            ? { ok: true }
            : fail(`health check failed: ${failedChecks(record.health).join(", ")}`);
        }
        const remaining = deadline - options.clock.now().getTime();
        if (remaining <= 0) {
          return fail(`no health report within ${formatDuration(options.timeoutMs)}`);
        }
        const wait = Math.min(options.pollMs, remaining);
        await pause(
          options.clock,
          wait,
          target.signal === undefined
            ? { until: exited }
            : { until: exited, signal: target.signal },
        );
      }
    },
  };
}

function fail(reason: string): ProbeResult {
  return { ok: false, reason };
}
