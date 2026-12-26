/** Sends a merge the way Hail does: with a row in the ledger that says when the request leaves. */
import { neverLeft } from "../../src/core/types.js";
import type { Clock } from "../../src/core/types.js";
import { isSendRefusal, withFurtherSendCheck } from "../../src/util/sendCheck.js";
import { MemoryEffectLedger } from "../../test/fakes/memoryEffectLedger.js";
import { yes } from "./steps.js";

const ROW = ["live-check", "merge", "head"] as const;
const LEASE = { jobId: "live-check", workerId: "live-check", attempt: 1, token: "live-check" };
const NOW: Pick<Clock, "now"> = { now: () => new Date() };

/** The ledger of one merge. The live check has no database, so it is the one the tests use. */
export function createMergeRow() {
  const ledger = new MemoryEffectLedger(NOW);
  /** Runs `merge` on a new attempt. `leave` is asked at the last moment before the request. */
  const attempt = async <T>(merge: () => Promise<T>, leave: () => Promise<void>): Promise<T> => {
    await ledger.reserve(...ROW);
    await ledger.markAttempted(...ROW, LEASE, true);
    return withFurtherSendCheck(async (leaving) => {
      if (leaving) await leave();
    }, merge);
  };
  return {
    /** Stops the merge at that moment, and says whether the row knows that nothing left. */
    stop: async (merge: () => Promise<unknown>): Promise<string> => {
      let stopped = false;
      try {
        await attempt(merge, () => Promise.reject(new Error("stopped by the live check")));
      } catch (error) {
        if (!isSendRefusal(error)) throw error;
        stopped = true;
      }
      const unsent = neverLeft(await ledger.get(...ROW));
      const back = await ledger.takeBackNeverLeft(...ROW, LEASE);
      return yes(stopped && unsent && back, "stopped unsent once");
    },
    send: <T>(merge: () => Promise<T>): Promise<T> =>
      attempt(merge, async () => {
        await ledger.markLeaving(...ROW, LEASE);
      }),
    /** Whether the row says that the request left, so that nobody plans the merge anew. */
    says: async (): Promise<string> => {
      const row = await ledger.get(...ROW);
      const back = await ledger.takeBackNeverLeft(...ROW, LEASE);
      return yes(row?.state === "attempted" && !neverLeft(row) && !back, "on record as sent");
    },
  };
}
