import { withDbRetry } from "../../../src/core/db.js";
import type { Db, SqlParam } from "../../../src/core/db.js";

/**
 * A database whose first statement matching `matches` (outside a
 * transaction) is applied and then answered with a connection reset: the
 * failure of unknown outcome that a replayed write has to survive.
 */
export function loseAnswerOnce(inner: Db, matches: (text: string) => boolean): Db {
  let armed = true;
  return {
    query: async <R extends object>(text: string, params?: readonly SqlParam[]) => {
      const result = await inner.query<R>(text, params);
      if (armed && matches(text)) {
        armed = false;
        throw Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
      }
      return result;
    },
    transaction: (fn) => inner.transaction(fn),
    retry: (safety, fn) =>
      withDbRetry(safety, fn, { attempts: 3, delayMs: 0, sleep: () => Promise.resolve() }),
    close: () => Promise.resolve(),
  };
}
