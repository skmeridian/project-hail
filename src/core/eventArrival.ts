/** What the code host says about one try to deliver an event to Hail. */
export interface ArrivalDelivery {
  readonly guid: string;
  readonly deliveredAt: string;
  readonly statusCode: number;
}

export interface ArrivalResult {
  /**
   * `failing`: the newest events did not arrive. `lost`: Hail said that it took
   * them and has no record of it. `quiet`: there was nothing to judge.
   */
  readonly state: "ok" | "failing" | "lost" | "quiet";
  /** Events that failed after the newest good one. Older failures are over. */
  readonly failed: number;
  readonly lost: number;
  readonly newestGoodAt: Date | null;
}

/** Younger ones may still be on their way into the database. */
const YOUNGEST_MS = 5 * 60_000;
const OLDEST_MS = 2 * 60 * 60_000;
/** One failure alone is what a restart looks like. */
const FAILURES = 2;
/** The answer that Hail gives only after it stored the event (`src/webhook/handler.ts`). */
const TAKEN = 202;

/**
 * Judges what the code host tried to deliver. Pure.
 *
 * It cannot see a wrong address where another program says 200 to everything:
 * Hail gives that answer too, to events that it leaves aside.
 */
export function judgeArrival({
  deliveries,
  known,
  now,
}: {
  readonly deliveries: readonly ArrivalDelivery[];
  /** Events of this list that Hail has a record of. */
  readonly known: ReadonlySet<string>;
  readonly now: Date;
}): ArrivalResult {
  // An event can be sent again; its newest try counts.
  const newest = new Map<string, { readonly at: number; readonly code: number }>();
  for (const { guid, deliveredAt, statusCode } of deliveries) {
    const at = Date.parse(deliveredAt);
    const other = newest.get(guid);
    if (!Number.isNaN(at) && (other === undefined || at > other.at))
      newest.set(guid, { at, code: statusCode });
  }
  const seen = [...newest].filter(([, { at }]) => {
    const age = now.getTime() - at;
    return age >= YOUNGEST_MS && age <= OLDEST_MS;
  });
  const arrived = ({ code }: { readonly code: number }): boolean => code >= 200 && code < 300;
  const good = seen.flatMap(([, one]) => (arrived(one) ? [one.at] : []));
  const lastGood = Math.max(...good);
  const failed = seen.filter(([, one]) => !arrived(one) && one.at > lastGood).length;
  const lost = seen.filter(([guid, { code }]) => code === TAKEN && !known.has(guid)).length;
  const newestGoodAt = good.length === 0 ? null : new Date(lastGood);
  if (seen.length === 0) return { state: "quiet", failed, lost, newestGoodAt };
  const state = failed >= FAILURES ? "failing" : lost > 0 ? "lost" : "ok";
  return { state, failed, lost, newestGoodAt };
}
