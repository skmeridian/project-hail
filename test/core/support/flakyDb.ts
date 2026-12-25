import { withDbRetry } from "../../../src/core/db.js";
import type { Db, Queryable, SqlParam } from "../../../src/core/db.js";

/**
 * A database whose first statement matching `matches` is applied and then
 * answered with a connection reset: the failure of unknown outcome that a
 * replayed write has to survive. Inside a transaction it is the answer to the
 * commit that is lost, because until then nothing would have been applied.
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
    transaction: async <T>(fn: (tx: Queryable) => Promise<T>) => {
      let hit = false;
      const value = await inner.transaction((tx) =>
        fn({
          query: <R extends object>(text: string, params?: readonly SqlParam[]) => {
            hit ||= matches(text);
            return tx.query<R>(text, params);
          },
        }),
      );
      if (armed && hit) {
        armed = false;
        throw Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
      }
      return value;
    },
    retry: (safety, fn) =>
      withDbRetry(safety, fn, { attempts: 3, delayMs: 0, sleep: () => Promise.resolve() }),
    close: () => Promise.resolve(),
  };
}
