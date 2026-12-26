import type { JsonValue, Logger } from "../core/types.js";

/** Reports one attempt; only the first failure of an outage, and the end of the outage, reach the log. */
export interface OutageLog {
  failed(fields: Readonly<Record<string, JsonValue>>): void;
  succeeded(): void;
}

/**
 * Says once that something repeated has begun to fail, and once that it works
 * again, so a backend that is down for a day costs two log lines and not one
 * per try. The second line says how many tries failed.
 */
export function outageLog(
  log: Logger | undefined,
  events: { readonly failed: string; readonly recovered: string },
  base: Readonly<Record<string, JsonValue>> = {},
): OutageLog {
  let failures = 0;
  return {
    failed: (fields) => {
      failures += 1;
      if (failures === 1) log?.event(events.failed, { ...base, ...fields });
    },
    succeeded: () => {
      if (failures > 0) log?.event(events.recovered, { ...base, failures });
      failures = 0;
    },
  };
}
