import type { Logger, TickTask } from "../core/types.js";
import { judgeArrival } from "../core/eventArrival.js";
import type { EventArrivalStore } from "../core/eventArrivalStore.js";
import type { RecentDelivery } from "../forge/types/webhook.js";

export const EVENT_ARRIVAL_TASK_ID = "events.arrival";
export const EVENT_ARRIVAL_EVERY_MS = 15 * 60_000;

export interface ArrivalSource {
  recentDeliveries?(): Promise<readonly RecentDelivery[]>;
}

export interface EventArrivalTaskDeps {
  readonly forges: readonly { readonly forgeId: string; readonly source: ArrivalSource }[];
  readonly known: (forgeId: string, guids: readonly string[]) => Promise<ReadonlySet<string>>;
  readonly store: EventArrivalStore;
  readonly log: Logger;
}

/**
 * Asks each code host what it tried to deliver, and keeps the judgement for
 * `hail doctor`. Without it a broken way in looks the same as a quiet day.
 */
export function createEventArrivalTask(deps: EventArrivalTaskDeps): TickTask {
  return {
    id: EVENT_ARRIVAL_TASK_ID,
    needs: [],
    run: async ({ clock, signal }) => {
      let failed = 0;
      let unread = 0;
      for (const { forgeId, source } of deps.forges) {
        if (signal.aborted) break;
        const lookedAt = clock.now();
        if (source.recentDeliveries === undefined) continue;
        let deliveries: readonly RecentDelivery[];
        let known: ReadonlySet<string>;
        try {
          deliveries = await source.recentDeliveries();
          const guids = [...new Set(deliveries.map(({ guid }) => guid))];
          known = await deps.known(forgeId, guids);
        } catch {
          await deps.store.unread(forgeId, lookedAt);
          unread += 1;
          deps.log.event(EVENT_ARRIVAL_TASK_ID, { forgeId, state: "unread", failed: 0, lost: 0 });
          continue;
        }
        const result = judgeArrival({ deliveries, known, now: lookedAt });
        await deps.store.write({ forgeId, lookedAt, ...result });
        failed += result.failed;
        deps.log.event(EVENT_ARRIVAL_TASK_ID, {
          forgeId,
          state: result.state,
          failed: result.failed,
          lost: result.lost,
        });
      }
      return { summary: "asked whether events arrive", counts: { failed, unread } };
    },
  };
}
