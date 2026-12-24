import type { Logger } from "../core/types.js";
import { directiveFor } from "./generation.js";
import type { ClaimDirective } from "./generation.js";
import type { GenerationCheckIn } from "./store.js";

/**
 * Environment variable through which the supervisor tells a worker which
 * generation it is. Absent means the worker is not supervised.
 */
export const GENERATION_ENV = "HAIL_WORKER_GENERATION";

/**
 * The drain protocol, seen from the worker loop. The loop asks before every
 * claim attempt: `claim` proceeds, `hold` skips this poll, `drain` means stop
 * claiming for good, finish in-flight jobs and exit. In-flight jobs and their
 * agents are never interrupted by a drain.
 */
export interface ClaimGate {
  directive(): Promise<ClaimDirective>;
}

/** The gate of a worker that is not supervised: it always claims. */
export const alwaysClaim: ClaimGate = {
  directive: () => Promise.resolve("claim"),
};

/** Dependencies of {@link createClaimGate}. */
export interface ClaimGateDeps {
  readonly store: GenerationCheckIn;
  readonly generationId: string;
  readonly log: Logger;
}

/**
 * The gate of a supervised worker: it checks in with the generation store and
 * follows the stored state. A failed read is `hold` (claim nothing while the
 * state is unknown, but do not give up in-flight work). `drain` is sticky:
 * once told to drain, a worker never claims again, whatever it reads later.
 */
export function createClaimGate(deps: ClaimGateDeps): ClaimGate {
  let draining = false;
  return {
    async directive(): Promise<ClaimDirective> {
      if (draining) return "drain";
      let directive: ClaimDirective;
      try {
        directive = directiveFor(await deps.store.checkIn(deps.generationId));
      } catch {
        deps.log.event("generation.checkin.failed", { generation: deps.generationId });
        return "hold";
      }
      if (directive === "drain") {
        draining = true;
        deps.log.event("generation.drain", { generation: deps.generationId });
      }
      return directive;
    },
  };
}
